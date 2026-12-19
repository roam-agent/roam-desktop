/**
 * The controlling side: talking to another Roam desktop over the LAN.
 *
 * This module is deliberately thin — `fetch` for the request/response routes, a
 * stream reader for SSE, and a small amount of politeness around both. It owns
 * no windows and no sessions; it turns "deviceId + tab id + text" into HTTP and
 * turns the answer back into plain data.
 *
 * Two behaviours matter beyond the obvious ones:
 *
 *  - `pair()` waits up to three minutes for a human on the other machine, by
 *    long-polling the ticket. The other machine's server parks each poll for
 *    ~25 s, so this is a handful of requests, not a spin loop.
 *  - `subscribe()` reconnects on its own. A stream that closes because Wi-Fi
 *    hiccuped, or because the peer restarted, resumes after a short backoff;
 *    only a *refusal* (401 / 403 / 404) ends it. The caller is told about it
 *    through `onStatus` so the transcript row can show "reconnecting".
 */

import type { ChatMessageDTO, ListDirResultDTO, RemoteTabDTO, SkillDTO } from "../../shared/ipc-types.ts";
import type { ControlRecord } from "./remote-store.ts";

/** One tab as the target's `GET /v1/tabs` puts it on the wire. */
interface WireTab {
	tabId?: unknown;
	remoteTabId?: unknown;
	title?: unknown;
	cwd?: unknown;
	kind?: unknown;
	running?: unknown;
	updatedAt?: unknown;
}

/** Outcome of a pairing attempt, as the settings pane needs to report it. */
export type PairFailure =
	| "unreachable"
	| "not_roam"
	| "denied"
	| "blocked"
	| "timeout"
	| "rejected"
	| "busy";

export interface PairOk {
	ok: true;
	device: ControlRecord;
	/** What the target's human chose; `once` grants die after a single request. */
	scope: "once" | "remember";
}

export interface PairFailed {
	ok: false;
	status: PairFailure;
	detail: string;
}

export type PairOutcome = PairOk | PairFailed;

/** What a subscriber hears: events, plus connection state changes. */
export type StreamEvent = { kind: "event"; event: Record<string, unknown> } | { kind: "status"; status: StreamStatus; detail?: string };

export type StreamStatus = "open" | "reconnecting" | "closed";

export interface RemoteClientOptions {
	devices(): ControlRecord[];
	saveDevices(devices: ControlRecord[]): void;
	/** How long a human on the far side gets to answer. */
	pairTimeoutMs?: number;
	/** Per-request ceiling for the ordinary JSON routes. */
	requestTimeoutMs?: number;
}

/** A machine answering `/v1/info` well enough to pair with. */
export interface PeerInfo {
	deviceId: string;
	name: string;
	host: string;
	os: string;
	app?: string;
	version?: string;
	port?: number;
}

const DEFAULT_PAIR_TIMEOUT = 180_000;
const DEFAULT_REQUEST_TIMEOUT = 10_000;
/** The target writes a `: hb` comment every 15 s; silence past this is death. */
const STREAM_IDLE_MS = 45_000;
const BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000];
/** The target's poll window is 25 s; ask again just after it expires. */
const PAIR_POLL_GAP_MS = 200;

interface LiveStream {
	controller: AbortController;
	/** Set once the caller unsubscribes, so the loop knows not to reconnect. */
	stopped: boolean;
	attempt: number;
	tabId: string;
	deviceId: string;
}

/** `http://host:port` with IPv6 literals bracketed. */
export function baseUrl(address: string, port: number): string {
	const host = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
	return `http://${host}:${port}`;
}

/** Named network failures the UI can say something useful about. */
function describeError(err: unknown): string {
	if (err instanceof Error) {
		const code = (err as NodeJS.ErrnoException).code ?? "";
		if (code === "ECONNREFUSED") return "nothing is listening on that port";
		if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "this machine cannot reach that address";
		if (code === "ENOTFOUND") return "that address does not resolve";
		if (err.name === "AbortError" || err.name === "TimeoutError") return "the other machine did not answer";
		return err.message;
	}
	return String(err);
}

export class RemoteClient {
	private readonly streams = new Map<string, LiveStream>();
	private readonly pairTimeoutMs: number;
	private readonly requestTimeoutMs: number;

	constructor(private readonly opts: RemoteClientOptions) {
		this.pairTimeoutMs = opts.pairTimeoutMs ?? DEFAULT_PAIR_TIMEOUT;
		this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT;
	}

	/** Remembered grants, newest last. */
	devices(): ControlRecord[] {
		return this.opts.devices();
	}

