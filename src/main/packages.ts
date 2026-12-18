// PackageStore — SDK-backed facade for the Settings → Packages pane.
//
// pi packages are global: with PI_CODING_AGENT_DIR unset in the desktop main
// process, the SDK maintenance defaults (agentDir = getAgentDir()) resolve to
// the shared base agent dir (~/.pi/agent), matching the CLI's `pi install`.
import "./sdk-shim.ts";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { PackageDTO, PackageLogEntryDTO, PackageProgressDTO } from "../shared/ipc-types.ts";
import { t } from "../shared/i18n/index.ts";

const sdk = await import("@roam-agent/roam-sdk");

/**
 * Rejection message for a user-cancelled op. The renderer matches it verbatim
 * to show a neutral "cancelled" status instead of a red error, so keep it
 * stable and in sync with `packages-pane.ts`.
 */
export const PACKAGE_CANCELLED = "Cancelled.";
/**
 * Rejection for a second install/remove/update while one is running. The window
 * disables its buttons, so this only fires for out-of-band callers (a reopened
 * window, a reloaded renderer) — better a visible refusal than a call that
 * silently queues behind the running op and resets its activity log.
 */
export const PACKAGE_BUSY = "Another package operation is running — wait for it to finish.";

/** Lines kept in the activity log — a long `git clone` can emit hundreds. */
const PACKAGE_LOG_LIMIT = 500;

/** A readable line for a progress event that carries no message of its own. */
function progressHeadline(event: PackageProgressDTO): string {
	const target = event.source ? `${event.action} ${event.source}` : event.action;
	switch (event.type) {
		case "start":
			return `${target} started…`;
		case "complete":
			return `${target} complete.`;
		case "error":
			return `${target} failed.`;
		default:
			return `${target}.`;
	}
}

/**
 * Local-path sources are stored relative to the process cwd; the desktop main
 * process cwd is just wherever the app was launched from, so absolutize them
 * (with ~ expansion) to keep the stored declaration stable. npm/git sources
 * pass through untouched.
 */
function normalizeSource(source: string): string {
	if (source === "~" || source.startsWith("~/")) return path.resolve(os.homedir(), source.slice(2));
	if (
		source.startsWith("/") ||
		source.startsWith("./") ||
		source.startsWith("../") ||
		source.startsWith("." + path.sep) ||
		source.startsWith(".." + path.sep)
	)
		return path.resolve(process.cwd(), source);
	return source;
}

/**
 * The SDK shells out to npm/git (and npm's shebang needs node on PATH), so a
 * desktop-only install without those tools fails with a raw `spawn ENOENT`.
 * Reword that into an actionable message; anything else passes through.
 */
function rewordSpawnError(err: unknown): Error {
	const message = err instanceof Error ? err.message : String(err);
	const match = message.match(/spawn\s+(\S+)\s+ENOENT/);
	if (match) {
		const tool = match[1];
		let hint: string;
		if (tool === "npm" || tool === "npx" || tool === "node") {
			hint = "Node.js (which includes npm) is required for npm packages — install it from https://nodejs.org or with `brew install node`, then restart the app.";
		} else if (tool === "git") {
			hint = "git is required for this package — install it with `xcode-select --install` or from https://git-scm.com, then restart the app.";
		} else {
			hint = `'${tool}' was not found on PATH. Install it and restart the app.`;
		}
		return new Error(`${hint} (spawn ${tool} ENOENT)`);
	}
	return err instanceof Error ? err : new Error(message);
}

/** Resolve a CLI tool to an absolute path on the (startup-repaired) PATH. */
function findOnPath(bin: string): string | null {
	const names = process.platform === "win32" ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const full = path.join(dir, name);
			if (existsSync(full)) return full;
		}
	}
	return null;
}

interface ToolSetting {
	mode: "auto" | "manual";
	path: string;
}

