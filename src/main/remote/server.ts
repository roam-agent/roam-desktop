/**
 * The LAN HTTP API this machine serves to another Roam desktop.
 *
 * Scope: everything the controlling machine needs and nothing more — who am I,
 * give me a token, which tabs are open, what is in one of them, let me watch
 * one, and let me type into one. It cannot create tabs here, cannot read files,
 * and cannot reach anything outside these routes. The one exception is
 * deliberate: `POST /v1/prompt` with no tab id is the `roam -p` shape — this
 * machine runs it headless, in a workspace of its own, with no tab of its own
 * opening in the window.
 *
 * Access rules, in the order they are applied:
 *
 *  - no `Origin` header: a browser tab must never reach this port;
 *  - `/v1/info`, `/v1/pair`, `/v1/pair/{id}` are open, because that is how a
 *    peer with no token introduces itself. `pair` is rate limited and only
 *    *asks* — a human on this machine still has to approve it;
 *  - everything else needs `Authorization: Bearer roam_…`, compared by sha256
 *    digest in constant time. A `once` grant dies after its first use.
 *
 * The pairing secret is fetched by long-poll, so a dropped poll at the moment of
 * approval would otherwise strand a grant the controller never received. The
 * ticket therefore keeps answering with the token for a short handoff window
 * (`PAIR_HANDOFF_MS`) and is then deleted. Only the holder of the ticket id can
 * ask, the id is 32 random bytes handed to the requester alone, and the LAN wire
 * is plaintext anyway — replay within that window adds no exposure.
 *
 * The server keeps no state that outlives the process except through the
 * injected store, so a crash mid-pairing costs at most one repeated request.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { ChatMessageDTO, SanitizedEvent } from "../../shared/ipc-types.ts";
import { mintToken, tokenMatches, type MintedToken } from "./identity.ts";
import type { BlockedRecord, TokenRecord } from "./remote-store.ts";

/** A tab as the other machine sees it. */
export interface ServerTabInfo {
	tabId: string;
	title: string;
	cwd: string;
	kind: "project" | "cowork";
	running: boolean;
	updatedAt?: number;
}

/** Who this machine is, for `/v1/info` and for the pair request we send. */
export interface ServerIdentity {
	deviceId: string;
	name: string;
	host: string;
	os: string;
	app: string;
	version: string;
}

/** A pairing ticket waiting for a human to answer the card. */
export interface PairingAsk {
	pairingId: string;
	deviceId: string;
	name: string;
	host: string;
	os: string;
	app?: string;
	version?: string;
	/** This device held a token before — the card can say "asks again". */
	returning: boolean;
	expiresAt: number;
	receivedAt: number;
}

export type PairingAnswer = "once" | "remember" | "deny" | "block";

/** Everything the server needs from the app. Injected so it can be harnessed. */
export interface RemoteServerDeps {
	identity(): ServerIdentity;
	/** Master switch. Off ⇒ every route answers 503. */
	enabled(): boolean;
	listTabs(): ServerTabInfo[];
	/** Full transcript of one tab, or `null` when it is gone. */
	snapshot(tabId: string): ChatMessageDTO[] | null;
	/**
	 * Stream one tab's events; returns an unsubscribe, or `null` when the tab is
	 * gone. The server adds its own heartbeat lines.
	 */
	subscribe(tabId: string, send: (event: Record<string, unknown>) => void): (() => void) | null;
	/** Type into an existing tab, exactly as if the user had. */
	prompt(tabId: string, text: string, from: string): Promise<void>;
	abort(tabId: string): Promise<void>;
	/**
	 * The `roam -p` shape: run a prompt with no tab named. This machine does the
	 * work silently — no tab, no window chrome — and accepts the prompt as soon
	 * as the run starts.
	 */
	promptDevice(text: string, from: string): Promise<void>;
	tokens(): TokenRecord[];
	saveTokens(tokens: TokenRecord[]): void;
	blocked(): BlockedRecord[];
	/** Show the approval card on this machine. */
	onPairRequest(ask: PairingAsk): void;
	/** One line in the settings audit list. */
	audit(entry: {
		kind: "pair_request" | "pair_approved" | "pair_denied" | "pair_blocked" | "pair_timeout";
		deviceId: string;
		deviceName: string;
		detail?: string;
	}): void;
}

