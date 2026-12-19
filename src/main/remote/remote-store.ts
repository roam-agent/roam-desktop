/**
 * The remote feature's on-disk state, all of it under `~/.roam-desktop/remote/`.
 *
 * Five small JSON files instead of one document, because each has a different
 * owner and a different blast radius:
 *
 *  - `identity.json`  — who this machine is. Losing it means peers stop
 *                       recognizing us; it is written once and then only read.
 *  - `tokens.json`    — grants *this* machine minted. Digests only, never the
 *                       secret: a control machine holds that.
 *  - `peers.json`     — discovery memory, so the pane can name a device that is
 *                       currently off instead of showing a bare id.
 *  - `blocked.json`   — refusals that must outlive a restart.
 *  - `control.json`   — the opposite direction: tokens *we* hold for other
 *                       machines. This one **does** contain secrets, which is
 *                       why every write is `0600`.
 *
 * Writes are tmp-then-rename so a crash mid-save leaves the previous document
 * rather than a truncated one, and a corrupt file is treated as empty — the
 * worst case is that a peer has to ask again.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

const FILE_VERSION = 1;

/** `$HOME/.roam-desktop/remote` (honours `ROAM_DESKTOP_HOME`, like cowork.ts). */
export function remoteRoot(): string {
	const home = process.env.ROAM_DESKTOP_HOME || join(homedir(), ".roam-desktop");
	return join(home, "remote");
}

export interface IdentityFile {
	version: number;
	deviceId: string;
	/** User-chosen name; `""` means "use the computer's name". */
	name: string;
}

/** One grant this machine handed out. `hash` is the only trace of the secret. */
export interface TokenRecord {
	tokenId: string;
	deviceId: string;
	/** Name/host/os as they were when the grant was made — the pane still names
	 *  the row after that device stops beaconing. */
	name: string;
	host: string;
	os: string;
	hash: string;
	grantedAt: number;
	/** `once` grants answer exactly one request; `remember` lasts until revoked. */
	scope: "once" | "remember";
	/** Set once a `once` grant has been used; it is then dead. */
	usedAt?: number;
}

export interface TokensFile {
	version: number;
	tokens: TokenRecord[];
}

export interface PeerRecord {
	deviceId: string;
	name: string;
	host: string;
	os: string;
	address: string;
	port: number;
	seenAt: number;
	app?: string;
	version?: string;
}

export interface PeersFile {
	version: number;
	peers: PeerRecord[];
}

export interface BlockedRecord {
	deviceId: string;
	name: string;
	host: string;
	at: number;
}

export interface BlockedFile {
	version: number;
	blocked: BlockedRecord[];
}

/** A token *we* hold for another machine — the controlling side. */
export interface ControlRecord {
	deviceId: string;
	name: string;
	host: string;
	address: string;
	port: number;
	/** The secret. Never leaves this file except into an Authorization header. */
	token: string;
	/** `tokenId` the target minted, when it told us (lets it name the revoke). */
	tokenId?: string;
	grantedAt: number;
}

export interface ControlFile {
	version: number;
	devices: ControlRecord[];
}

function readJson<T>(file: string, empty: T): T {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as T & { version?: unknown };
		if (parsed?.version !== FILE_VERSION) return empty;
		return parsed;
	} catch {
		// Missing, unreadable or half-written: the caller treats it as "nothing
		// remembered", which costs at most a repeated pairing request.
		return empty;
	}
}

function writeJson(file: string, body: unknown): void {
	// The store may be rooted elsewhere (a harness gives it a temp dir), so the
	// parent comes from the file itself rather than from `remoteRoot()`.
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, file);
	// `mode` on write only applies at creation; a file left from an older run
	// with a wider mask would keep it, and these documents hold secrets.
	try {
		chmodSync(file, 0o600);
	} catch {
		// Windows has no POSIX modes; the ACL it already has is the best we can do.
	}
}

/**
 * One instance lives in the main process and caches what it reads. Nothing else
 * in the app writes these files, so the cache cannot go stale behind our back.
 */
export class RemoteStore {
	private identity: IdentityFile | null = null;
	private tokens: TokensFile | null = null;
	private peers: PeersFile | null = null;
	private blocked: BlockedFile | null = null;
	private control: ControlFile | null = null;

	constructor(private readonly root: string = remoteRoot()) {}

	private path(name: string): string {
		return join(this.root, name);
	}

	readIdentity(): IdentityFile | null {
		if (!this.identity) {
			const stored = readJson<IdentityFile>(this.path("identity.json"), { version: FILE_VERSION, deviceId: "", name: "" });
			if (stored.deviceId !== "") this.identity = stored;
		}
		return this.identity;
	}

	writeIdentity(identity: IdentityFile): void {
		this.identity = identity;
		writeJson(this.path("identity.json"), identity);
	}

	readTokens(): TokenRecord[] {
		this.tokens ??= readJson<TokensFile>(this.path("tokens.json"), { version: FILE_VERSION, tokens: [] });
		return this.tokens.tokens;
	}

	writeTokens(tokens: TokenRecord[]): void {
		this.tokens = { version: FILE_VERSION, tokens };
		writeJson(this.path("tokens.json"), this.tokens);
	}

	readPeers(): PeerRecord[] {
		this.peers ??= readJson<PeersFile>(this.path("peers.json"), { version: FILE_VERSION, peers: [] });
		return this.peers.peers;
	}

	writePeers(peers: PeerRecord[]): void {
		this.peers = { version: FILE_VERSION, peers };
		writeJson(this.path("peers.json"), this.peers);
	}

	readBlocked(): BlockedRecord[] {
		this.blocked ??= readJson<BlockedFile>(this.path("blocked.json"), { version: FILE_VERSION, blocked: [] });
		return this.blocked.blocked;
	}

	writeBlocked(blocked: BlockedRecord[]): void {
		this.blocked = { version: FILE_VERSION, blocked };
		writeJson(this.path("blocked.json"), this.blocked);
	}

	readControl(): ControlRecord[] {
		this.control ??= readJson<ControlFile>(this.path("control.json"), { version: FILE_VERSION, devices: [] });
		return this.control.devices;
	}

	writeControl(devices: ControlRecord[]): void {
		this.control = { version: FILE_VERSION, devices };
		writeJson(this.path("control.json"), this.control);
	}
}