/** Read the roam `packageTools` block the settings layer persists (defensive parse). */
function toolSettings(): Record<"npm" | "git", ToolSetting> {
	const block = sdk.readRoamSettings().packageTools as { npm?: unknown; git?: unknown } | undefined;
	const parse = (value: unknown): ToolSetting => {
		if (typeof value === "object" && value !== null) {
			const { mode, path: toolPath } = value as { mode?: unknown; path?: unknown };
			if (mode === "manual" && typeof toolPath === "string" && toolPath.trim() !== "") {
				return { mode: "manual", path: toolPath.trim() };
			}
		}
		return { mode: "auto", path: "" };
	};
	return { npm: parse(block?.npm), git: parse(block?.git) };
}

/**
 * Resolve one tool honoring its setting: manual mode checks the configured
 * binary path itself (win32: .exe/.cmd variants when it has no extension),
 * auto mode probes PATH.
 */
function resolveTool(bin: "npm" | "git"): string | null {
	const setting = toolSettings()[bin];
	if (setting.mode === "manual") {
		const candidates =
			process.platform === "win32" && !/\.(exe|cmd)$/i.test(setting.path)
				? [setting.path, `${setting.path}.exe`, `${setting.path}.cmd`]
				: [setting.path];
		for (const candidate of candidates) {
			if (existsSync(candidate)) return candidate;
		}
		return null;
	}
	return findOnPath(bin);
}

/**
 * State of the op currently holding the queue. The SDK's install path has no
 * abort plumbing (it spawns npm/git through its own `spawnProcess` and returns
 * when the child exits), so cancellation works from the outside: the processes
 * the op spawns are killed, and the op's outcome is discarded (no extension
 * cache flush, no onChanged) once it settles.
 */
interface OpSlot {
	/** Set by cancel(); the op rejects with PACKAGE_CANCELLED when it settles. */
	cancelled: boolean;
	/** Descendants of this process when the op started — never killed. */
	baseline: Set<number>;
	/** Pending SIGKILL escalation timers (cleared when the op settles). */
	timers: ReturnType<typeof setTimeout>[];
}

/** pid → parent pid for every visible process (empty when unavailable). */
function processTable(): Map<number, number> {
	const table = new Map<number, number>();
	let out = "";
	try {
		out =
			process.platform === "win32"
				? execFileSync(
						"powershell.exe",
						[
							"-NoProfile",
							"-NonInteractive",
							"-Command",
							'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
						],
						{ encoding: "utf8", timeout: 8000, windowsHide: true },
					)
				: execFileSync("ps", ["-ax", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 4000 });
	} catch {
		// Sandboxed/odd environment: cancellation degrades to discarding the result.
		return table;
	}
	for (const line of out.split("\n")) {
		const parts = line.trim().split(/\s+/).map((value) => Number.parseInt(value, 10));
		const pid = parts[0] ?? Number.NaN;
		const ppid = parts[1] ?? Number.NaN;
		if (Number.isFinite(pid) && Number.isFinite(ppid)) table.set(pid, ppid);
	}
	return table;
}

/** Transitive descendant pids of `root` in a process table. */
function descendants(table: Map<number, number>, root: number): Set<number> {
	const children = new Map<number, number[]>();
	for (const [pid, ppid] of table) {
		const siblings = children.get(ppid);
		if (siblings) siblings.push(pid);
		else children.set(ppid, [pid]);
	}
	const found = new Set<number>();
	const stack = [root];
	while (stack.length > 0) {
		for (const pid of children.get(stack.pop()!) ?? []) {
			if (found.has(pid)) continue;
			found.add(pid);
			stack.push(pid);
		}
	}
	return found;
}

function signalPid(pid: number, force: boolean): void {
	try {
		if (process.platform === "win32") {
			execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000, windowsHide: true });
		} else {
			process.kill(pid, force ? "SIGKILL" : "SIGTERM");
		}
	} catch {
		// Already gone (or not ours) — nothing to do.
	}
}

export class PackageStore {
	/** Serializes install/remove/update so concurrent ops can never interleave. */
	private queue: Promise<unknown> = Promise.resolve();
	/** Ops enqueued but not yet settled (0 or 1 — a second one is refused, see enqueue). */
	private pending = 0;
	/** The op holding the queue (null while idle) — the cancellation slot. */
	private current: OpSlot | null = null;
	/** Activity log, oldest first; bounded by PACKAGE_LOG_LIMIT. */
	private logEntries: PackageLogEntryDTO[] = [];
	/** Monotonic line id — lets a window drop the lines it has already painted. */
	private logId = 0;