	device(deviceId: string): ControlRecord | null {
		return this.opts.devices().find((d) => d.deviceId === deviceId) ?? null;
	}

	/** Ask who is at that address. Used by the "connect by address" path. */
	async info(address: string, port: number): Promise<{ ok: true; info: PeerInfo } | PairFailed> {
		const result = await this.request<PeerInfo>({ address, port }, "/v1/info", { open: true });
		if (!result.ok) {
			return {
				ok: false,
				status: result.httpStatus === 0 ? "unreachable" : "not_roam",
				detail: result.detail,
			};
		}
		const body = result.body;
		if (typeof body.deviceId !== "string" || body.deviceId === "") {
			return { ok: false, status: "not_roam", detail: "that address is not a Roam desktop" };
		}
		return {
			ok: true,
			info: {
				deviceId: body.deviceId,
				name: typeof body.name === "string" ? body.name : body.deviceId,
				host: typeof body.host === "string" ? body.host : "",
				os: typeof body.os === "string" ? body.os : "",
				app: typeof body.app === "string" ? body.app : undefined,
				version: typeof body.version === "string" ? body.version : undefined,
				port: typeof body.port === "number" ? body.port : port,
			},
		};
	}

	/**
	 * Pair with the machine at `address:port`.
	 *
	 * The request carries only *this* machine's identity — no secret, nothing the
	 * other side could reuse. The token comes back only after a human there says
	 * yes, and it is stored here immediately so a crash mid-pairing cannot leave
	 * the user with a grant they cannot see.
	 */
	async pair(address: string, port: number, self: PeerInfo): Promise<PairOutcome> {
		const started = Date.now();
		// Who is over there? The record we keep is *their* identity — this machine
		// is only what the request announces — and the open `/v1/info` is also the
		// cheapest way to fail early with "that is not a Roam desktop".
		const who = await this.info(address, port);
		if (!who.ok) return who;
		const target = who.info;
		const created = await this.request<{ pairingId?: string; status?: string }>(
			{ address, port },
			"/v1/pair",
			{
				open: true,
				method: "POST",
				body: { deviceId: self.deviceId, name: self.name, host: self.host, os: self.os, app: self.app, version: self.version },
			},
		);
		if (!created.ok) {
			if (created.httpStatus === 429) return { ok: false, status: "busy", detail: "too many attempts from this machine" };
			if (created.httpStatus === 0) return { ok: false, status: "unreachable", detail: created.detail };
			return { ok: false, status: "rejected", detail: created.detail };
		}
		const pairingId = typeof created.body.pairingId === "string" ? created.body.pairingId : "";
		if (created.body.status === "blocked") {
			return { ok: false, status: "blocked", detail: "this machine is blocked there" };
		}
		if (pairingId === "") return { ok: false, status: "rejected", detail: "the other machine refused to start pairing" };

		while (Date.now() - started < this.pairTimeoutMs) {
			const poll = await this.request<{ status?: string; token?: string; tokenId?: string; scope?: string }>(
				{ address, port },
				`/v1/pair/${encodeURIComponent(pairingId)}`,
				{ open: true, timeoutMs: 30_000 },
			);
			if (!poll.ok) return { ok: false, status: "unreachable", detail: poll.detail };
			const status = poll.body.status;
			if (status === "denied") return { ok: false, status: "denied", detail: "the request was declined" };
			if (status === "blocked") return { ok: false, status: "blocked", detail: "this machine was blocked" };
			if (status === "timeout") return { ok: false, status: "timeout", detail: "nobody answered on the other machine" };
			if (status === "approved") {
				const token = typeof poll.body.token === "string" ? poll.body.token : "";
				if (token === "") return { ok: false, status: "rejected", detail: "approved without a token" };
				const scope: "once" | "remember" = poll.body.scope === "once" ? "once" : "remember";
				const device: ControlRecord = {
					deviceId: target.deviceId,
					name: target.name,
					host: target.host,
					address,
					// The port we actually reached, not the one it advertises: they are
					// the same on a LAN, and differ only when a path was forwarded.
					port,
					token,
					tokenId: typeof poll.body.tokenId === "string" ? poll.body.tokenId : undefined,
					grantedAt: Date.now(),
				};
				const kept = this.opts.devices().filter((d) => d.deviceId !== target.deviceId);
				this.opts.saveDevices([...kept, device]);
				return { ok: true, device, scope };
			}
			// Still pending: the target's poll window just closed, ask again.
			await delay(PAIR_POLL_GAP_MS);
		}
		return { ok: false, status: "timeout", detail: "nobody answered in three minutes" };
	}

