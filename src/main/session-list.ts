/**
 * The sidebar's session rows, and the two cheap things that keep them coming.
 *
 * `SessionManager.listAll()` parses **every transcript** to build its rows (649 MB
 * / 1142 files on this machine, ~3.2 s). The sidebar asks for the list on startup,
 * on window focus and on every `history` store event while a turn streams, so a
 * naive call per refresh re-reads the whole store several times a turn: the list
 * arrives late, and the main thread is busy the whole time it does.
 *
 * Two cures live here, both main-side and both invisible to the renderer's
 * contract (it still just awaits a `SessionListItemDTO[]`):
 *
 * - `SessionListCache` — the last finished listing, on disk. A launch paints rows
 *   immediately and a background rescan replaces them a moment later.
 * - `SessionListSource` — single-flight + throttled progress. Concurrent refreshes
 *   share one scan (never two sweeps over the same 649 MB), and a scan that has to
 *   run reports partial rows so a first-ever launch is not a blank pane.
 *
 * `SessionSearchQueue` is the same idea for text search: one sweep at a time, the
 * newest query preempts the running one, and each sweep pushes the matches it has
 * found so far — every keystroke used to start (and wait out) a full-store scan.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { SessionListItemDTO } from "../shared/ipc-types.ts";

/* Row shape changed (`kind` joined the row); a cache from before it would list
   every cowork session as a project row, so the version bumps with the shape. */
const CACHE_VERSION = 2;

/** A scan older than this is replaced in the background; rows stay on screen. */
export const FRESH_MS = 30_000;

/** A transcript path spelled the way a row spells it (so one file is one key). */
function pathKey(path: string): string {
	const full = resolve(path);
	return process.platform === "win32" ? full.toLowerCase() : full;
}

/** Partial rows are pushed at most this often while a scan runs. */
const PARTIAL_PUBLISH_MS = 250;

interface CacheFile {
	version: number;
	savedAt: number;
	items: SessionListItemDTO[];
}

/**
 * The last finished listing, served from memory and kept on disk.
 *
 * Rows are tiny DTOs (~300 KB for 1142 sessions) and the file is rewritten only
 * after a complete scan, so a normal launch is: read one JSON file, paint, and
 * let the rescan catch up.
 */
export class SessionListCache {
	private items: SessionListItemDTO[] | null = null;
	private savedAt = 0;
	private loaded = false;

	constructor(private readonly file: string | null) {}

	/** Rows from the last successful listing, or null before one has run. */
	get(): { items: SessionListItemDTO[]; savedAt: number } | null {
		this.load();
		return this.items ? { items: this.items, savedAt: this.savedAt } : null;
	}

	/** Store a finished listing; the write is best-effort and atomic. */
	put(items: SessionListItemDTO[]): void {
		this.items = sortByActivity(items);
		this.savedAt = Date.now();
		this.loaded = true;
		this.write();
	}

	/**
	 * Apply a change we already know is true (a deleted or renamed transcript)
	 * without waiting for the next scan — the scan still runs, it just cannot
	 * resurrect the row in the meantime.
	 */
	patch(edit: (items: SessionListItemDTO[]) => SessionListItemDTO[]): void {
		this.load();
		if (!this.items) return;
		this.items = sortByActivity(edit(this.items));
		this.write();
	}

	/** Forget everything: the next `list()` must scan. */
	clear(): void {
		this.items = null;
		this.savedAt = 0;
		this.loaded = true;
		this.write();
	}

	private load(): void {
		if (this.loaded) return;
		this.loaded = true;
		if (!this.file) return;
		try {
			const parsed = JSON.parse(readFileSync(this.file, "utf8")) as CacheFile;
			if (parsed?.version !== CACHE_VERSION || !Array.isArray(parsed.items)) return;
			this.items = parsed.items;
			this.savedAt = typeof parsed.savedAt === "number" ? parsed.savedAt : 0;
		} catch {
			// Missing or half-written cache: a scan will fill it.
		}
	}

	private write(): void {
		if (!this.file) return;
		try {
			const body: CacheFile = {
				version: CACHE_VERSION,
				savedAt: this.savedAt,
				items: this.items ?? [],
			};
			mkdirSync(dirname(this.file), { recursive: true });
			const tmp = `${this.file}.tmp`;
			writeFileSync(tmp, JSON.stringify(body));
			renameSync(tmp, this.file);
		} catch (err) {
			console.warn("[session-list] failed to write cache", err);
		}
	}
}