	/**
	 * Fired (main side) after any successful install/remove/update. The app
	 * uses it to prompt for restarting open sessions — extensions are loaded
	 * and bound at session creation, so only fresh sessions see the change.
	 */
	onChanged?: () => void;

	constructor(
		private pushEntry: (entry: PackageLogEntryDTO) => void,
		private pushReset: () => void,
	) {}

	/** True while an install/remove/update runs — the Packages window refuses to close then. */
	get busy(): boolean {
		return this.pending > 0;
	}

	/**
	 * Stop the running op: kill the processes it spawned (the SDK has no abort
	 * plumbing) and mark its outcome discarded. Returns false when nothing was
	 * running. The op settles on its own once the killed children exit, rejecting
	 * with PACKAGE_CANCELLED.
	 */
	cancel(): boolean {
		const slot = this.current;
		if (!slot || slot.cancelled) return false;
		slot.cancelled = true;
		const leftovers = [...descendants(processTable(), process.pid)].filter((pid) => !slot.baseline.has(pid));
		for (const pid of leftovers) signalPid(pid, false);
		if (leftovers.length > 0 && process.platform !== "win32") {
			// npm/git ignore SIGTERM while writing; escalate for anything still alive.
			slot.timers.push(
				setTimeout(() => {
					for (const pid of leftovers) signalPid(pid, true);
				}, 1500),
			);
		}
		return true;
	}

	/**
	 * Drop every cached extension factory so the next session rebuilds them
	 * from disk. Matters for updates/removals: factories are cached per
	 * resolved path for the life of the process, so without this a new session
	 * could keep running the pre-update code.
	 */
	private clearExtensionFactories(): void {
		sdk.clearExtensionCache();
	}

	/** The activity log, oldest first — replayed by a window that just opened. */
	log(): PackageLogEntryDTO[] {
		return this.logEntries.slice();
	}

	/**
	 * Empty the log and tell the windows — every operation starts a fresh
	 * record, so the panel only ever shows the current (or last) run instead of
	 * a growing pile the reader has to sift through.
	 */
	private resetLog(): void {
		this.logEntries = [];
		this.pushReset();
	}

	/** Record a host-level line (cancellation, close refusal) in the log panel. */
	notice(message: string, type: "notice" | "error" = "notice"): void {
		this.record({ type, message });
	}

	/** Append one line to the log (bounded) and push it live to the windows. */
	private record(entry: Omit<PackageLogEntryDTO, "id" | "time">): void {
		const line: PackageLogEntryDTO = { ...entry, id: ++this.logId, time: Date.now() };
		this.logEntries.push(line);
		if (this.logEntries.length > PACKAGE_LOG_LIMIT) {
			this.logEntries.splice(0, this.logEntries.length - PACKAGE_LOG_LIMIT);
		}
		this.pushEntry(line);
	}

	/**
	 * Log one SDK progress event. Events arriving after cancel() are dropped:
	 * they are the killed child's death rattle, which failOp() replaces with a
	 * single neutral "Cancelled" line.
	 */
	private recordProgress(event: PackageProgressDTO, slot: OpSlot): void {
		if (slot.cancelled) return;
		this.record({
			type: event.type,
			action: event.action,
			source: event.source,
			message: event.message ?? progressHeadline(event),
		});
	}

	/** Record the op's failure in the log, then throw what the renderer shows. */
	private failOp(err: unknown, slot: OpSlot): never {
		if (slot.cancelled) {
			this.record({ type: "notice", message: t("packages.cancelled") });
			throw new Error(PACKAGE_CANCELLED);
		}
		const error = rewordSpawnError(err);
		this.record({ type: "error", message: error.message });
		throw error;
	}

	/** Configured packages from the base settings.json (sync SDK call). */
	list(): PackageDTO[] {
		return sdk.listPackages().map(({ source, scope, filtered, installedPath }) => ({
			source,
			scope,
			filtered,
			installedPath,
		}));
	}