	async listTabs(deviceId: string): Promise<RemoteTabDTO[]> {
		const device = this.device(deviceId);
		if (!device) return [];
		// The wire speaks the target's own tab ids (`tabId`); every caller here
		// speaks `remoteTabId`, because a remote tab is named by where it lives.
		const result = await this.request<{ tabs?: WireTab[] }>(device, "/v1/tabs", {});
		if (!result.ok) return [];
		const rows = Array.isArray(result.body.tabs) ? result.body.tabs : [];
		const tabs: RemoteTabDTO[] = [];
		for (const row of rows) {
			const remoteTabId = typeof row.remoteTabId === "string" ? row.remoteTabId : typeof row.tabId === "string" ? row.tabId : "";
			// A row with no id could never be opened; drop it rather than paint a
			// button that cannot be pressed.
			if (remoteTabId === "") continue;
			tabs.push({
				remoteTabId,
				title: typeof row.title === "string" ? row.title : "",
				cwd: typeof row.cwd === "string" ? row.cwd : "",
				kind: row.kind === "cowork" ? "cowork" : "project",
				running: row.running === true,
				...(typeof row.updatedAt === "number" ? { updatedAt: row.updatedAt } : {}),
			});
		}
		return tabs;
	}

	async snapshot(deviceId: string, tabId: string): Promise<ChatMessageDTO[]> {
		const device = this.device(deviceId);
		if (!device) return [];
		const result = await this.request<{ messages?: ChatMessageDTO[] }>(
			device,
			`/v1/tabs/${encodeURIComponent(tabId)}/snapshot`,
			{},
		);
		if (!result.ok) return [];
		return Array.isArray(result.body.messages) ? result.body.messages : [];
	}

	async prompt(deviceId: string, tabId: string, text: string): Promise<boolean> {
		const device = this.device(deviceId);
		if (!device) return false;
		const result = await this.request(device, `/v1/tabs/${encodeURIComponent(tabId)}/prompt`, {
			method: "POST",
			body: { text },
			timeoutMs: 30_000,
		});
		return result.ok;
	}

	async abort(deviceId: string, tabId: string): Promise<boolean> {
		const device = this.device(deviceId);
		if (!device) return false;
		const result = await this.request(device, `/v1/tabs/${encodeURIComponent(tabId)}/abort`, { method: "POST" });
		return result.ok;
	}

	// --- the tab's own surroundings, seen from here -------------------------

	/**
	 * One directory level of a tab's folder **on that machine** — the same shape
	 * the local @-menu and Files panel get, so both surfaces paint it alike. An
	 * unreadable folder is an empty listing there too.
	 */
	async listDir(deviceId: string, tabId: string, subpath: string, prefix = ""): Promise<ListDirResultDTO> {
		const empty: ListDirResultDTO = { entries: [], truncated: false };
		const device = this.device(deviceId);
		if (!device) return empty;
		const query = new URLSearchParams({ path: subpath, prefix });
		const result = await this.request<ListDirResultDTO>(
			device,
			`/v1/tabs/${encodeURIComponent(tabId)}/files?${query.toString()}`,
			{},
		);
		if (!result.ok) return empty;
		return {
			entries: Array.isArray(result.body.entries) ? result.body.entries : [],
			truncated: result.body.truncated === true,
		};
	}

	/** The skills installed over there, as that tab's session sees them. */
	async skills(deviceId: string, tabId: string): Promise<SkillDTO[]> {
		const device = this.device(deviceId);
		if (!device) return [];
		const result = await this.request<{ skills?: SkillDTO[] }>(
			device,
			`/v1/tabs/${encodeURIComponent(tabId)}/skills`,
			{},
		);
		if (!result.ok) return [];
		return Array.isArray(result.body.skills) ? result.body.skills : [];
	}

	/** Rename that session there (this machine's sidebar says the same name). */
	async rename(deviceId: string, tabId: string, name: string): Promise<void> {
		await this.tabAction(deviceId, tabId, "rename", { name });
	}

	/** Fork that session to a sibling tab **on that machine**. */
	async clone(deviceId: string, tabId: string): Promise<void> {
		await this.tabAction(deviceId, tabId, "clone");
	}

	/** Move that tab to another folder there; resolves the folder it moved to. */
	async cd(deviceId: string, tabId: string, dirPath: string): Promise<string> {
		const body = await this.tabAction<{ cwd?: unknown }>(deviceId, tabId, "cd", { path: dirPath });
		return typeof body.cwd === "string" ? body.cwd : "";
	}