/** Newest activity first — the order the sidebar renders, and the SDK's order. */
export function sortByActivity(items: SessionListItemDTO[]): SessionListItemDTO[] {
	return [...items].sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified));
}

export interface SessionListSourceOptions {
	cache: SessionListCache;
	/** The store sweep. Receives a progress sink for partial rows. */
	scan: (onProgress: (rows: SessionListItemDTO[]) => void) => Promise<SessionListItemDTO[]>;
	/** Rows for sessions that are live in this process right now. */
	patch?: (rows: SessionListItemDTO[]) => SessionListItemDTO[];
	/** Push rows to the window (`final:false` = partial). */
	publish?: (rows: SessionListItemDTO[], final: boolean) => void;
	freshMs?: number;
	now?: () => number;
}

/**
 * One listing at a time, cache-first.
 *
 * `list()` never waits for a scan it does not need: with a cached snapshot it
 * returns immediately and (only when the snapshot is old) starts a background
 * rescan whose result is pushed through `publish`.
 */
export class SessionListSource {
	private inFlight: Promise<SessionListItemDTO[]> | null = null;
	private readonly now: () => number;
	/**
	 * Transcripts deleted in this process — path → the epoch at which they went.
	 *
	 * A delete cannot be expressed by patching the snapshot alone, because a sweep
	 * that was already reading the store finishes holding the file, and putting that
	 * listing back is exactly how a deleted session stayed in the sidebar until a
	 * force refresh. The ledger is applied to every listing, so no sweep can revive
	 * the row; a marker retires once a sweep that *started* after the delete lands,
	 * which keeps a transcript legitimately recreated at the same path (a re-import)
	 * visible.
	 */
	private readonly removed = new Map<string, number>();
	private epoch = 0;

	constructor(private readonly opts: SessionListSourceOptions) {
		this.now = opts.now ?? Date.now;
	}

	/** True while a store sweep is running (tests and diagnostics). */
	get scanning(): boolean {
		return this.inFlight !== null;
	}

	/**
	 * The rows to render. `refresh` forces a scan (after an import, say) and
	 * waits for it; otherwise a cached snapshot is served as-is.
	 */
	async list(refresh = false): Promise<SessionListItemDTO[]> {
		const cached = this.opts.cache.get();
		if (cached && !refresh) {
			const rows = this.patch(cached.items);
			const age = this.now() - cached.savedAt;
			if (age > (this.opts.freshMs ?? FRESH_MS)) {
				// Stale snapshot: paint it now, correct it when the scan lands.
				void this.rescan();
			}
			return rows;
		}
		return this.rescan();
	}

	/**
	 * A transcript was deleted: it leaves the snapshot now, and every listing from
	 * here on — including the one a sweep in flight is about to finish.
	 */
	remove(path: string): void {
		this.removed.set(pathKey(path), (this.epoch += 1));
		this.opts.cache.patch((items) => this.keep(items));
		this.rescanInBackground();
	}

	/** The newest rows without ever scanning (a mutation has just been applied). */
	peek(): SessionListItemDTO[] | null {
		const cached = this.opts.cache.get();
		return cached ? this.patch(cached.items) : null;
	}

	/** Drop the ledgers' entries — every listing passes through here. */
	private keep(rows: SessionListItemDTO[]): SessionListItemDTO[] {
		if (this.removed.size === 0) return rows;
		return rows.filter((row) => !this.removed.has(pathKey(row.path)));
	}

	/** Forget markers a sweep begun at `epoch` has already been able to see. */
	private absorb(epoch: number): void {
		for (const [path, at] of this.removed) if (at <= epoch) this.removed.delete(path);
	}

	private patch(rows: SessionListItemDTO[]): SessionListItemDTO[] {
		const visible = this.keep(rows);
		return this.opts.patch ? this.opts.patch(visible) : visible;
	}