	/**
	 * Absolute paths of the CLI tools package ops shell out to (npm/git), or
	 * null when unavailable — the renderer gates inputs on these. Honors the
	 * per-tool location setting (auto PATH probe vs. manual binary path).
	 */
	checkTools(): { npm: string | null; git: string | null } {
		return { npm: resolveTool("npm"), git: resolveTool("git") };
	}

	/** Adds the source, installs it, and resolves to the fresh list. */
	install(source: string): Promise<PackageDTO[]> {
		const normalized = normalizeSource(source);
		return this.enqueue(async (slot) => {
			try {
				await sdk.installPackage(normalized, {
					onProgress: (event) => this.recordProgress(event, slot),
				});
				this.throwIfCancelled(slot);
				this.clearExtensionFactories();
				this.onChanged?.();
			} catch (err) {
				this.failOp(err, slot);
			}
			return this.list();
		});
	}

	/** A cancelled op rejects instead of reporting whatever its killed child left behind. */
	private throwIfCancelled(slot: OpSlot): void {
		if (slot.cancelled) throw new Error(PACKAGE_CANCELLED);
	}

	/** Removes the source's declaration and checkout; resolves to the fresh list. */
	remove(source: string): Promise<PackageDTO[]> {
		return this.enqueue(async (slot) => {
			try {
				const removed = await sdk.removePackage(source);
				this.throwIfCancelled(slot);
				if (!removed) throw new Error(`'${source}' is not a configured package.`);
				this.clearExtensionFactories();
				this.onChanged?.();
			} catch (err) {
				this.failOp(err, slot);
			}
			return this.list();
		});
	}

	/** Upgrades one package (source given) or all of them; resolves to the fresh list. */
	update(source?: string): Promise<PackageDTO[]> {
		return this.enqueue(async (slot) => {
			try {
				await sdk.updatePackages(source, {
					onProgress: (event) => this.recordProgress(event, slot),
				});
				this.throwIfCancelled(slot);
				this.clearExtensionFactories();
				this.onChanged?.();
			} catch (err) {
				this.failOp(err, slot);
			}
			return this.list();
		});
	}

	/**
	 * Manual tool locations must be visible to the child processes the SDK
	 * spawns (npm's shebang also needs node, which usually sits next to npm) —
	 * so prepend their directories to PATH for the duration of an op. The queue
	 * serializes ops, which makes mutating the process env here race-free.
	 */
	private async withManualToolPath<T>(op: () => Promise<T>): Promise<T> {
		const dirs: string[] = [];
		for (const tool of ["npm", "git"] as const) {
			const setting = toolSettings()[tool];
			if (setting.mode === "manual") {
				const resolved = resolveTool(tool);
				if (resolved) dirs.push(path.dirname(resolved)); // missing binary adds nothing
			}
		}
		if (dirs.length === 0) return op();
		const oldPath = process.env.PATH;
		process.env.PATH = [...new Set(dirs), oldPath ?? ""].join(path.delimiter);
		try {
			return await op();
		} finally {
			process.env.PATH = oldPath;
		}
	}

	/** Tail-chain mutex shared by all three mutations — exactly one op at a time. */
	private enqueue<T>(op: (slot: OpSlot) => Promise<T>): Promise<T> {
		if (this.pending > 0) return Promise.reject(new Error(PACKAGE_BUSY));
		this.pending++;
		const run = (): Promise<T> =>
			this.withManualToolPath(async () => {
				const slot: OpSlot = {
					cancelled: false,
					// Snapshot before the op spawns anything so cancel() can tell the
					// npm/git children apart from this process' pre-existing children
					// (MCP servers, tool runs) and never touches the latter.
					baseline: descendants(processTable(), process.pid),
					timers: [],
				};
				this.current = slot;
				// One op at a time: every operation starts a fresh record, so a second
				// request must never wipe the running one's output.
				this.resetLog();
				try {
					return await op(slot);
				} finally {
					this.current = null;
					for (const timer of slot.timers) clearTimeout(timer);
				}
			});
		const next = this.queue.then(run, run);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		// Settle the guard on the chain, not inside the callback: a throwing
		// pre-flight (unreadable settings, PATH setup) would otherwise leave the
		// store locked against every later op.
		return next.finally(() => {
			this.pending--;
		});
	}
}
