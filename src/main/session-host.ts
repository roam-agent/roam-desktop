/**
 * SessionHost: owns every agent session in the main process, one runtime per tab.
 *
 * A tab is created up front (cwd + profile); the SDK runtime is created
 * lazily on first prompt or on an explicit resume. The runtime — not a bare
 * AgentSession — is what lets tabs survive session replacement: /cd, clone,
 * and fork-from-message swap the session object under us, and `onRebind`
 * re-attaches the event subscription and pushes fresh meta each time.
 * Session events are sanitized and pushed to the renderer, keyed by tabId so
 * background tabs keep working while the user types elsewhere.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { WebContents } from "electron";
import "./sdk-shim.ts";
import { createHtmlDiagramTool } from "./diagram-tool.ts";
import { createImagePreviewTool } from "./image-tool.ts";
import { createOpenSessionTool } from "./self-tool.ts";
import { createCoworkFolder, isCoworkPath } from "./cowork.ts";
import { onLiveBranch } from "./fork-targets.ts";
import { listDirIn } from "./list-dir.ts";
import { relocateSessionFile, removeSessionCopies } from "./session-store.ts";
import type { AgentSession, AgentSessionEvent, InlineExtension, PermissionModeState, AgentSessionRuntime, SessionInfo, SettingsManager, SlashCommandInfo } from "@roam-agent/roam-sdk";
import { composePromptText } from "../shared/attachments.ts";
import {
	IPC,
	type ChatMessageDTO,
	type CommandDTO,
	type PermissionMode,
	type BashResultDTO,
	type CompactResultDTO,
	type CompactionPatch,
	type CompactionSettingsDTO,
	type EnsureResult,
	type ForkTargetDTO,
	type ListDirResultDTO,
	type LocalTabKind,
	type ImportedSessionDTO,
	type ModelRefDTO,
	type OpenSessionAckDTO,
	type OpenSessionRequestDTO,
	type PromptResultDTO,
	type QueueDTO,
	type SanitizedEvent,
	type SessionListItemDTO,
	type SessionMetaDTO,
	type SkillDTO,
	type TabCloseResult,
	type TabDescriptor,
	type TabKind,
	type TaskDTO,
} from "../shared/ipc-types.ts";
import type { DialogBridge } from "./dialogs.ts";
import type { ProfileStore } from "./profiles.ts";
import { sanitizeBranchSnapshot, sanitizeEvent, setDiagramSvgRenderer } from "./session-sanitize.ts";
import { SessionListCache, SessionListSource, SessionSearchQueue } from "./session-list.ts";

// Imported dynamically so the sdk-shim module (a static import above) installs
// the global require before @roam-agent/roam-sdk's ESM bundle evaluates — static imports
// of externals would be hoisted above the shim by the bundler.
const sdk = await import("@roam-agent/roam-sdk");
type SdkTask = import("@roam-agent/roam-sdk").Task;
const {
	createPermissionsExtension,
	createPlusAgentSessionRuntime,
	listMcpServers,
	getAutoCompactThresholdPercent,
	setAutoCompactThresholdPercent,
	getContextFloorTokens,
	setContextFloorTokens,
	getContextWindowCapTokens,
	setContextWindowCapTokens,
} = sdk;

// draw_diagram display cards: hand the sanitizer the SDK's diagram SVG
// renderer so diagram tool results render as inline visuals instead of an
// ASCII/JSON blob. The d.ts may lag a published sdk, so probe defensively —
// without it the card still renders the tool's own ASCII.
const renderDiagramSvg = (sdk as { renderDiagramSvg?: (spec: never) => string }).renderDiagramSvg;
if (typeof renderDiagramSvg === "function") setDiagramSvgRenderer(renderDiagramSvg);

// The published @roam-agent/roam-sdk runtime (api.js bundles the newer coding-agent
// sources) has these members, but its type surface re-exports the published
// @earendil-works/pi-coding-agent d.ts, which lags behind. Declaring the
// shape locally keeps both the registry install and a linked ../pi build
// typecheck-clean; the members are guaranteed present at runtime either way.
// Remove this once the published coding-agent types carry them.
/** MCP bridge factory: registers mcp__<server>__<tool> tools from a config
 *  loader. Probed like the diagram renderer — a d.ts lag must not break the
 *  build, and without it the tabs simply show no MCP tools. */
const createMcpExtension = (
	sdk as unknown as {
		createMcpExtension?: (options: {
			loadConfig?: () => ReturnType<typeof listMcpServers> | Promise<ReturnType<typeof listMcpServers>>;
		}) => InlineExtension;
	}
).createMcpExtension;
type SessionManagerSurface = (typeof sdk)["SessionManager"] & {
	search(query: string): Promise<SessionInfo[]>;
	deleteSession(filePath: string): boolean;
};
const SessionManager = sdk.SessionManager as SessionManagerSurface;
/**
 * Session export/import (the SDK's `session-share` helpers). Also missing from
 * the published api.d.ts, so it is probed like `executeBash` and the diagram
 * renderer above; the functions live on the same module namespace.
 *
 * A shared session is a `.roam` file: a ZIP holding `session.md` (readable
 * summary) and `session.jsonl` (the record). Export writes the archive, import
 * reads only the record, so neither side needs a model.
 */
type SessionShareApi = {
	/** Writes the session archive (SDK default path when `outputPath` is
	 *  omitted); returns the path written. */
	writeSessionArchive: (manager: unknown, outputPath?: string) => string;
	/** Restores an archive into the session dir; `openSessionId` is the session
	 *  the caller currently has open (the SDK refuses to replace it). */
	importSessionArchive: (
		inputPath: string,
		options?: { openSessionId?: string },
	) => { id: string; cwd: string; path: string; replaced: boolean };
	/** Suggested export path (the archive's canvas: `<cwd>/<id>.roam`). */
	defaultSessionArchivePath: (manager: unknown) => string;
	/** Throws SessionShareError when the bytes are not a session archive. */
	parseSessionArchive: (bytes: Uint8Array) => { header: { id: string } };
	/** Writes only the readable `session.md` half (an explicit `.md` path). */
	writeSessionSummary: (manager: unknown, outputPath: string) => string;
};
const sessionShare = sdk as unknown as Partial<SessionShareApi>;
type SessionManagerInstance = ReturnType<SessionManagerSurface["open"]>;
type PlusAgentSession = AgentSession & {
	getSlashCommands(): SlashCommandInfo[];
	/** Live "compaction or branch summary in flight" flag (upstream coding-agent
	 *  getter; the bundled d.ts lags). */
	readonly isCompacting: boolean;
	/** Transcript manager (upstream coding-agent field; the bundled d.ts lags).
	 *  `getBranch()` returns the full active leaf→root path — every entry type,
	 *  with NO compaction filtering — which is what the resume snapshot needs
	 *  (`session.messages` is the compaction-aware model context instead). */
	readonly sessionManager: { getBranch(): unknown[] };
};

interface TabHandle {
	tabId: string;
	cwd: string;
	/** Read off the cwd (`isCoworkPath`), never stored separately: resume, fork
	 *  and /cd all move `cwd`, and the kind has to follow it. */
	profileName: string | null;
	agentDir: string;
	agentDirWarning?: string;
	runtime: AgentSessionRuntime | null;
	/** Re-attached on every rebind; the old AgentSession object is dead. */
	unsubscribe: (() => void) | null;
	/** Pinned todo subscription (roam-tasks store); re-attached on rebind. */
	taskUnsub: (() => void) | null;
	lastStreaming: boolean;
	/** Last meta pushed, so refreshMeta() can skip unchanged payloads. */
	lastMetaJson: string;
	/** Throttle stamp for meta refreshes triggered by high-frequency run events
	 *  (message_update): the context estimate walks the whole transcript, so it
	 *  is re-queried at most once per META_STREAM_THROTTLE_MS while streaming. */
	lastMetaRefreshAt: number;
	/** Tool-permission mode holder shared with the roam-permissions
	 *  extension (the live truth for the gate; survives session replacement). */
	permission: PermissionModeState;
	/** Waiters parked by submitPrompt while the session compacts; released on
	 *  `compaction_end` (and on rebind/teardown so a retry never strands). */
	compactionWaiters: Array<() => void>;
}