/** Pairing must be answered within this window; the controller waits it out. */
const PAIR_TIMEOUT_MS = 180_000;
/** How long `GET /v1/pair/{id}` parks before answering "still waiting". */
const PAIR_POLL_MS = 25_000;
/** How long an answered ticket keeps handing its token to further polls. */
const PAIR_HANDOFF_MS = 120_000;
/** Request bodies are tiny JSON documents; anything larger is a mistake. */
const MAX_BODY = 64 * 1024;
/** Live event streams one token may hold open at once. */
const MAX_STREAMS_PER_TOKEN = 8;
/** Pairing attempts allowed per address per hour. */
const PAIR_LIMIT = 20;
const PAIR_WINDOW_MS = 60 * 60 * 1000;
const HEARTBEAT_MS = 15_000;

interface Stream {
	res: ServerResponse;
	timer: NodeJS.Timeout;
}

export interface PairResponse {
	status: "pending" | "approved" | "denied" | "blocked" | "timeout";
	token?: string;
	tokenId?: string;
	/** Present when approved: how long the grant lasts. */
	scope?: "once" | "remember";
}

interface PendingPair {
	ask: PairingAsk;
	/** Minted at approval time, handed to the waiter. */
	grant?: MintedToken;
	/** What the human chose, echoed back to the controller with the token. */
	grantScope?: "once" | "remember";
	status: PairResponse["status"];
	timer: NodeJS.Timeout;
	/** Long-poll waiters parked on this ticket. */
	waiters: Array<(body: PairResponse) => void>;
}

export class RemoteServer {
	private server: Server | null = null;
	private port = 0;
	private lastError = "";
	private readonly pending = new Map<string, PendingPair>();
	private readonly streams = new Map<string, Set<Stream>>();
	private readonly attempts = new Map<string, number[]>();
	private readonly askedBefore = new Set<string>();

	constructor(private readonly deps: RemoteServerDeps) {}

	/** The port actually bound (a requested port of 0 means "any free one"). */
	get boundPort(): number {
		return this.port;
	}

	get error(): string {
		return this.lastError;
	}

	get listening(): boolean {
		return this.server !== null;
	}

	/** Pairing tickets still waiting for an answer — for the settings DTO. */
	pendingAsks(): PairingAsk[] {
		return [...this.pending.values()].filter((p) => p.status === "pending").map((p) => p.ask);
	}

	/** Start or move to a new port. Returns false when the bind failed. */
	async start(port: number): Promise<boolean> {
		await this.stop();
		this.lastError = "";
		const server = createServer((req, res) => {
			this.handle(req, res).catch((err: unknown) => {
				this.lastError = err instanceof Error ? err.message : String(err);
				this.reply(res, 500, { error: "internal", detail: this.lastError });
			});
		});
		server.on("clientError", (_err, socket) => {
			// A peer that speaks garbage gets one line, not a stack trace.
			try {
				socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
			} catch {
				// already gone
			}
		});
		server.headersTimeout = 30_000;
		server.requestTimeout = 0;
		const bound = await new Promise<boolean>((resolve) => {
			server.once("error", (err: NodeJS.ErrnoException) => {
				this.lastError = err.code === "EADDRINUSE" ? `port ${port} is already in use` : err.message;
				resolve(false);
			});
			server.listen(port, () => resolve(true));
		});
		if (!bound) {
			server.close();
			return false;
		}
		this.server = server;
		this.port = (server.address() as AddressInfo | null)?.port ?? port;
		return true;
	}