	/** Write that session out over there; resolves the path written there. */
	async exportSession(deviceId: string, tabId: string, outputPath = ""): Promise<string> {
		const body = await this.tabAction<{ path?: unknown }>(
			deviceId,
			tabId,
			"export",
			outputPath === "" ? {} : { path: outputPath },
		);
		return typeof body.path === "string" ? body.path : "";
	}

	/**
	 * One action on one tab there. A refusal is that machine's own message (a
	 * cowork tab cannot `/cd`, a session with no transcript cannot clone), thrown
	 * so the caller can show it verbatim instead of inventing a reason.
	 */
	private async tabAction<T = Record<string, unknown>>(
		deviceId: string,
		tabId: string,
		action: string,
		body: Record<string, unknown> = {},
	): Promise<T> {
		const device = this.device(deviceId);
		if (!device) throw new Error("That device is not paired with this one any more.");
		// `/cd` and `/export` do real work over there (a fork, a file write), so they
		// get a longer ceiling than the prompt route.
		const result = await this.request<T>(device, `/v1/tabs/${encodeURIComponent(tabId)}/${action}`, {
			method: "POST",
			body,
			timeoutMs: 120_000,
		});
		if (!result.ok) throw new Error(result.detail);
		return result.body;
	}

	/** The `roam -p` shape: the far side runs it, silently, and has no tab to
	 *  name. `true` means the prompt was accepted; a refusal on that side is an
	 *  error the caller can show (`false` only means "no such device here"). */
	async promptDevice(deviceId: string, text: string): Promise<boolean> {
		const device = this.device(deviceId);
		if (!device) return false;
		const result = await this.request(device, "/v1/prompt", {
			method: "POST",
			body: { text },
			timeoutMs: 60_000,
		});
		if (!result.ok) throw new Error(result.detail);
		return true;
	}

	/**
	 * Follow one remote tab. Returns an unsubscribe function; calling it twice is
	 * harmless. The stream reconnects by itself until then.
	 */
	subscribe(deviceId: string, tabId: string, onEvent: (message: StreamEvent) => void): () => void {
		const key = streamKey(deviceId, tabId);
		this.stopStream(key);
		const live: LiveStream = { controller: new AbortController(), stopped: false, attempt: 0, tabId, deviceId };
		this.streams.set(key, live);
		void this.pump(live, onEvent);
		return () => {
			this.stopStream(key);
		};
	}

	/** Drop a grant locally and cut its streams. */
	forget(deviceId: string): void {
		for (const [key, live] of [...this.streams]) {
			if (live.deviceId === deviceId) this.stopStream(key);
		}
		this.opts.saveDevices(this.opts.devices().filter((d) => d.deviceId !== deviceId));
	}

	/** Stop every stream — app shutdown, or the feature switched off. */
	close(): void {
		for (const key of [...this.streams.keys()]) this.stopStream(key);
	}

	// --- internals ----------------------------------------------------------

	private stopStream(key: string): void {
		const live = this.streams.get(key);
		if (!live) return;
		live.stopped = true;
		try {
			live.controller.abort();
		} catch {
			// already dead
		}
		this.streams.delete(key);
	}

	private async pump(live: LiveStream, onEvent: (message: StreamEvent) => void): Promise<void> {
		while (!live.stopped) {
			const device = this.device(live.deviceId);
			if (!device) {
				onEvent({ kind: "status", status: "closed", detail: "the grant was removed" });
				this.stopStream(streamKey(live.deviceId, live.tabId));
				return;
			}
			try {
				const response = await fetch(`${baseUrl(device.address, device.port)}/v1/tabs/${encodeURIComponent(live.tabId)}/events`, {
					headers: { authorization: `Bearer ${device.token}`, accept: "text/event-stream" },
					signal: live.controller.signal,
				});
				if (response.status === 401 || response.status === 403) {
					onEvent({ kind: "status", status: "closed", detail: response.status === 403 ? "blocked" : "the token was revoked" });
					this.stopStream(streamKey(live.deviceId, live.tabId));
					// The grant is dead on the far side; drop it here too so the list
					// does not keep advertising a machine we can no longer reach.
					if (response.status === 401) this.forget(live.deviceId);
					return;
				}
				if (response.status === 404) {
					onEvent({ kind: "status", status: "closed", detail: "the tab was closed on that machine" });
					this.stopStream(streamKey(live.deviceId, live.tabId));
					return;
				}
				if (response.status !== 200 || !response.body) {
					throw new Error(`stream refused (${response.status})`);
				}
				live.attempt = 0;
				onEvent({ kind: "status", status: "open" });
				await readEventStream(response.body, live.controller.signal, (event) => onEvent({ kind: "event", event }));
			} catch (err) {
				if (live.stopped) return;
				// A network failure: fall through to the backoff below.
				onEvent({ kind: "status", status: "reconnecting", detail: describeError(err) });
			}
			if (live.stopped) return;
			live.attempt += 1;
			const wait = BACKOFF_MS[Math.min(live.attempt - 1, BACKOFF_MS.length - 1)]!;
			await delay(wait);
		}
	}