const FORK_PREVIEW_LIMIT = 160;
const META_STREAM_THROTTLE_MS = 1000;

function modelRef(model: { provider: string; id: string } | undefined): string {
	return model ? `${model.provider}/${model.id}` : "";
}

/** "provider/modelId" -> "modelId" (refs without a slash are returned as-is). */
function modelRefSuffix(ref: string): string {
	const slash = ref.indexOf("/");
	return slash < 0 ? ref : ref.slice(slash + 1);
}

/**
 * Headless transcripts — `pipi -p` / rpc runs, scripted SDK embeds — are not
 * user history: their host stamped `interactive: false` in the session header.
 * Sessions written before that marker existed (or by a host that never declares
 * it) stay visible; only an explicit false hides one.
 */
function isUserSession(info: SessionInfo): boolean {
	return info.interactive !== false;
}

/** SessionInfo (SDK) -> the sidebar row DTO; allMessagesText stays main-side. */
function toSessionListItem(info: SessionInfo): SessionListItemDTO {
	return {
		path: info.path,
		id: info.id,
		cwd: info.cwd,
		kind: isCoworkPath(info.cwd) ? "cowork" : "project",
		name: info.name,
		created: info.created.toISOString(),
		modified: info.modified.toISOString(),
		messageCount: info.messageCount,
		firstMessage: info.firstMessage,
	};
}

/** Listing wiring from the app shell (session-list.ts owns the mechanics). */
/**
 * A tab as another Roam desktop sees it (main/remote/server.ts). Deliberately
 * smaller than the local meta: no profile, no agent dir, no session file — a
 * controller needs the title and whether it is working, nothing more.
 */
export interface HostTabInfo {
	tabId: string;
	title: string;
	cwd: string;
	kind: LocalTabKind;
	/** Streaming or compacting: the row's dot and the remote tab's spinner. */
	running: boolean;
}

/** Listing wiring from the app shell (session-list.ts owns the mechanics). */
export interface SessionListOptions {
	/** Cache file for the last finished listing; omit for memory-only (tests). */
	cacheFile?: string | null;
	/** Push rows to the window while a sweep runs, and when it lands. */
	publish?: (rows: SessionListItemDTO[], final: boolean) => void;
	/** Push progressive search matches for a query, then the final set. */
	publishSearch?: (query: string, rows: SessionListItemDTO[], final: boolean) => void;
}

export class SessionHost {
	private tabs = new Map<string, TabHandle>();
	/** Remote subscribers per tab (main/remote/service.ts): sanitized events, as
	 *  the window gets them, fanned out to other machines that may watch. */
	private remoteEventListeners = new Map<string, Set<(event: SanitizedEvent) => void>>();
	/** Told when a tab appears, vanishes or starts/stops working, so peer rows
	 *  and remote tab lists can be refreshed without polling the whole host. */
	private remoteTabsListeners = new Set<() => void>();
	/** Where device-level remote prompts (`POST /v1/prompt`) run: a headless
	 *  session in a cowork workspace, created on the first one and reused. It is
	 *  deliberately NOT a tab — the target does the work silently. */
	private silentRun: { cwd: string; runtime: AgentSessionRuntime } | null = null;
	/** A start in flight, so two prompts at once cannot mint two runtimes. */
	private silentRunStarting: Promise<AgentSessionRuntime> | null = null;
	/** `open_session` requests parked until the window answers (see
	 *  requestOpenSession); the key is the requestId we minted. */
	private openSessionWaiters = new Map<string, (ack: OpenSessionAckDTO) => void>();
	/** Sidebar rows: cache-first, one store sweep at a time (session-list.ts). */
	private readonly sessionListCache: SessionListCache;
	private readonly sessionListSource: SessionListSource;
	/** Text search: one sweep at a time, newest query preempts the running one. */
	private readonly sessionSearch: SessionSearchQueue;

	constructor(
		private getWebContents: (tabId: string) => WebContents | undefined,
		private dialogs: DialogBridge,
		private profiles: ProfileStore,
		/** App-level default for new tabs (Settings → Permissions). */
		private defaultPermissionMode: () => PermissionMode = () => "bypass",
		/** Where the sidebar listing is cached, and where its rows are pushed. */
		sessionList: SessionListOptions = {},
	) {
		this.sessionListCache = new SessionListCache(sessionList.cacheFile ?? null);
		this.sessionListSource = new SessionListSource({
			cache: this.sessionListCache,
			scan: (onProgress) => this.scanSessionList(onProgress),
			publish: sessionList.publish,
		});
		this.sessionSearch = new SessionSearchQueue({
			scan: (query, onMatches, signal) => this.scanSessionSearch(query, onMatches, signal),
			publish: sessionList.publishSearch,
		});
	}

	/** Live tab count — used to decide whether a packages-changed prompt is needed. */
	get tabCount(): number {
		return this.tabs.size;
	}

	/** A tab's kind: cowork iff its cwd lives under the cowork root. */
	kindOf(tabId: string): TabKind {
		return isCoworkPath(this.getTab(tabId).cwd) ? "cowork" : "project";
	}

	createTab(opts: { cwd?: string; profileName?: string | null; kind?: TabKind }): TabDescriptor {
		const profileName = opts.profileName ?? null;
		// A cowork tab has no folder to ask for: it gets a scratch workspace of
		// its own, and `createCoworkFolder()` is what makes the kind derivable
		// from the cwd later (there is no separate flag to keep in sync).
		const cwd = opts.kind === "cowork" ? createCoworkFolder() : (opts.cwd ?? process.cwd());
		const { agentDir, error } = this.profiles.resolveAgentDir(profileName);
		const tabId = randomUUID();
		const permission: PermissionModeState = { mode: this.defaultPermissionMode() };
		this.tabs.set(tabId, {
			tabId,
			cwd,
			profileName,
			agentDir,
			agentDirWarning: error,
			runtime: null,
			unsubscribe: null,
			taskUnsub: null,
			lastStreaming: false,
			lastMetaJson: "",
			lastMetaRefreshAt: 0,
			permission,
			compactionWaiters: [],
		});
		this.notifyRemoteTabs();
		return { tabId, cwd, profileName, permissionMode: permission.mode, kind: isCoworkPath(cwd) ? "cowork" : "project" };
	}

	private getTab(tabId: string): TabHandle {
		const tab = this.tabs.get(tabId);
		if (!tab) throw new Error(`Unknown tab '${tabId}'.`);
		return tab;
	}

	/** The tab's working directory (updated on resume and /cd) — the @-menu root. */
	cwdFor(tabId: string): string {
		return this.getTab(tabId).cwd;
	}

	/** One directory level of this tab's folder. The remote server answers its
	 *  controlling window with the same listing the local @-menu uses. */
	async listDir(tabId: string, subpath: string, prefix?: string): Promise<ListDirResultDTO> {
		return listDirIn(this.cwdFor(tabId), subpath, prefix);
	}

	/** Live runtime of a tab; throws when it has not been created yet. */
	private runtimeOf(tab: TabHandle): AgentSessionRuntime {
		const runtime = tab.runtime;
		if (!runtime) throw new Error("Session not initialized.");
		return runtime;
	}

	/** Live session of a tab; throws when the runtime is missing. A plus
	 *  runtime's session always carries the surface additions (see above). */
	private sessionOf(tab: TabHandle): PlusAgentSession {
		return this.runtimeOf(tab).session as PlusAgentSession;
	}