	async stop(): Promise<void> {
		this.closeStreams();
		for (const pair of [...this.pending.values()]) {
			clearTimeout(pair.timer);
			this.settle(pair, "timeout");
		}
		this.pending.clear();
		const server = this.server;
		this.server = null;
		if (!server) return;
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			// Pending keep-alive sockets would otherwise hold `close` open.
			server.closeAllConnections?.();
		});
	}

	/** Drop every live stream — called when a grant is revoked. */
	closeStreams(): void {
		for (const set of this.streams.values()) {
			for (const stream of set) {
				clearInterval(stream.timer);
				try {
					stream.res.end();
				} catch {
					// already closed
				}
			}
		}
		this.streams.clear();
	}

	/**
	 * Answer a pairing card. `once` and `remember` both issue a token, and every
	 * older grant for the same device is revoked so a lost token cannot leave a
	 * live one behind.
	 */
	answerPairing(pairingId: string, answer: PairingAnswer): boolean {
		const pair = this.pending.get(pairingId);
		if (!pair || pair.status !== "pending") return false;
		const ask = pair.ask;
		if (answer === "deny") {
			this.settle(pair, "denied");
			this.deps.audit({ kind: "pair_denied", deviceId: ask.deviceId, deviceName: ask.name });
			return true;
		}
		if (answer === "block") {
			this.settle(pair, "blocked");
			this.deps.audit({ kind: "pair_blocked", deviceId: ask.deviceId, deviceName: ask.name });
			return true;
		}
		const minted = mintToken();
		const scope: TokenRecord["scope"] = answer === "once" ? "once" : "remember";
		const record: TokenRecord = {
			tokenId: minted.tokenId,
			deviceId: ask.deviceId,
			name: ask.name,
			host: ask.host,
			os: ask.os,
			hash: minted.hash,
			grantedAt: Date.now(),
			scope,
		};
		// Re-pairing replaces the old grant: two live tokens for one device is a
		// leak the settings pane could not explain.
		const kept = this.deps.tokens().filter((t) => t.deviceId !== ask.deviceId);
		this.deps.saveTokens([...kept, record]);
		pair.grant = minted;
		pair.grantScope = scope;
		this.settle(pair, "approved");
		this.deps.audit({ kind: "pair_approved", deviceId: ask.deviceId, deviceName: ask.name, detail: scope });
		return true;
	}

	/** Fail every pending ticket for one device (blocked while a card was open). */
	cancelPendingFor(deviceId: string, status: "blocked" | "denied"): void {
		for (const pair of this.pending.values()) {
			if (pair.ask.deviceId === deviceId && pair.status === "pending") this.settle(pair, status);
		}
	}
	// --- request plumbing ---------------------------------------------------

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		// A browser cannot reach this API at all: the only client is another Roam
		// desktop's main process, which sends no `Origin`. Refusing it here closes
		// the whole class of drive-by requests, CORS preflight included.
		if (typeof req.headers.origin === "string") {
			this.reply(res, 403, { error: "browser_clients_forbidden" });
			return;
		}
		if (!this.deps.enabled()) {
			this.reply(res, 503, { error: "disabled", detail: "remote control is switched off on this machine" });
			return;
		}

		const url = new URL(req.url ?? "/", "http://localhost");
		const parts = url.pathname.split("/").filter((p) => p !== "");
		if (parts[0] !== "v1") {
			this.reply(res, 404, { error: "not_found" });
			return;
		}

		// Open routes: a peer that has no token yet.
		if (req.method === "GET" && parts.length === 2 && parts[1] === "info") {
			this.reply(res, 200, { ...this.deps.identity(), requiresPairing: true });
			return;
		}
		if (req.method === "POST" && parts.length === 2 && parts[1] === "pair") {
			await this.handlePair(req, res);
			return;
		}
		if (req.method === "GET" && parts.length === 3 && parts[1] === "pair") {
			await this.handlePairPoll(res, parts[2]!);
			return;
		}

		// Everything below needs a token.
		const token = this.authenticate(req);
		if (!token) {
			res.setHeader("WWW-Authenticate", 'Bearer realm="roam"');
			this.reply(res, 401, { error: "unauthorized" });
			return;
		}
		if (this.deps.blocked().some((b) => b.deviceId === token.deviceId)) {
			this.reply(res, 403, { error: "blocked" });
			return;
		}

		if (req.method === "GET" && parts.length === 2 && parts[1] === "tabs") {
			this.reply(res, 200, { tabs: this.deps.listTabs() });
			return;
		}
		if (req.method === "POST" && parts.length === 2 && parts[1] === "prompt") {
			await this.handleDevicePrompt(req, res, token);
			return;
		}

		// Per-tab routes: /v1/tabs/{tabId}[/snapshot|/events|/prompt|/abort]
		if (parts[1] === "tabs" && parts.length >= 3 && parts.length <= 4) {
			const tabId = decodeURIComponent(parts[2]!);
			const action = parts[3] ?? "";
			const known = (): boolean => this.deps.listTabs().some((t) => t.tabId === tabId);
			if (action === "" && req.method === "GET") {
				const tab = this.deps.listTabs().find((t) => t.tabId === tabId);
				if (!tab) {
					this.reply(res, 404, { error: "unknown_tab" });
					return;
				}
				this.reply(res, 200, tab);
				return;
			}
			if (action === "snapshot" && req.method === "GET") {
				const snapshot = this.deps.snapshot(tabId);
				if (snapshot === null) {
					this.reply(res, 404, { error: "unknown_tab" });
					return;
				}
				this.reply(res, 200, { tabId, messages: snapshot });
				return;
			}
			if (action === "events" && req.method === "GET") {
				this.handleEvents(res, token, tabId);
				return;
			}
			if (action === "prompt" && req.method === "POST") {
				await this.handlePrompt(req, res, token, tabId, known());
				return;
			}
			if (action === "abort" && req.method === "POST") {
				if (!known()) {
					this.reply(res, 404, { error: "unknown_tab" });
					return;
				}
				await this.deps.abort(tabId);
				this.reply(res, 200, { ok: true });
				return;
			}
		}

		this.reply(res, 404, { error: "not_found" });
	}

	/** Digest-compare the presented token against every grant, newest first. */
	private authenticate(req: IncomingMessage): TokenRecord | null {
		const header = req.headers.authorization;
		if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
		const presented = header.slice("Bearer ".length).trim();
		if (presented === "") return null;
		const tokens = this.deps.tokens();
		for (let i = tokens.length - 1; i >= 0; i--) {
			const record = tokens[i]!;
			if (!tokenMatches(presented, record.hash)) continue;
			// A one-shot grant is spent by the request that used it.
			if (record.scope === "once") {
				if (record.usedAt !== undefined) return null;
				const spent: TokenRecord = { ...record, usedAt: Date.now() };
				this.deps.saveTokens(tokens.map((t) => (t.tokenId === record.tokenId ? spent : t)));
			}
			return record;
		}
		return null;
	}

	/** Body of a POST, or `null` when it is too large or not a JSON object. */
	private async readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			const buffer = chunk as Buffer;
			size += buffer.length;
			if (size > MAX_BODY) return null;
			chunks.push(buffer);
		}
		try {
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}

	private reply(res: ServerResponse, status: number, body: unknown): void {
		if (res.writableEnded || res.headersSent) return;
		const text = JSON.stringify(body);
		res.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(text),
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		});
		res.end(text);
	}

	// --- pairing ------------------------------------------------------------

	private rateLimited(address: string): boolean {
		const key = address === "" ? "local" : address;
		const now = Date.now();
		const list = (this.attempts.get(key) ?? []).filter((at) => now - at < PAIR_WINDOW_MS);
		list.push(now);
		this.attempts.set(key, list);
		return list.length > PAIR_LIMIT;
	}

	private async handlePair(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const address = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
		if (this.rateLimited(address)) {
			this.reply(res, 429, { error: "rate_limited", detail: `at most ${PAIR_LIMIT} pairing requests per hour` });
			return;
		}
		const body = await this.readBody(req);
		if (!body) {
			this.reply(res, 413, { error: "bad_request", detail: `body must be JSON under ${MAX_BODY} bytes` });
			return;
		}
		const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
		if (deviceId === "" || deviceId.length > 128) {
			this.reply(res, 400, { error: "bad_request", detail: "deviceId is required" });
			return;
		}
		if (deviceId === this.deps.identity().deviceId) {
			this.reply(res, 400, { error: "bad_request", detail: "that is this machine" });
			return;
		}
		if (this.deps.blocked().some((b) => b.deviceId === deviceId)) {
			this.reply(res, 202, { pairingId: "", status: "blocked" });
			return;
		}

		// One card per device: a peer that retries while its card is open gets the
		// same ticket back instead of stacking approvals.
		for (const pair of this.pending.values()) {
			if (pair.ask.deviceId === deviceId && pair.status === "pending") {
				this.reply(res, 202, { pairingId: pair.ask.pairingId, status: "pending" });
				return;
			}
		}

		const receivedAt = Date.now();
		const ask: PairingAsk = {
			pairingId: `${mintToken().tokenId}${mintToken().tokenId}`,
			deviceId,
			name: typeof body.name === "string" && body.name !== "" ? body.name.slice(0, 80) : deviceId,
			host: typeof body.host === "string" ? body.host.slice(0, 80) : "",
			os: typeof body.os === "string" ? body.os.slice(0, 60) : "",
			app: typeof body.app === "string" ? body.app.slice(0, 40) : undefined,
			version: typeof body.version === "string" ? body.version.slice(0, 40) : undefined,
			returning: this.deps.tokens().some((t) => t.deviceId === deviceId) || this.askedBefore.has(deviceId),
			expiresAt: receivedAt + PAIR_TIMEOUT_MS,
			receivedAt,
		};
		this.askedBefore.add(deviceId);
		const pair: PendingPair = {
			ask,
			status: "pending",
			timer: setTimeout(() => {
				this.settle(pair, "timeout");
				this.deps.audit({ kind: "pair_timeout", deviceId, deviceName: ask.name });
			}, PAIR_TIMEOUT_MS),
			waiters: [],
		};
		pair.timer.unref?.();
		this.pending.set(ask.pairingId, pair);
		this.deps.audit({ kind: "pair_request", deviceId, deviceName: ask.name, detail: address });
		this.deps.onPairRequest(ask);
		this.reply(res, 202, { pairingId: ask.pairingId, status: "pending" });
	}

	private async handlePairPoll(res: ServerResponse, pairingId: string): Promise<void> {
		const pair = this.pending.get(pairingId);
		if (!pair) {
			this.reply(res, 200, { status: "timeout" } satisfies PairResponse);
			return;
		}
		if (pair.status !== "pending") {
			// Answered: repeat the answer, token included, until the handoff window
			// closes. The controller's poll may have died right here, and a token
			// nobody received is worse than one fetched twice over the same LAN.
			this.reply(res, 200, this.pairBody(pair));
			return;
		}
		// Long-poll: hold the connection until the card is answered or the poll
		// window closes, so the controller sees the answer the moment it exists.
		const body = await new Promise<PairResponse>((resolve) => {
			let done = false;
			const finish = (result: PairResponse) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve(result);
			};
			const timer = setTimeout(() => finish({ status: "pending" }), PAIR_POLL_MS);
			timer.unref?.();
			pair.waiters.push(finish);
		});
		this.reply(res, 200, body);
	}

	private pairBody(pair: PendingPair): PairResponse {
		if (pair.status !== "approved") return { status: pair.status };
		return {
			status: "approved",
			token: pair.grant?.token,
			tokenId: pair.grant?.tokenId,
			scope: pair.grantScope ?? "remember",
		};
	}

	private settle(pair: PendingPair, status: PairResponse["status"]): void {
		if (pair.status !== "pending") return;
		pair.status = status;
		clearTimeout(pair.timer);
		const body = this.pairBody(pair);
		const waiters = pair.waiters.splice(0);
		for (const waiter of waiters) waiter(body);
		// The ticket lives on for the handoff window so a lost poll can be retried,
		// then disappears (see handlePairPoll).
		setTimeout(() => this.pending.delete(pair.ask.pairingId), PAIR_HANDOFF_MS).unref?.();
	}

	// --- tabs ---------------------------------------------------------------

	private async handlePrompt(
		req: IncomingMessage,
		res: ServerResponse,
		token: TokenRecord,
		tabId: string,
		known: boolean,
	): Promise<void> {
		const body = await this.readBody(req);
		if (!body) {
			this.reply(res, 413, { error: "bad_request" });
			return;
		}
		const text = typeof body.text === "string" ? body.text : "";
		if (text.trim() === "") {
			this.reply(res, 400, { error: "bad_request", detail: "text is required" });
			return;
		}
		if (!known) {
			this.reply(res, 404, { error: "unknown_tab" });
			return;
		}
		await this.deps.prompt(tabId, text, token.name || token.deviceId);
		this.reply(res, 202, { ok: true, tabId });
	}

	private async handleDevicePrompt(req: IncomingMessage, res: ServerResponse, token: TokenRecord): Promise<void> {
		const body = await this.readBody(req);
		if (!body) {
			this.reply(res, 413, { error: "bad_request" });
			return;
		}
		const text = typeof body.text === "string" ? body.text : "";
		if (text.trim() === "") {
			this.reply(res, 400, { error: "bad_request", detail: "text is required" });
			return;
		}
		await this.deps.promptDevice(text, token.name || token.deviceId);
		this.reply(res, 202, { ok: true });
	}

	private handleEvents(res: ServerResponse, token: TokenRecord, tabId: string): void {
		const owned = this.streams.get(token.tokenId) ?? new Set<Stream>();
		if (owned.size >= MAX_STREAMS_PER_TOKEN) {
			this.reply(res, 429, { error: "too_many_streams", detail: `at most ${MAX_STREAMS_PER_TOKEN} live streams` });
			return;
		}
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-store, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		res.write(": connected\n\n");

		let closed = false;
		const send = (event: Record<string, unknown>) => {
			if (closed || res.writableEnded) return;
			try {
				res.write(`data: ${JSON.stringify(event)}\n\n`);
			} catch {
				// The peer vanished mid-write; the close handler cleans up.
			}
		};
		const unsubscribe = this.deps.subscribe(tabId, send);
		if (!unsubscribe) {
			send({ type: "remote_error", message: "unknown_tab" });
			res.end();
			return;
		}
		const timer = setInterval(() => {
			if (!res.writableEnded) res.write(": hb\n\n");
		}, HEARTBEAT_MS);
		timer.unref?.();
		const stream: Stream = { res, timer };
		owned.add(stream);
		this.streams.set(token.tokenId, owned);

		const cleanup = (): void => {
			if (closed) return;
			closed = true;
			clearInterval(timer);
			unsubscribe();
			owned.delete(stream);
			if (owned.size === 0) this.streams.delete(token.tokenId);
		};
		res.on("close", cleanup);
		res.on("error", cleanup);
	}

	/** Events forwarded verbatim to the controlling machine, sanitized above. */
	static streamable(event: SanitizedEvent | null): Record<string, unknown> | null {
		return event ? (event as unknown as Record<string, unknown>) : null;
	}
}