	private async request<T>(
		target: { address: string; port: number } | ControlRecord,
		path: string,
		opts: { open?: boolean; method?: string; body?: unknown; timeoutMs?: number },
	): Promise<{ ok: true; body: T; httpStatus: number } | { ok: false; httpStatus: number; detail: string }> {
		const controller = new AbortController();
		const timeout = opts.timeoutMs ?? this.requestTimeoutMs;
		const timer = setTimeout(() => controller.abort(), timeout);
		timer.unref?.();
		const headers: Record<string, string> = { accept: "application/json" };
		if (!opts.open) {
			const token = (target as ControlRecord).token;
			if (!token) {
				clearTimeout(timer);
				return { ok: false, httpStatus: 401, detail: "no token for that machine" };
			}
			headers.authorization = `Bearer ${token}`;
		}
		const method = opts.method ?? "GET";
		if (opts.body !== undefined) headers["content-type"] = "application/json";
		try {
			const response = await fetch(`${baseUrl(target.address, target.port)}${path}`, {
				method,
				headers,
				body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
				signal: controller.signal,
			});
			const text = await response.text();
			let parsed: unknown = {};
			if (text !== "") {
				try {
					parsed = JSON.parse(text);
				} catch {
					parsed = {};
				}
			}
			const body = (typeof parsed === "object" && parsed !== null ? parsed : {}) as T;
			if (!response.ok) {
				// A 401 on a token-authenticated call means the far side no longer
				// honours this grant (revoked, blocked, or a one-shot grant spent by
				// this very request). Drop it here too, so the sidebar stops
				// advertising a machine nothing can reach any more.
				if (response.status === 401 && !opts.open) this.forget((target as ControlRecord).deviceId);
				// Prefer the far side's own sentence ("a cowork tab cannot change
				// folders") over its error code: every caller shows this string.
				const said = (body as { detail?: unknown }).detail;
				const detail =
					typeof said === "string" && said !== ""
						? said
						: typeof (body as { error?: unknown }).error === "string"
							? String((body as { error?: string }).error)
							: `HTTP ${response.status}`;
				return { ok: false, httpStatus: response.status, detail };
			}
			return { ok: true, body, httpStatus: response.status };
		} catch (err) {
			return { ok: false, httpStatus: 0, detail: describeError(err) };
		} finally {
			clearTimeout(timer);
		}
	}
}

/** Stable key for one (device, tab) subscription. */
export function streamKey(deviceId: string, tabId: string): string {
	return `${deviceId}::${tabId}`;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

/**
 * Read an SSE body, handing each `data:` payload to `onData`.
 *
 * Comments (`:` lines, which is what the target's heartbeat is) are consumed and
 * dropped: they exist to prove the socket is alive, and the fact that the read
 * loop is still running already proves that.
 */
async function readEventStream(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	onData: (event: Record<string, unknown>) => void,
): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let idle: NodeJS.Timeout | null = null;
	const resetIdle = (): void => {
		if (idle) clearTimeout(idle);
		idle = setTimeout(() => {
			// No heartbeat and no data for a minute: treat the socket as dead so the
			// caller reconnects rather than showing a frozen transcript forever.
			try {
				void reader.cancel();
			} catch {
				// already cancelled
			}
		}, STREAM_IDLE_MS);
		idle.unref?.();
	};
	resetIdle();
	try {
		for (;;) {
			if (signal.aborted) break;
			const { value, done } = await reader.read();
			if (done) break;
			resetIdle();
			buffer += decoder.decode(value, { stream: true });
			let split = buffer.indexOf("\n\n");
			while (split >= 0) {
				const block = buffer.slice(0, split);
				buffer = buffer.slice(split + 2);
				const data = block
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (data !== "") {
					try {
						const parsed: unknown = JSON.parse(data);
						if (typeof parsed === "object" && parsed !== null) onData(parsed as Record<string, unknown>);
					} catch {
						// A malformed line is not worth ending a session over.
					}
				}
				split = buffer.indexOf("\n\n");
			}
		}
	} finally {
		if (idle) clearTimeout(idle);
		try {
			await reader.cancel();
		} catch {
			// already released
		}
	}
}