	/**
	 * Create the SDK runtime for a tab if needed. When resumePath is given the
	 * session is rebuilt around that transcript (messages + model/thinking are
	 * restored from disk by the SDK). `opts.mode` says what happens to that
	 * transcript: `fork` writes a copy into the tab's folder and leaves the
	 * source untouched, `relocate` moves it into the tab's folder first (the
	 * transcript keeps its id and entries, and its stored folder becomes the
	 * tab's), and the default opens it where it lies.
	 */
	async ensureSession(
		tabId: string,
		resumePath?: string,
		opts?: { skipProfileRestore?: boolean; mode?: "fork" | "relocate" },
	): Promise<EnsureResult> {
		const tab = this.getTab(tabId);
		if (tab.runtime) {
			return this.describe(tab);
		}

		const mode = opts?.mode ?? "open";
		const sourcePath =
			resumePath && mode === "relocate" ? relocateSessionFile(resumePath, tab.cwd) : resumePath;
		const sessionManager = sourcePath
			? mode === "fork"
				? SessionManager.forkFrom(sourcePath, tab.cwd)
				: SessionManager.open(sourcePath, undefined, tab.cwd)
			: undefined;
		if (sessionManager) tab.cwd = sessionManager.getCwd();

		// A stored transcript can name a folder this machine lacks (written on
		// another machine, or the folder moved since). The SDK refuses to build a
		// runtime around a missing cwd and throws MissingSessionCwdError; its CLI
		// answers that by offering continue/fork into a folder that exists, and the
		// renderer does the same (pickResumeFolder) before creating a tab. Reaching
		// this point with a missing folder is stale state, so name the folder
		// instead of surfacing the SDK's error.
		if (!existsSync(tab.cwd)) {
			throw new Error(`Session folder '${tab.cwd}' does not exist. Pick a folder to open this session in.`);
		}

		// Resume-time profile restoration: legacy transcripts don't record a
		// profile, only the model. If the tab's current profile doesn't own the
		// transcript's model, switch the tab to the profile that does before the
		// runtime is created (agentDir drives auth/extensions). Returns the new
		// profile name for the renderer's tab badge.
		const restoredProfileName =
			sessionManager && !opts?.skipProfileRestore ? this.restoreProfileFromTranscript(tab, sessionManager) : null;

		let runtime: AgentSessionRuntime;
		try {
			runtime = await createPlusAgentSessionRuntime({
				cwd: tab.cwd,
				agentDir: tab.agentDir,
				sessionManager,
				// The subagent tool spawns a `pi` subprocess; in this Electron host that
				// can relaunch the app binary, so it stays disabled.
				excludeTools: ["subagent"],
				// draw_diagram is overridden with the desktop's HTML diagram tool:
				// customTools are applied after extension tools in the session
				// registry, so this same-named tool replaces the SDK's
				// roam-diagram node-edge tool (extensionFactories could not shadow
				// it — across extensions the first registration wins, and the SDK
				// factories load first). See diagram-tool.ts. preview_image is a
				// desktop-only addition on the same wiring: inline image figures
				// (see image-tool.ts).
				customTools: [
					createHtmlDiagramTool(),
					createImagePreviewTool(),
					// The app itself as a tool: the agent opens new session tabs in this
					// window instead of driving the UI by computer-use (self-tool.ts).
					createOpenSessionTool((request) => this.requestOpenSession(tabId, request)),
				],
				// Permission gate: reads (and the /permissions command writes) the
				// tab's live mode holder; host-side switches push meta back.
				extensionFactories: [
					createPermissionsExtension({
						state: tab.permission,
						onModeChange: () => this.refreshMeta(tab),
					}),
					// MCP: pi's own config loader is the source of truth, pointed at the
					// tab's *live* agent dir + cwd, so /cd and profile switches (which
					// rebind the runtime) read the right mcp.json. Servers start lazily,
					// on the model's first call; Settings → MCP edits take effect when the
					// tab next opens (the config is read at runtime creation).
					...(createMcpExtension
						? [
								createMcpExtension({
									loadConfig: () => listMcpServers({ agentDir: tab.agentDir, cwd: tab.cwd }),
								}),
							]
						: []),
				],
				ui: this.dialogs.handlersFor(tabId),
				onError: (error) => {
					this.push(tabId, { type: "extension_error", message: error.error });
				},
				// Fires for the initial bind and after every session replacement
				// (cd/clone/fork/switch): re-subscribe to the new live session.
				onRebind: (session) => {
					// A session replacement can land while a prompt is parked waiting for
					// compaction: release the waiters so their retry re-reads the new
					// live session (which is never mid-compaction) instead of timing out.
					this.flushCompactionWaiters(tab);
					tab.unsubscribe?.();
					tab.unsubscribe = session.subscribe((event: AgentSessionEvent) => this.onSessionEvent(tab, event));
					tab.lastStreaming = session.isStreaming;
					this.refreshMeta(tab, session);
					// Pinned todo glance: list id is the session id (per-profile via
					// the agent dir). Fires immediately with the current list, so
					// every rebind (initial bind, /cd, clone, fork, profile switch)
					// pushes the fresh list right away.
					tab.taskUnsub?.();
					tab.taskUnsub = sdk.subscribeToTasks(session.sessionId, (tasks) => this.pushTasks(tab, tasks));
				},
			});
		} catch (err) {
			console.error(`[session] createPlusAgentSessionRuntime failed for tab ${tabId}: ${(err as Error).stack ?? err}`);
			throw err;
		}
		tab.runtime = runtime;

		// A legacy transcript restores the model persisted at save time, which
		// may not belong to the tab's profile; snap it back before the first
		// snapshot goes out.
		const profileModelNotice = await this.enforceProfileModel(tab);

		const result = this.describe(tab);
		const notices = [runtime.modelFallbackMessage, profileModelNotice].filter(Boolean);
		result.modelFallbackMessage = notices.length ? notices.join(". ") : undefined;
		if (restoredProfileName) result.profileName = restoredProfileName;
		return result;
	}

	/**
	 * Resume-time profile restoration. Transcripts record the model, not the
	 * profile that produced them, so match the transcript's model against the
	 * profiles' model lists: when the tab's current profile doesn't own it,
	 * switch the tab (profile name + agent dir) to the owning profile before
	 * the runtime is created. No-op when the current profile fits, the tab is
	 * unprofiled, or no profile claims the model. Returns the new profile
	 * name, or null.
	 */
	private restoreProfileFromTranscript(tab: TabHandle, sessionManager: SessionManagerInstance): string | null {
		let model: { provider: string; modelId: string } | null = null;
		try {
			model = sessionManager.buildSessionContext().model;
		} catch {
			// Unreadable/corrupt transcript — keep the current profile.
		}
		if (!model?.modelId) return null;
		const currentRef = model.provider ? `${model.provider}/${model.modelId}` : model.modelId;
		const scope = this.profiles.profileModels(tab.profileName);
		// Unprofiled tabs / profiles without a model list see the full snapshot
		// (no enforcement) — nothing to restore.
		if (!scope || scope.ids.length === 0) return null;
		const inScope = scope.provider
			? scope.ids.some((id) => `${scope.provider}/${id}` === currentRef)
			: scope.ids.some((id) => modelRefSuffix(currentRef) === id);
		if (inScope) return null;
		const owner = this.profiles.profileForModel(currentRef);
		if (!owner || owner === tab.profileName) return null;
		tab.profileName = owner;
		const { agentDir, error } = this.profiles.resolveAgentDir(owner);
		tab.agentDir = agentDir;
		tab.agentDirWarning = error;
		return owner;
	}

	/**
	 * A resumed/legacy transcript restores the model that was active when it
	 * was saved — which may no longer be one of the tab profile's models
	 * (removed, renamed, or predating the profile). Switch the session to the
	 * profile's default (session-only: the profile's stored default is
	 * untouched), or the first profile model that resolves. No-op without a
	 * profile, when the current model is already in scope, or when nothing in
	 * scope resolves. Returns a user-facing notice when a switch happened.
	 */
	private async enforceProfileModel(tab: TabHandle): Promise<string | undefined> {
		const scope = this.profiles.profileModels(tab.profileName);
		if (!scope?.default) return undefined;
		const session = this.sessionOf(tab);
		const current = modelRef(session.model);
		const snapshot = session.modelRuntime.getAvailableSnapshot();
		const inScope = (id: string) =>
			scope.provider ? `${scope.provider}/${id}` === current : modelRefSuffix(current) === id;
		if (scope.ids.some(inScope)) return undefined;
		for (const id of [scope.default, ...scope.ids]) {
			const model = scope.provider
				? session.modelRuntime.getModel(scope.provider, id)
				: snapshot.find((entry) => modelRefSuffix(modelRef(entry)) === id);
			if (!model) continue;
			try {
				await session.setModel(model);
			} catch {
				// Unselectable (e.g. missing auth) — try the next scope model.
				continue;
			}
			return `Model '${current}' is not in profile '${tab.profileName}'; switched to '${modelRef(model)}'`;
		}
		return undefined;
	}