	private rescan(): Promise<SessionListItemDTO[]> {
		const running = this.inFlight;
		if (running) return running;
		// A delete that lands mid-sweep must not be signalled away by that sweep.
		const startEpoch = this.epoch;
		// Only a cold store streams: with a snapshot already painted, per-pulse
		// pushes would just re-render the sidebar a dozen times for nothing.
		const cold = this.opts.cache.get() === null;
		let lastPush = 0;
		const scan = this.opts.scan((partial) => {
			if (!cold) return;
			const at = this.now();
			if (at - lastPush < PARTIAL_PUBLISH_MS) return;
			lastPush = at;
			this.opts.publish?.(this.patch(partial), false);
		});
		const run = scan
			.then((rows) => {
				const kept = this.keep(rows);
				this.opts.cache.put(kept);
				const patched = this.patch(kept);
				this.opts.publish?.(patched, true);
				this.absorb(startEpoch);
				return patched;
			})
			.finally(() => {
				if (this.inFlight === run) this.inFlight = null;
			});
		this.inFlight = run;
		return run;
	}

	/** Fire-and-forget rescan (a stale snapshot, or after a transcript changed). */
	rescanInBackground(): void {
		void this.rescan().catch((err) => console.warn("[session-list] rescan failed", err));
	}
}

/** Streaming search matches go out on this cadence (the first one goes at once). */
const SEARCH_PUBLISH_MS = 120;

type SearchWaiter = { resolve: (rows: SessionListItemDTO[]) => void; reject: (err: unknown) => void };

export interface SessionSearchOptions {
	/** One sweep over the store; calls `onMatches` with every match found so far. */
	scan: (
		query: string,
		onMatches: (rows: SessionListItemDTO[]) => void,
		signal: AbortSignal,
	) => Promise<SessionListItemDTO[]>;
	/** Progressive match pushes for `query`; `final` marks the completed set. */
	publish?: (query: string, rows: SessionListItemDTO[], final: boolean) => void;
	now?: () => number;
	publishMs?: number;
}

/**
 * Search queue: one sweep at a time, newest query wins — by *preemption*.
 *
 * The SDK's `search` is `listAll` + filter, so every query reads all transcripts
 * (~3 s here). Parking a newer query behind the running sweep paid that twice:
 * type past a sweep and the answer you wanted started only after the answer you
 * had moved past. A newer query now aborts the running sweep instead, and each
 * sweep streams the matches it has found so far, so the first rows land in a few
 * hundred ms while the full set keeps filling in.
 *
 * Superseded queries resolve with `[]`; the sidebar discards answers whose query
 * it has already moved past.
 */
export class SessionSearchQueue {
	private running: { query: string; controller: AbortController; waiters: SearchWaiter[] } | null = null;

	constructor(private readonly opts: SessionSearchOptions) {}

	search(query: string): Promise<SessionListItemDTO[]> {
		const text = query.trim();
		const running = this.running;
		if (!text) {
			running?.controller.abort();
			return Promise.resolve([]);
		}
		if (running?.query === text) {
			// The same text asked again while its own sweep runs: share it.
			return new Promise((resolve, reject) => running.waiters.push({ resolve, reject }));
		}
		if (running) {
			// Aborted *before* the successor starts: a sweep that is still parsing
			// would otherwise run alongside the new one for the rest of its pass.
			this.running = null;
			running.controller.abort();
			for (const waiter of running.waiters) waiter.resolve([]);
		}
		const entry = { query: text, controller: new AbortController(), waiters: [] as SearchWaiter[] };
		this.running = entry;
		return this.drain(entry);
	}

	private async drain(entry: { query: string; controller: AbortController; waiters: SearchWaiter[] }): Promise<SessionListItemDTO[]> {
		const now = this.opts.now ?? Date.now;
		const publishMs = this.opts.publishMs ?? SEARCH_PUBLISH_MS;
		let lastPush = 0;
		try {
			const rows = await this.opts.scan(
				entry.query,
				(matches) => {
					const at = now();
					if (lastPush !== 0 && at - lastPush < publishMs) return;
					lastPush = at;
					this.opts.publish?.(entry.query, matches, false);
				},
				entry.controller.signal,
			);
			this.opts.publish?.(entry.query, rows, true);
			for (const waiter of entry.waiters) waiter.resolve(rows);
			return rows;
		} catch (err) {
			// An aborted sweep was superseded; its callers already resolved empty.
			if (entry.controller.signal.aborted) {
				for (const waiter of entry.waiters) waiter.resolve([]);
				return [];
			}
			for (const waiter of entry.waiters) waiter.reject(err);
			throw err;
		} finally {
			if (this.running === entry) this.running = null;
		}
	}
}