	/** Full snapshot for IPC returns: meta + sanitized history. */
	private describe(tab: TabHandle, editorText?: string, cancelled?: boolean): EnsureResult {
		const session = this.sessionOf(tab);
		return {
			meta: this.buildMeta(tab, session),
			messages: sanitizeBranchSnapshot(session.sessionManager.getBranch()),
			editorText,
			cancelled,
		};
	}

	private buildMeta(tab: TabHandle, session: AgentSession): SessionMetaDTO {
		const usage = session.getContextUsage();
		return {
			cwd: tab.runtime?.cwd ?? tab.cwd,
			kind: isCoworkPath(tab.cwd) ? "cowork" : "project",
			sessionId: session.sessionId,
			sessionName: session.sessionName,
			sessionFile: session.sessionFile,
			model: modelRef(session.model),
			thinkingLevel: session.thinkingLevel,
			autoCompactionEnabled: session.autoCompactionEnabled,
			contextUsage: usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent } : null,
			availableThinkingLevels: session.getAvailableThinkingLevels() as string[],
			persisted: !!session.sessionFile,
			permissionMode: tab.permission.mode,
		};
	}

	/** Push meta only when it actually changed (entry_appended fires a lot). */
	private refreshMeta(tab: TabHandle, session?: AgentSession): void {
		const live = session ?? tab.runtime?.session;
		if (!live) return;
		const meta = this.buildMeta(tab, live);
		const json = JSON.stringify(meta);
		if (json === tab.lastMetaJson) return;
		tab.lastMetaJson = json;
		const webContents = this.getWebContents(tab.tabId);
		if (webContents && !webContents.isDestroyed()) {
			webContents.send(IPC.push.sessionMeta, { tabId: tab.tabId, meta });
		}
	}

	/** Push the pinned todo glance for a tab (roam-tasks store subscription). */
	private pushTasks(tab: TabHandle, tasks: SdkTask[]): void {
		const webContents = this.getWebContents(tab.tabId);
		if (!webContents || webContents.isDestroyed()) return;
		const dtos: TaskDTO[] = tasks.map((t) => ({
			id: t.id,
			subject: t.subject,
			status: t.status,
			activeForm: t.activeForm,
			owner: t.owner,
			blockedBy: t.blockedBy,
		}));
		webContents.send(IPC.push.sessionTasks, { tabId: tab.tabId, tasks: dtos });
	}

	private onSessionEvent(tab: TabHandle, event: AgentSessionEvent): void {
		const raw = event as unknown as Record<string, unknown>;
		const sanitized = sanitizeEvent(raw);
		if (sanitized) {
			this.push(tab.tabId, sanitized);
			const listeners = this.remoteEventListeners.get(tab.tabId);
			if (listeners) {
				for (const listener of [...listeners]) {
					try {
						listener(sanitized);
					} catch {
						// A dead subscriber must not break the tab's own event stream.
					}
				}
			}
		}

		// Meta-relevant events: usage/model/thinking/name/persisted flip. Run-
		// progress events (message_start/message_end) also refresh: the context
		// estimate changes as the transcript grows, and without these the chip
		// stayed at its initial value for the entire run (entry_appended only
		// fires at turn end).
		switch (event.type) {
			case "session_info_changed":
			case "thinking_level_changed":
			case "agent_settled":
			case "entry_appended":
			case "message_start":
			case "message_end":
				this.refreshMeta(tab);
				// Title and busy-ness ride the same events (a first prompt renames
				// the session, a run start/stop flips the dot).
				this.notifyRemoteTabs();
				break;
			case "compaction_end":
				// The SDK clears its compaction flag *before* emitting this event, so
				// releasing parked prompts here lets the retry pass the "compaction is
				// in progress" guard synchronously.
				this.flushCompactionWaiters(tab);
				this.refreshMeta(tab);
				break;
			case "message_update": {
				// Keep the context-usage chip live during long streaming responses.
				const now = Date.now();
				if (now - tab.lastMetaRefreshAt >= META_STREAM_THROTTLE_MS) {
					tab.lastMetaRefreshAt = now;
					this.refreshMeta(tab);
				}
				break;
			}
			default:
				break;
		}

		const streaming = tab.runtime?.session.isStreaming ?? false;
		if (streaming !== tab.lastStreaming) {
			tab.lastStreaming = streaming;
			this.notifyRemoteTabs();
			const webContents = this.getWebContents(tab.tabId);
			if (webContents && !webContents.isDestroyed()) {
				webContents.send(IPC.push.sessionStatus, { tabId: tab.tabId, isStreaming: streaming });
			}
		}
	}

	private push(tabId: string, event: unknown): void {
		const webContents = this.getWebContents(tabId);
		if (webContents && !webContents.isDestroyed()) {
			webContents.send(IPC.push.sessionEvent, { tabId, event });
		}
	}

	// ---- remote control (main/remote/) --------------------------------------

	/** Tabs as another Roam desktop sees them — title, folder, kind, busy. */
	openTabs(): HostTabInfo[] {
		const out: HostTabInfo[] = [];
		for (const tab of this.tabs.values()) {
			out.push({
				tabId: tab.tabId,
				title: this.titleOf(tab),
				cwd: tab.runtime?.cwd ?? tab.cwd,
				kind: isCoworkPath(tab.cwd) ? "cowork" : "project",
				running: this.runningOf(tab),
			});
		}
		return out;
	}

	/** One tab's title: the renamed session, else its first prompt, else the folder. */
	private titleOf(tab: TabHandle): string {
		const session = tab.runtime?.session;
		const named = session?.sessionName?.trim() ?? "";
		if (named !== "") return named;
		if (session) {
			for (const message of sanitizeBranchSnapshot(session.sessionManager.getBranch())) {
				if (message.role !== "user") continue;
				const text = typeof message.content === "string" ? message.content : "";
				const flat = text.replace(/\s+/g, " ").trim();
				if (flat !== "") return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
			}
		}
		const folder = tab.cwd.split(/[\\/]/).filter((p) => p !== "").pop() ?? tab.cwd;
		return folder;
	}

	private runningOf(tab: TabHandle): boolean {
		const session = tab.runtime?.session;
		return (session?.isStreaming ?? false) || (session?.isCompacting ?? false);
	}

	hasTab(tabId: string): boolean {
		return this.tabs.has(tabId);
	}

	/**
	 * A tab's transcript for a remote controller. `null` means "no such tab"; a
	 * tab that exists but has not built its session yet is simply empty.
	 */
	snapshotOf(tabId: string): ChatMessageDTO[] | null {
		const tab = this.tabs.get(tabId);
		if (!tab) return null;
		if (!tab.runtime) return [];
		return sanitizeBranchSnapshot(tab.runtime.session.sessionManager.getBranch());
	}

	/** Fan a tab's sanitized events out to remote subscribers. */
	onRemoteEvent(tabId: string, listener: (event: SanitizedEvent) => void): () => void {
		const set = this.remoteEventListeners.get(tabId) ?? new Set<(event: SanitizedEvent) => void>();
		set.add(listener);
		this.remoteEventListeners.set(tabId, set);
		return () => {
			const current = this.remoteEventListeners.get(tabId);
			if (!current) return;
			current.delete(listener);
			if (current.size === 0) this.remoteEventListeners.delete(tabId);
		};
	}

	onRemoteTabsChanged(listener: () => void): () => void {
		this.remoteTabsListeners.add(listener);
		return () => {
			this.remoteTabsListeners.delete(listener);
		};
	}

	/** Coalesced "the tab list or its busy dots may have moved" signal. */
	private notifyRemoteTabs(): void {
		for (const listener of [...this.remoteTabsListeners]) {
			try {
				listener();
			} catch {
				// A stale listener must not break the tab that triggered it.
			}
		}
	}

	/**
	 * Run a device-level remote prompt (`POST /v1/prompt`): the target does the
	 * work and nothing appears in its window. No tab is created — a controller
	 * asking for something must not open a session on someone else's screen. The
	 * run happens headless in a cowork workspace of its own (there is no default
	 * project, and the far side must not pick a folder), with the transcript
	 * stamped `interactive: false` so the sidebar history stays user history.
	 */
	async remoteControlPrompt(text: string): Promise<void> {
		const runtime = await this.ensureSilentRun();
		await this.promptSilently(runtime, text);
	}

	/** The silent runtime, created once per app run so device prompts share one
	 *  context the way a `roam -p` loop in one folder would. */
	private async ensureSilentRun(): Promise<AgentSessionRuntime> {
		if (this.silentRun) return this.silentRun.runtime;
		this.silentRunStarting ??= this.startSilentRun().finally(() => {
			this.silentRunStarting = null;
		});
		return this.silentRunStarting;
	}

	private async startSilentRun(): Promise<AgentSessionRuntime> {
		const cwd = createCoworkFolder();
		// A workspace minted for this run remembers no profile, so the app default
		// decides which agent dir (auth, packages, settings) it reads.
		const profileName = this.profiles.list().default ?? null;
		const { agentDir } = this.profiles.resolveAgentDir(profileName);
		const permission: PermissionModeState = { mode: this.defaultPermissionMode() };
		let runtime: AgentSessionRuntime;
		try {
			runtime = await createPlusAgentSessionRuntime({
				cwd,
				agentDir,
				// Headless: no `ui` handlers, so no dialog can be asked of a window
				// that has no tab to show it in — and `interactive: false` is the
				// header marker history surfaces filter on.
				interactive: false,
				excludeTools: ["subagent"],
				extensionFactories: [
					createPermissionsExtension({ state: permission }),
					...(createMcpExtension
						? [createMcpExtension({ loadConfig: () => listMcpServers({ agentDir, cwd }) })]
						: []),
				],
				onError: (error) => console.error(`[remote] silent run: ${error.error}`),
			});
		} catch (err) {
			console.error(`[remote] could not start the silent run: ${(err as Error).stack ?? err}`);
			throw err;
		} finally {
			// `interactive` is process-global in the SDK (the factory writes the
			// default every session header falls back to), so the silent run flips
			// it off for everyone. Every tab in this app is user history — put it
			// back the moment the silent runtime exists.
			sdk.setDefaultSessionInteractive(true);
		}
		this.silentRun = { cwd, runtime };
		return runtime;
	}

	/** One prompt into the silent session. The run outlives the request — nobody
	 *  here is watching it — so this resolves as soon as the SDK accepts the
	 *  prompt; only a rejection that beats acceptance (no model/auth, compaction
	 *  in flight) is the caller's error. Same fire-and-forget shape as the SDK's
	 *  own rpc host. */
	private async promptSilently(runtime: AgentSessionRuntime, text: string): Promise<void> {
		let accepted!: () => void;
		const started = new Promise<void>((resolve) => {
			accepted = resolve;
		});
		const attempt = runtime.session.prompt(text, {
			streamingBehavior: "followUp",
			preflightResult: () => accepted(),
		});
		await Promise.race([
			started,
			attempt.then(
				() => undefined,
				(error: unknown) => {
					throw error;
				},
			),
		]);
		attempt.catch((error: unknown) => {
			console.error(`[remote] silent run failed: ${error instanceof Error ? error.message : String(error)}`);
		});
	}

	/**
	 * The `open_session` tool's path out: push the intent to the window and
	 * resolve with its answer. The renderer owns tab creation (profile
	 * resolution, ensureSession, the first prompt), so main can only ask.
	 *
	 * Bounded: the tool call that is waiting must not outlive a window that
	 * will never answer (a dead/hung renderer would otherwise park the agent's
	 * turn on this promise forever).
	 */
	requestOpenSession(tabId: string, req: Omit<OpenSessionRequestDTO, "requestId">): Promise<OpenSessionAckDTO> {
		const webContents = this.getWebContents(tabId);
		if (!webContents || webContents.isDestroyed()) {
			return Promise.reject(new Error("the Roam window is not available."));
		}
		const requestId = randomUUID();
		return new Promise<OpenSessionAckDTO>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.openSessionWaiters.delete(requestId);
				reject(new Error("the Roam window did not answer the open-tab request."));
			}, SessionHost.openSessionAckMs);
			this.openSessionWaiters.set(requestId, (ack) => {
				clearTimeout(timer);
				resolve(ack);
			});
			webContents.send(IPC.push.openSession, { requestId, ...req } satisfies OpenSessionRequestDTO);
		});
	}

	/** The window's answer to requestOpenSession (IPC.invoke.openSessionAck). */
	resolveOpenSession(ack: OpenSessionAckDTO): void {
		const waiter = this.openSessionWaiters.get(ack.requestId);
		if (!waiter) return;
		this.openSessionWaiters.delete(ack.requestId);
		waiter(ack);
	}

	/** How long an `open_session` call waits for the window (tab + session
	 *  creation is fast; a prompt is acked before it lands, so no model run
	 *  rides on this). */
	private static readonly openSessionAckMs = 30_000;

	/**
	 * Send a user prompt. Resolves with what the session actually did with it: the
	 * renderer painted an optimistic echo of the *raw* text, but slash commands
	 * are expanded before queueing and a send racing auto-compaction is retried
	 * here, so only the main process knows when the message truly lands.
	 */
	async prompt(tabId: string, text: string, attachments?: string[], mode?: "steer" | "followUp"): Promise<PromptResultDTO> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		// ensureSession above guarantees the runtime exists; streamingBehavior
		// only matters while a turn is in flight (queued as steer/follow-up).
		return this.submitPrompt(tab, composePromptText(text, attachments), mode ?? "followUp");
	}

	/** Bound on waiting for session.prompt() to settle. Extension `input`
	 * handlers (image loading, webui RPC) run *before* the steer/follow-up
	 * enqueue and have no timeout of their own — when one hangs, the IPC
	 * promise would otherwise stay pending forever: no queue_update, nothing
	 * in the transcript, and the renderer's echo rots in "queued". */
	private static readonly promptStallMs = 20_000;
	/** Bound on auto-retrying transient prompt rejections. The SDK rejects
	 * prompts outright while compaction is in flight or a run with a
	 * different streamingBehavior owns the loop; both are short-lived, and
	 * losing user input to a timing race is worse than a brief delay. */
	private static readonly promptRetryMs = 30_000;

	/** Resolves when the tab's session is no longer compacting (immediately if
	 *  it isn't). The SDK refuses `prompt()` outright while compaction is in
	 *  flight — *before* any steer/follow-up enqueue — so a prompt sent during
	 *  compaction must wait for `compaction_end` and re-submit with its
	 *  original behavior rather than queueing through the rejection. A timeout
	 *  backstop keeps a wedged compaction from parking the send forever. */
	private waitForCompactionEnd(tab: TabHandle, timeoutMs: number): Promise<void> {
		const session = tab.runtime?.session as PlusAgentSession | undefined;
		if (!session?.isCompacting) return Promise.resolve();
		return new Promise((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				const i = tab.compactionWaiters.indexOf(finish);
				if (i >= 0) tab.compactionWaiters.splice(i, 1);
				resolve();
			};
			const timer = setTimeout(finish, Math.max(0, timeoutMs));
			tab.compactionWaiters.push(finish);
		});
	}

	private flushCompactionWaiters(tab: TabHandle): void {
		if (tab.compactionWaiters.length === 0) return;
		for (const waiter of tab.compactionWaiters.splice(0)) waiter();
	}

	private async submitPrompt(tab: TabHandle, composed: string, behavior: "steer" | "followUp"): Promise<PromptResultDTO> {
		// A cowork tab owns a scratch folder and nothing else, so /cd has no target
		// it is allowed to move to. The check lives here rather than in cd(): a
		// typed `/cd …` never goes through cd(), and the SDK's command handler
		// would happily move the session out of the workspace.
		if (isCoworkPath(tab.cwd) && /^\/cd(\s|$)/.test(composed.trimStart())) {
			throw new Error("A cowork tab stays in its own workspace, so /cd is disabled. Open a project tab to work in a folder.");
		}
		const deadline = Date.now() + SessionHost.promptRetryMs;
		for (;;) {
			// Re-read the live session every attempt: a session replacement during a
			// compaction wait (cd/clone/fork/resume) makes the old handle dead.
			const session = this.sessionOf(tab);
			let disposition: PromptResultDTO["disposition"] | undefined;
			const attempt = session.prompt(composed, {
				streamingBehavior: behavior,
				// The SDK reports the outcome synchronously before it starts waiting
				// on the run: "queued" (steer/follow-up), "started" (idle turn) or
				// "handled" (extension command / input handler consumed it). It stays
				// unset only when the session defers the send (agent_settled emit).
				preflightResult: (result) => {
					disposition = result === "queued" || result === "handled" ? result : "started";
				},
			});
			// The stall bound only applies to the enqueue path: while a run is
			// streaming, prompt() must settle almost immediately (queue +
			// queue_update). An idle prompt instead starts a run and settles
			// only when that run ends — no bound on that.
			const enqueueOnly = session.isStreaming;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				if (enqueueOnly) {
					await Promise.race([
						attempt,
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() =>
									reject(
										new Error(
											`send stalled: prompt() did not settle within ${SessionHost.promptStallMs / 1000}s (an extension input handler may be hung)`,
										),
										),
									SessionHost.promptStallMs,
								);
						}),
					]);
				} else {
					await attempt;
				}
				if (disposition !== "queued") return { disposition: disposition ?? "unknown" };
				// The queue holds the *expanded* text (a skill command becomes its
				// system-reminder block), and prompt() settles in the same tick as the
				// push, so the tail of the queue is the message just sent. Hand it back
				// so the echo can be matched against later queue_update/delivery events.
				const queue = behavior === "steer" ? session.getSteeringMessages() : session.getFollowUpMessages();
				return { disposition: "queued", queuedText: queue.length > 0 ? queue[queue.length - 1] : composed };
			} catch (error) {
				// A stalled call may still settle later; its queueing then
				// surfaces via queue_update. Keep the orphan rejection inert.
				attempt.catch(() => {});
				const message = error instanceof Error ? error.message : String(error);
				const inTime = Date.now() < deadline;
				if (/compaction is in progress/i.test(message)) {
					// Parked until compaction settles, then re-submitted with the same
					// behavior — "steer" during a run still steers, "followUp" still
					// queues — instead of dropping the user's input on a timing race.
					console.error(`[session-host] prompt hit in-flight compaction, waiting: ${message}`);
					if (!inTime) throw error;
					await this.waitForCompactionEnd(tab, deadline - Date.now());
					continue;
				}
				const transient = /different streamingBehavior/i.test(message) && session.isStreaming && inTime;
				console.error(`[session-host] prompt rejected: ${message} (${transient ? "retrying" : "giving up"})`);
				if (!transient) throw error;
				await new Promise((resolve) => setTimeout(resolve, 500));
			} finally {
				clearTimeout(timer);
			}
		}
	}

	async abort(tabId: string): Promise<void> {
		const tab = this.getTab(tabId);
		if (tab.runtime) await tab.runtime.session.abort();
	}

	/** Composer "!" bash mode (TUI parity): run the command through the SDK
	 *  runtime's host-owned Bash executor — bash on macOS/Linux, cmd.exe on
	 *  Windows; that choice lives in the SDK's shell resolver, not here.
	 *  `requestId` is echoed in the bash_execution_update chunk events the
	 *  session emits. executeBash records a bashExecution transcript message
	 *  itself (deferred while the agent streams), so the model sees the command
	 *  + output on the next prompt unless `excludeFromContext` ("!!") says
	 *  otherwise. */
	async runBash(tabId: string, requestId: string, command: string, excludeFromContext: boolean): Promise<BashResultDTO> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const result = await this.sessionOf(tab).executeBash(command, undefined, {
			id: requestId,
			excludeFromContext,
		});
		this.refreshMeta(tab);
		const dto: BashResultDTO = {
			command,
			output: result.output,
			exitCode: result.exitCode ?? null,
			cancelled: result.cancelled === true,
			truncated: result.truncated === true,
		};
		if (typeof result.fullOutputPath === "string") dto.fullOutputPath = result.fullOutputPath;
		return dto;
	}

	async abortBash(tabId: string): Promise<void> {
		const tab = this.getTab(tabId);
		if (tab.runtime) this.sessionOf(tab).abortBash();
	}

	async compact(tabId: string, customInstructions?: string): Promise<CompactResultDTO> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		if (session.isStreaming) await session.waitForIdle();
		const result = await session.compact(customInstructions || undefined);
		this.refreshMeta(tab);
		const dto: CompactResultDTO = { tokensBefore: result.tokensBefore };
		if (result.estimatedTokensAfter !== undefined) dto.estimatedTokensAfter = result.estimatedTokensAfter;
		return dto;
	}

	async abortCompaction(tabId: string): Promise<void> {
		const tab = this.getTab(tabId);
		const session = tab.runtime?.session;
		if (session) session.abortCompaction();
	}

	async setAutoCompaction(tabId: string, enabled: boolean): Promise<boolean> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		// Writes the GLOBAL settings.json compaction flag for this agent dir.
		session.setAutoCompactionEnabled(enabled);
		this.refreshMeta(tab);
		return session.autoCompactionEnabled;
	}

	/** In-place clone: new transcript file, same history (CLI /clone parity). */
	async clone(tabId: string): Promise<EnsureResult> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		if (session.isStreaming) await session.waitForIdle();
		if (!session.sessionFile) throw new Error("Wait for the first assistant response before cloning this session.");
		const leafId = session.sessionManager.getLeafId();
		if (!leafId) throw new Error("Session has no leaf entry to clone from.");
		await tab.runtime!.fork(leafId, { position: "at" });
		return this.describe(tab);
	}

	/** Relocate the session to another folder via the /cd extension command. */
	async cd(tabId: string, dirPath: string): Promise<EnsureResult> {
		const tab = this.getTab(tabId);
		// Checked before ensureSession so a cowork tab is refused without paying for
		// a session boot; submitPrompt's guard is the belt to this braces.
		if (isCoworkPath(tab.cwd)) {
			throw new Error("A cowork tab stays in its own workspace, so /cd is disabled. Open a project tab to work in a folder.");
		}
		await this.ensureSession(tabId);
		const before = tab.runtime!.cwd;
		// The /cd handler resolves relative args against the current cwd and
		// does its own waitForIdle; spaces inside the path are preserved.
		await this.submitPrompt(tab, `/cd ${dirPath}`, "followUp");
		tab.cwd = tab.runtime!.cwd;
		if (tab.cwd === before) throw new Error(`Could not change folder to '${dirPath}'.`);
		return this.describe(tab);
	}

	async listForkTargets(tabId: string): Promise<ForkTargetDTO[]> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		// Rows are the live branch, not every entry the file holds: a rewind moves
		// the leaf without deleting anything, so the raw list still names the
		// prompt it just dropped (see fork-targets.ts).
		const live = onLiveBranch(
			session.getUserMessagesForForking(),
			session.sessionManager.getBranch().map((entry) => entry.id),
		);
		return live.map((entry) => ({
			entryId: entry.entryId,
			text: entry.text.length > FORK_PREVIEW_LIMIT ? `${entry.text.slice(0, FORK_PREVIEW_LIMIT)}…` : entry.text,
		}));
	}

	async forkFromMessage(tabId: string, entryId: string): Promise<EnsureResult> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		if (session.isStreaming) await session.waitForIdle();
		const result = await tab.runtime!.fork(entryId, { position: "before" });
		if (result.cancelled) return this.describe(tab, undefined, true);
		return this.describe(tab, result.selectedText);
	}

	async rewind(tabId: string, entryId: string, summarize: boolean): Promise<EnsureResult> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		if (session.isStreaming) await session.waitForIdle();
		const result = await session.navigateTree(entryId, { summarize });
		if (result.cancelled) return this.describe(tab, undefined, true);
		return this.describe(tab, result.editorText);
	}

	async renameSession(tabId: string, name: string): Promise<void> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		this.sessionOf(tab).setSessionName(name);
		this.refreshMeta(tab);
	}

	/** Shared accessor for the probeable session-share helpers. */
	private share(): SessionShareApi {
		if (
			typeof sessionShare.writeSessionArchive !== "function" ||
			typeof sessionShare.importSessionArchive !== "function" ||
			typeof sessionShare.defaultSessionArchivePath !== "function" ||
			typeof sessionShare.parseSessionArchive !== "function" ||
			typeof sessionShare.writeSessionSummary !== "function"
		) {
			throw new Error("Session export/import is not available in this SDK build.");
		}
		return sessionShare as SessionShareApi;
	}

	/** Suggested target path for the export save dialog. */
	async defaultSessionExportPath(tabId: string): Promise<string> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		return this.share().defaultSessionArchivePath(this.sessionOf(tab).sessionManager);
	}

	/** Write the tab's session as a shareable `.roam` archive (TUI /export).
	 *  A `.md` path writes the readable summary alone, as the TUI does. */
	async exportSession(tabId: string, outputPath: string): Promise<string> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const share = this.share();
		const manager = this.sessionOf(tab).sessionManager;
		return /\.(md|markdown)$/i.test(outputPath)
			? share.writeSessionSummary(manager, outputPath)
			: share.writeSessionArchive(manager, outputPath);
	}

	/**
	 * Load a `.roam` archive into the session store (TUI /import). An archive
	 * whose session is still open in a tab is refused — restoring it would
	 * overwrite the transcript under the live runtime.
	 *
	 * The SDK replaces an earlier copy of the same id only in the partition it
	 * writes to, and a transcript exported on another machine names a folder that
	 * is not absolute here, so the partition the CLI picked and the one this app
	 * picks differ: the same archive imported twice would leave two rows. The
	 * sweep after the import drops the other copies, making the import a replace.
	 */
	async importSession(filePath: string): Promise<ImportedSessionDTO> {
		const share = this.share();
		const archive = share.parseSessionArchive(readFileSync(filePath));
		for (const tab of this.tabs.values()) {
			if (tab.runtime?.session?.sessionId === archive.header.id) {
				throw new Error(`Session ${archive.header.id} is open in another tab — close it before loading it again.`);
			}
		}
		const imported = share.importSessionArchive(filePath);
		const removed = removeSessionCopies(imported.path, imported.id, imported.path);
		// An import is a replace: drop the earlier copies' rows and re-list.
		this.sessionListCache.patch((items) => items.filter((item) => item.id !== imported.id));
		this.sessionListSource.rescanInBackground();
		return removed.length > 0 ? { ...imported, replaced: true } : imported;
	}

	async clearQueue(tabId: string): Promise<QueueDTO> {
		const tab = this.getTab(tabId);
		const session = tab.runtime?.session;
		if (!session) return { steering: [], followUp: [] };
		return session.clearQueue();
	}

	async listSkills(tabId: string): Promise<SkillDTO[]> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		// resourceLoader.getSkills() includes profile skillPaths and
		// extension-discovered dirs; bare loadSkills() would miss them.
		return session.resourceLoader
			.getSkills()
			.skills.map((skill) => ({
				name: skill.name,
				description: skill.description,
				disableModelInvocation: skill.disableModelInvocation,
			}));
	}

	async listCommands(tabId: string): Promise<CommandDTO[]> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		// Extension commands + prompt templates + skills: exactly what
		// session.prompt() can execute (TUI builtins are interactive-mode only).
		const commands = session.getSlashCommands().map((command) => ({
			name: command.name,
			description: command.description,
			source: command.source,
		}));
		// A cowork tab stays in its own workspace, so /cd is not offered at all.
		// Same rule as cd() and submitPrompt, stated where the user looks for it.
		return isCoworkPath(tab.cwd) ? commands.filter((command) => command.name !== "cd") : commands;
	}

	async listModels(tabId: string): Promise<ModelRefDTO[]> {
		const tab = this.getTab(tabId);
		await this.ensureSession(tabId);
		const session = this.sessionOf(tab);
		const current = modelRef(session.model);
		const snapshot = session.modelRuntime
			.getAvailableSnapshot()
			.map((model) => ({ ref: modelRef(model), current: modelRef(model) === current }));
		// The picker lists every model the runtime considers available, not only
		// the ids set on the tab's profile: /model is a per-session switch, so a
		// profile-created tab must still be able to try another credentialed
		// model without editing the profile first ("available models show up even
		// when they are not set in profile settings"). Configured ids stay on top
		// in their profile order, and profile ids the catalogue does not list are
		// shown as unavailable (the profile default may point at an off-catalog
		// endpoint), like the pi TUI does.
		const scope = this.profiles.profileModels(tab.profileName);
		const byRef = new Map(snapshot.map((entry) => [entry.ref, entry]));
		const listed: ModelRefDTO[] = [];
		const seen = new Set<string>();
		const add = (entry: ModelRefDTO): void => {
			if (seen.has(entry.ref)) return;
			seen.add(entry.ref);
			listed.push(entry);
		};
		if (scope) {
			for (const id of scope.ids) {
				// Without a profile provider a bare id can only be matched against
				// the snapshot; unresolvable ones have no ref to list.
				const ref =
					(scope.provider ? `${scope.provider}/${id}` : undefined) ??
					snapshot.find((entry) => modelRefSuffix(entry.ref) === id)?.ref;
				if (!ref) continue;
				add(byRef.get(ref) ?? { ref, current: ref === current, available: false });
			}
		}
		for (const entry of [...snapshot].sort((a, b) => a.ref.localeCompare(b.ref))) add(entry);
		// Keep the current selection visible even when the runtime no longer
		// offers it (e.g. the session fell back after the model was removed).
		if (current) add({ ref: current, current: true, available: true });
		return listed;
	}

	async setModel(tabId: string, modelRefInput: string): Promise<string> {
		const tab = this.getTab(tabId);
		if (!tab.runtime) return "";
		const session = tab.runtime.session;
		if (!modelRefInput) {
			await session.cycleModel("forward");
		} else {
			const slash = modelRefInput.indexOf("/");
			if (slash === -1) throw new Error(`Model must be "provider/modelId", got '${modelRefInput}'.`);
			const provider = modelRefInput.slice(0, slash);
			const modelId = modelRefInput.slice(slash + 1);
			const model = session.modelRuntime.getModel(provider, modelId);
			if (!model) throw new Error(`Unknown model '${modelRefInput}'.`);
			await session.setModel(model);
		}
		this.refreshMeta(tab);
		return modelRef(session.model);
	}

	async setThinkingLevel(tabId: string, level: string): Promise<string[]> {
		const tab = this.getTab(tabId);
		if (!tab.runtime) return [];
		const session = tab.runtime.session;
		await session.setThinkingLevel(level as never);
		this.refreshMeta(tab);
		return session.getAvailableThinkingLevels() as string[];
	}

	/**
	 * Switch the tab's tool-permission mode. The roam-permissions extension
	 * shares this holder, so no runtime is required; the meta refresh is a
	 * no-op until the session exists (the EnsureResult carries the mode).
	 */
	setPermissionMode(tabId: string, mode: PermissionMode): PermissionMode {
		const tab = this.getTab(tabId);
		if (tab.permission.mode !== mode) {
			tab.permission.mode = mode;
			this.refreshMeta(tab);
		}
		return tab.permission.mode;
	}

	/** Tear down a tab's runtime; safe against double-close / double-dispose. */
	private async destroyTab(tab: TabHandle): Promise<void> {
		this.flushCompactionWaiters(tab);
		tab.unsubscribe?.();
		tab.unsubscribe = null;
		tab.taskUnsub?.();
		tab.taskUnsub = null;
		const runtime = tab.runtime;
		tab.runtime = null;
		if (runtime) {
			try {
				await runtime.dispose();
			} catch (err) {
				console.warn(`[session-host] error disposing runtime for tab ${tab.tabId}`, err);
			}
		}
	}

	/**
	 * Close a tab, disposing its runtime. Resolves with the transcript the tab
	 * owned, read BEFORE disposal (the runtime flushes its transcript on the way
	 * out): the packages-changed restart resumes that file, and taking it from
	 * the live session instead of the renderer's mirrored meta means a tab that
	 * missed a meta push still comes back with its history and its title.
	 */
	async closeTab(tabId: string): Promise<TabCloseResult> {
		const tab = this.tabs.get(tabId);
		if (!tab) return {};
		this.tabs.delete(tabId);
		this.dialogs.cancelForTab(tabId);
		const sessionFile = tab.runtime?.session.sessionFile;
		await this.destroyTab(tab);
		// A controller loses that tab at its next request; the local list is what
		// the peer rows follow, so refresh them here rather than on a timer.
		this.notifyRemoteTabs();
		return sessionFile ? { sessionFile } : {};
	}

	/**
	 * Switch the tab to a different profile. The runtime is disposed and
	 * recreated under the new agent dir (like the other session-replacing
	 * capabilities: returns the full snapshot). The current transcript
	 * survives the switch — the sessions dir is shared across profiles, so
	 * the new runtime resumes the same session file and enforceProfileModel
	 * settles the model into the new profile's scope when needed. A session
	 * without a file yet (nothing persisted) starts fresh, same as before.
	 * Profile restoration is suppressed here: the user picked this profile
	 * explicitly, so it must not be second-guessed from the transcript model.
	 */
	async setProfile(tabId: string, profileName: string | null): Promise<EnsureResult> {
		const tab = this.getTab(tabId);
		// Capture before destroyTab disposes the runtime (the disposal flushes
		// the transcript, so the file is current by the time we resume it).
		const sessionFile = tab.runtime?.session.sessionFile ?? null;
		await this.destroyTab(tab);
		const { agentDir, error } = this.profiles.resolveAgentDir(profileName);
		this.tabs.set(tabId, {
			...tab,
			profileName,
			agentDir,
			agentDirWarning: error,
			runtime: null,
			unsubscribe: null,
			taskUnsub: null,
			lastStreaming: false,
			lastMetaJson: "",
			lastMetaRefreshAt: 0,
		});
		return this.ensureSession(tabId, sessionFile ?? undefined, { skipProfileRestore: true });
	}

	/**
	 * The sidebar's rows. Cache-first: a stored listing is returned immediately
	 * and a stale one is corrected by a background sweep whose rows are pushed
	 * to the window (session-list.ts) — a focus refresh never waits on a full
	 * store parse. Profile agent dirs symlink the shared sessions dir, so the
	 * default listing (source agent dir) sees sessions from every profile —
	 * including the ones machine-written headless runs left behind, which are
	 * not user history.
	 */
	async listSessions(): Promise<SessionListItemDTO[]> {
		return this.sessionListSource.list();
	}

	/** Full-store sweep behind `listSessions` (SessionManager.listAll). */
	private async scanSessionList(
		onProgress: (rows: SessionListItemDTO[]) => void,
	): Promise<SessionListItemDTO[]> {
		const infos = await SessionManager.listAll((_loaded, _total, partial) => {
			if (partial) onProgress(partial.filter(isUserSession).map(toSessionListItem));
		});
		return infos.filter(isUserSession).map(toSessionListItem);
	}

	/** SDK-backed search over titles and transcript text (SessionManager.search). */
	async searchSessions(query: string): Promise<SessionListItemDTO[]> {
		return this.sessionSearch.search(query);
	}

	/**
	 * Full-store sweep behind `searchSessions`. The SDK's search is `listAll` +
	 * filter, and its progress callback hands over every session parsed so far —
	 * each already carrying its flattened message text — so the same pass can
	 * report matches as it goes instead of one block of hits at the end.
	 */
	private async scanSessionSearch(
		query: string,
		onMatches: (rows: SessionListItemDTO[]) => void,
		signal: AbortSignal,
	): Promise<SessionListItemDTO[]> {
		const needle = query.trim().toLowerCase();
		const matches = (info: SessionInfo) =>
			isUserSession(info) &&
			((info.name?.toLowerCase().includes(needle) ?? false) ||
				info.firstMessage.toLowerCase().includes(needle) ||
				(info.allMessagesText ?? "").toLowerCase().includes(needle));
		const infos = await SessionManager.search(
			query,
			undefined,
			(_loaded, _total, partial) => {
				if (partial) onMatches(partial.filter(matches).map(toSessionListItem));
			},
			signal,
		);
		return infos.filter(isUserSession).map(toSessionListItem);
	}

	/**
	 * Delete a session transcript from the history (SDK SessionManager.
	 * deleteSession). Refuses paths that are live in a tab — closing the tab
	 * first keeps the "session file exists while the session object reads it"
	 * invariant intact.
	 */
	async deleteSession(path: string): Promise<boolean> {
		const resolved = resolvePath(path);
		for (const tab of this.tabs.values()) {
			const sessionFile = tab.runtime?.session.sessionFile;
			if (sessionFile && resolvePath(sessionFile) === resolved) {
				throw new Error("This session is open in a tab — close the tab first.");
			}
		}
		const deleted = SessionManager.deleteSession(resolved);
		if (deleted) {
			// Drop the row now *and* keep the next sweep from putting it back: a sweep
			// already reading the store finished holding this file, and its listing is
			// what left the session in the sidebar until a force refresh.
			this.sessionListSource.remove(resolved);
		}
		return deleted;
	}

	/**
	 * A SettingsManager over the **default profile's** agent dir: the SDK's
	 * layered storage routes the general `compaction.enabled` key to the base
	 * agent settings.json (~/.pi/agent, shared with pipi) even under a profile.
	 * Per-tab toggles in the composer menu act on the tab's own dir.
	 */
	private compactionSettings(): SettingsManager {
		const { default: defaultProfile } = this.profiles.list();
		const { agentDir } = this.profiles.resolveAgentDir(defaultProfile ?? null);
		// projectTrusted:false — a settings read must never prompt or load
		// project-scoped files; compaction.enabled is a global key anyway.
		return sdk.SettingsManager.create(process.cwd(), agentDir, { projectTrusted: false });
	}

	async getCompactionSettings(): Promise<CompactionSettingsDTO> {
		return {
			enabled: this.compactionSettings().getCompactionEnabled(),
			// Threshold/floor/cap are the roam block of the base agent
			// settings.json (~/.pi/agent) — the same store pipi's /settings
			// rows edit, read by every session regardless of profile.
			thresholdPercent: getAutoCompactThresholdPercent(),
			floorTokens: getContextFloorTokens(),
			windowCapTokens: getContextWindowCapTokens() ?? null,
		};
	}

	/** Apply a partial patch and return the full updated snapshot. */
	async setCompactionSettings(patch: CompactionPatch): Promise<CompactionSettingsDTO> {
		if (patch.enabled !== undefined) this.compactionSettings().setCompactionEnabled(patch.enabled);
		if (patch.thresholdPercent !== undefined) setAutoCompactThresholdPercent(patch.thresholdPercent);
		if (patch.floorTokens !== undefined) setContextFloorTokens(patch.floorTokens);
		if (patch.windowCapTokens !== undefined) setContextWindowCapTokens(patch.windowCapTokens ?? undefined);
		return this.getCompactionSettings();
	}

	/** Async runtime disposal — the caller (before-quit) is expected to race
	 *  this with a timeout so a wedged turn can't block the app from closing. */
	async disposeAll(): Promise<void> {
		for (const tab of [...this.tabs.values()]) {
			await this.destroyTab(tab);
		}
		this.tabs.clear();
		// A start that is still in flight would otherwise land after the sweep and
		// leave one runtime nobody disposes.
		if (this.silentRunStarting) await this.silentRunStarting.catch(() => undefined);
		const silent = this.silentRun;
		this.silentRun = null;
		if (silent) {
			try {
				await silent.runtime.dispose();
			} catch (err) {
				console.warn("[session-host] error disposing the silent remote run", err);
			}
		}
	}
}
