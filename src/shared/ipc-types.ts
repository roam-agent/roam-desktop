/**
 * IPC contract shared by main, preload, and renderer.
 *
 * All payloads crossing the IPC boundary are plain JSON-compatible DTOs:
 * Dates are ISO strings, SDK classes are reduced to descriptors, and token
 * secrets never leave the main process (profiles carry `hasToken` instead).
 */

import type { AppLanguage } from "./i18n/locales.ts";
import type { PanelApplyRequestDTO, PanelApplyResultDTO, PanelCardDTO } from "./panels.ts";

// ---------------------------------------------------------------------------
// Invoke channels (renderer -> main, request/response)
// ---------------------------------------------------------------------------

export interface TabDescriptor {
	tabId: string;
	cwd: string;
	profileName: string | null;
	permissionMode: PermissionMode;
	/** "cowork" tabs run in a scratch workspace (`~/.roam-desktop/cowork/…`)
	 *  instead of a project folder — there is no CWD to show or change. */
	kind: TabKind;
}

/**
 * A tab either works inside a project folder (`project`) or in a scratch
 * workspace Roam owns (`cowork`). The kind is derived from the cwd's location,
 * never stored: `isCoworkPath()` main-side is the single source of truth, so a
 * resumed, forked or imported cowork transcript comes back as cowork.
 *
 * `remote` is the third shape and it is **renderer-only**: the tab shows a
 * session that lives on another Roam desktop, so it never enters
 * `SessionHost.tabs` and every local `window.pi.*(tabId)` call must skip it.
 * Such a tab also has no cwd of its own — `SessionMetaDTO.remote` names the
 * machine that does (see `RemoteTabRefDTO`).
 */
export type TabKind = "project" | "cowork" | "remote";

/** The kinds a tab can be *created* with — everything but `remote`, which is
 *  minted by the renderer when it attaches to another machine's session. */
export type LocalTabKind = Exclude<TabKind, "remote">;

/** Tool-call permission mode, mirroring the SDK's roam-permissions modes. */
export type PermissionMode = "bypass" | "acceptEdits" | "auto" | "plan";

/** Content blocks with image payloads replaced by placeholders. */
export type ContentBlockDTO =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string; redacted?: boolean }
	| { type: "toolCall"; id: string; name: string; arguments: unknown }
	| { type: "image"; placeholder: true };

/**
 * Display payload for the draw_diagram tool. Two shapes ride this DTO:
 * the desktop's HTML diagram tool (`html` — rendered in a static sandboxed
 * iframe) and the legacy SDK roam-diagram node-edge cards (replayed
 * transcripts: layout-computed `svg`, box-drawing `ascii`, node/edge counts).
 * `htmlPath` is the standalone HTML file path when the tool wrote one.
 */
export interface DiagramCardDTO {
	title?: string;
	/** Free-form HTML body from the desktop's draw_diagram override. */
	html?: string;
	nodeCount?: number;
	edgeCount?: number;
	/** Legacy node-edge cards: plain-text rendering + recomputed SVG. */
	ascii?: string;
	svg?: string;
	htmlPath?: string;
}

/**
 * Image payload of a preview_image result (see main/image-tool.ts): the
 * image rides the transcript as base64 so the inline figure replays even
 * after the source file is gone. The tool caps the raw bytes, so the payload
 * is never truncated downstream (a cut base64 string would be a broken image).
 */
export interface ImageCardDTO {
	title?: string;
	mimeType: string;
	/** Base64 image bytes (no data: prefix). */
	data: string;
	/** Absolute source file path when the image came from disk (caption's Open button). */
	path?: string;
	/** Source URL when the image was fetched. */
	url?: string;
}

/**
 * Passage with comments beside it, lifted from the text_comment tool result's
 * `details` (pi packages/plus/src/extensions/text-comment/types.ts). Offsets
 * are code-point indices into `text`, so the renderer slices `[...text]` and
 * keeps anchors aligned with the passage it was given.
 */
export interface TextCommentCardDTO {
	title?: string;
	/** Origin of the passage (file, page, URL) shown in the head rule. */
	source?: string;
	format: "prose" | "code";
	text: string;
	/** Resolved spans, in reading order; `overlapsWith` marks a note whose span
	 *  is already covered by an earlier marker (its number is dropped). */
	places: {
		num: number;
		kind: TextCommentKind;
		summary: string;
		body?: string;
		anchor: string;
		from: number;
		to: number;
		overlapsWith?: number;
	}[];
	/** Anchors the SDK could not resolve, with the reason it reported. */
	unplaced: { anchor: string; kind: TextCommentKind; summary: string; reason: string }[];
}

/** Comment colouring: term (accent), note (link), risk (warning) — the same
 *  three kinds the TUI block paints. */
export type TextCommentKind = "term" | "note" | "risk";

/**
 * Background-task completion rendered as a tool card. Mirrors the SDK's
 * BackgroundTaskCompletionDetails (pi packages/plus background-tasks.ts),
 * shape-detected from the roam.task-finished custom message's `details`.
 */
export interface TaskCompletionCardDTO {
	toolName: string;
	taskId: number;
	command: string;
	status: "completed" | "failed";
	exitCode: number | null;
	output: string;
}

export interface ChatMessageDTO {
	role: "system" | "user" | "assistant" | "toolResult" | "custom" | "bashExecution";
	content: string | ContentBlockDTO[];
	/** assistant/toolResult/system */
	provider?: string;
	model?: string;
	errorMessage?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	/** Display diff lifted from the edit tool result's `details.diff`; only set
	 *  on toolResult messages whose tool produced one. */
	diff?: string;
	/** Diagram lifted from the draw_diagram tool result's `details` (HTML body
	 *  or legacy spec + ASCII + optional htmlPath); the renderer shows a visual
	 *  figure instead of the JSON/ASCII blob. */
	diagram?: DiagramCardDTO;
	/** Image lifted from the preview_image tool result's `details` (base64 in
	 *  the transcript); the renderer shows an inline figure instead of a tool row. */
	image?: ImageCardDTO;
	/** Passage with anchored comments lifted from the text_comment tool result's
	 *  `details`; the renderer draws the passage with each comment beside it. */
	textComment?: TextCommentCardDTO;
	customType?: string;
	display?: boolean;
	/** Tool-shaped background-task completion lifted from the roam.task-finished
	 *  custom message's `details` (see TaskCompletionCardDTO); the renderer draws
	 *  the notice as a tool card instead of a raw text dump. */
	task?: TaskCompletionCardDTO;
	/** bashExecution (composer "!" mode): the command, captured output, and the
	 *  executor's flags. `excludeFromContext` marks "!!" runs (transcript-only). */
	command?: string;
	output?: string;
	exitCode?: number | null;
	cancelled?: boolean;
	truncated?: boolean;
	fullOutputPath?: string;
	excludeFromContext?: boolean;
	timestamp?: number;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; costTotal: number };
}

/** Estimated context occupancy; tokens/percent are null right after compaction
 *  (unknown until the next LLM response). */
export interface ContextUsageDTO {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

/** Live session state pushed on every change; the renderer's single source of
 *  truth for tab labels, chips, and menu gating. */
export interface SessionMetaDTO {
	cwd: string;
	/** Same derivation as TabDescriptor.kind — the renderer hides every cwd
	 *  affordance on a cowork tab instead of showing a scratch path. */
	kind: TabKind;
	sessionId: string;
	sessionName?: string;
	sessionFile?: string;
	/** "provider/modelId"; "" when no model is set. */
	model: string;
	thinkingLevel: string;
	/** Note: the flag is a global setting (per agent dir), not per session. */
	autoCompactionEnabled: boolean;
	contextUsage: ContextUsageDTO | null;
	availableThinkingLevels: string[];
	/** True once the transcript exists on disk — gates clone/fork. */
	persisted: boolean;
	/** Tool-call permission mode of the tab (drives the composer dropdown). */
	permissionMode: PermissionMode;
	/** Set on a `kind: "remote"` tab: which machine and which session there.
	 *  Its presence is the rule every local-only call gates on. */
	remote?: RemoteTabRefDTO;
}

export interface EnsureResult {
	meta: SessionMetaDTO;
	messages: ChatMessageDTO[];
	/** Model notice shown as a chat line at session creation: the SDK's
	 *  fallback report and/or the profile out-of-scope auto-switch. */
	modelFallbackMessage?: string;
	/** Set by fork/rewind results: the chosen user message text for the composer. */
	editorText?: string;
	/** True when an extension vetoed a fork/rewind (no new snapshot). */
	cancelled?: boolean;
	/** Set by ensureSession when resume restored a different profile than the
	 *  tab's current one (transcript-model inference): syncs the tab badge. */
	profileName?: string | null;
}

/**
 * Returned by closeTab. `sessionFile` is the transcript the tab owned at the
 * moment it was disposed — read main-side before the runtime is destroyed, so
 * it is authoritative where the renderer's mirrored `meta.sessionFile` is only
 * as fresh as the last meta push. The packages-changed restart resumes this.
 */
export interface TabCloseResult {
	sessionFile?: string;
}

/**
 * The `open_session` tool (main/self-tool.ts) asking the window to open a tab.
 * Tab creation belongs to the renderer — it is the side that resolves a
 * folder's remembered profile, applies the default permission mode and sends a
 * first prompt — so main pushes the intent and waits for the ack below instead
 * of minting a tab the window would not know how to paint.
 */
export interface OpenSessionRequestDTO {
	requestId: string;
	/** Folder the new session works in (ignored for a cowork tab). */
	cwd?: string;
	/** "cowork" mints a scratch workspace instead of using `cwd`. */
	kind?: TabKind;
	/** First message, sent once the tab exists (the tab then runs it). */
	prompt?: string;
}

/** The window's answer to an OpenSessionRequestDTO: the tab, or why not. */
export interface OpenSessionAckDTO {
	requestId: string;
	ok: boolean;
	tabId?: string;
	cwd?: string;
	/** Model-facing reason the tab could not be opened (English, not localized). */
	error?: string;
}

export interface CompactResultDTO {
	tokensBefore: number;
	/** Estimated post-compaction tokens; absent when not computable. */
	estimatedTokensAfter?: number;
}

/** One skill from the session's resource loader (profile + project dirs). */
export interface SkillDTO {
	name: string;
	description: string;
	disableModelInvocation: boolean;
}

/** One slash command invokable via prompt() (extension command, prompt template, or skill). */
export interface CommandDTO {
	/** Invocation name without the leading "/" (skills appear as "skill:name"). */
	name: string;
	description?: string;
	/** "builtin" entries are desktop-only intercepts (like the pi TUI builtins)
	 *  that never reach session.prompt(). */
	source: "extension" | "prompt" | "skill" | "builtin";
}

/** One model in the picker; current marks the selection. */
export interface ModelRefDTO {
	/** "provider/modelId" */
	ref: string;
	current: boolean;
	/** False when the runtime has no such model (profile id unknown to the
	 *  provider's catalogue) — shown but not selectable, like the pi TUI. */
	available?: boolean;
}

/** One user message offered by the fork/rewind pickers. */
export interface ForkTargetDTO {
	entryId: string;
	/** Truncated preview of the message text. */
	text: string;
}

/** Snapshot of the steering/follow-up queues (from clearQueue / queue_update). */
export interface QueueDTO {
	steering: string[];
	followUp: string[];
}

/** Outcome of a composer "!" bash run (session-host.runBash). Live output is
 *  streamed via bash_execution_update events; this is the final record. */
export interface BashResultDTO {
	command: string;
	/** Captured stdout+stderr (truncated by the executor for huge outputs). */
	output: string;
	exitCode: number | null;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
}

/**
 * What the main process actually did with a `prompt()` send, so the renderer can
 * reconcile the optimistic echo it painted. `session.prompt()` expands slash
 * commands (skills, prompt templates, extension commands) before queueing, and a
 * send that arrives while auto-compaction is running is retried until the run
 * accepts it — in both cases the queue holds text the echo never saw.
 */
export interface PromptResultDTO {
	/** "queued" — pushed onto the steering/follow-up queue and waiting for a turn
	 *  boundary; "started" — it began a run directly (the tab was idle); "handled"
	 *  — an extension command or input handler consumed it without a model turn;
	 *  "unknown" — the session deferred the send (it landed while agent_settled was
	 *  being emitted), so nothing is known beyond "not lost". */
	disposition: "queued" | "started" | "handled" | "unknown";
	/** The expanded text sitting in the queue (only when disposition is "queued"). */
	queuedText?: string;
}

/** One agent task from the roam-tasks store, as pushed for the pinned todo
 *  glance (read-only; description/blocks stay main-side). */
export interface TaskDTO {
	id: string;
	subject: string;
	status: "pending" | "in_progress" | "completed";
	activeForm?: string;
	owner?: string;
	blockedBy: string[];
}

export interface SessionListItemDTO {
	path: string;
	id: string;
	cwd: string;
	/** Which kind of tab this session is. Derived from `cwd` main-side
	 *  (`isCoworkPath`), never stored: a cowork workspace minted under
	 *  `~/.roam-desktop/cowork` *is* the kind. The row needs it to draw the
	 *  cowork mark and to leave the folder out of its meta line — a cowork
	 *  workspace path is noise, not a place the user chose. */
	kind: TabKind;
	name?: string;
	created: string;
	modified: string;
	messageCount: number;
	firstMessage: string;
}

/** Outcome of the ⋯ menu's "Export session…" (main shows the save dialog). */
export interface SessionExportResultDTO {
	cancelled: boolean;
	/** Absolute path written when the export succeeded. */
	path?: string;
	error?: string;
}

/** Outcome of the history banner's Load button (main shows the open dialog).
 *  The renderer opens the restored transcript as a new tab. */
export interface SessionImportResultDTO extends Partial<ImportedSessionDTO> {
	cancelled: boolean;
	error?: string;
}

/** Where a loaded session archive landed (SessionHost.importSession). */
export interface ImportedSessionDTO {
	/** Session id restored from the archive. */
	id: string;
	/** Working directory recorded in the archive. */
	cwd: string;
	/** Absolute path of the transcript the import wrote. */
	path: string;
	/** True when a stored session with the same id was replaced. */
	replaced: boolean;
}

/** roam profile shape (pi-hub `Profile`), with the token masked on read. */
export interface ProfileDTO {
	provider?: string;
	model?: string;
	models?: string[];
	thinking?: string;
	/** True when a token is stored (read path; the secret itself never crosses IPC). */
	hasToken?: boolean;
	/** Sent only when the user typed a new token in the form; "" clears it. */
	token?: string;
	url?: string;
	settings?: Record<string, unknown>;
}

export interface ProfilesDataDTO {
	profiles: Record<string, ProfileDTO>;
	/** Name of the default profile new tabs start under; undefined when unset. */
	default?: string;
}

/** One entry of the profile form's model drop list, straight from the SDK's
 *  listAvailableModels (the `roam --as <name> --list-models` data). */
export interface ProfileModelOptionDTO {
	provider: string;
	id: string;
	name?: string;
	label?: string;
	contextWindow: number;
	maxTokens: number;
	reasoning?: boolean;
	input: ("text" | "image")[];
}

// ---------------------------------------------------------------------------
// Provider login (AuthInteraction) bridge — see main/auth-bridge.ts
// ---------------------------------------------------------------------------

/** One interactive login prompt bridged to the Settings window. */
export interface AuthPromptDTO {
	requestId: string;
	/** Profile whose login is running; the renderer routes answers/cancels by it. */
	name: string;
	type: "text" | "secret" | "select" | "manual_code";
	message: string;
	placeholder?: string;
	/** Present only for type "select"; resolve value is the chosen option id. */
	options?: { id: string; label: string; description?: string }[];
}

/** One-way status line for a running login flow (URLs are opened by main). */
export interface AuthNotifyDTO {
	name: string;
	type: "info" | "auth_url" | "device_code" | "progress";
	message: string;
	/** The URL main already opened externally; shown as a clickable fallback. */
	url?: string;
}

/** Non-secret metadata read from <profileDir>/auth.json (never exposes values). */
export interface ProfileAuthStatusDTO {
	providers: { id: string; type: "api_key" | "oauth" }[];
}

/** One configured pi package (SDK ConfiguredPackage, plain JSON). */
export interface PackageDTO {
	source: string;
	scope: "user" | "project";
	/** True when the settings entry is an object form (resources filtered). */
	filtered: boolean;
	installedPath?: string;
}

/** Live progress from install/remove/update operations (SDK ProgressEvent). */
export interface PackageProgressDTO {
	/** `result` reports an outcome outside the start/complete pairing, e.g. one changed package after an update. */
	type: "start" | "progress" | "complete" | "error" | "result";
	action: "install" | "remove" | "update" | "clone" | "pull";
	source: string;
	message?: string;
}

/**
 * One line of the Packages window's activity log. SDK progress events and
 * host-level notices (op failures, cancellation, close refusals) share the
 * list, so it reads as a single record of what the app did. Lines are kept
 * main-side for the life of the app: an install keeps running while the window
 * is closed, and reopening replays what happened.
 */
export interface PackageLogEntryDTO {
	/** Monotonic line id — a window drops the lines it has already painted. */
	id: number;
	/** Epoch ms at record time (rendered as a local HH:MM:SS stamp). */
	time: number;
	/** `notice` is a host-level line, not an SDK progress event. */
	type: "start" | "progress" | "complete" | "error" | "result" | "notice";
	/** SDK action the line belongs to (absent on op-level notices). */
	action?: "install" | "remove" | "update" | "clone" | "pull";
	/** Package source the line concerns (absent on op-level notices). */
	source?: string;
	/** Always present — main fills a readable default for bare events. */
	message: string;
}

/** Availability of the CLI tools package operations shell out to. */
export interface PackageToolsDTO {
	/** Absolute path to the npm binary, or null when unavailable. */
	npm: string | null;
	/** Absolute path to the git binary, or null when unavailable. */
	git: string | null;
}

// ---------------------------------------------------------------------------
// Push channels (main -> renderer)
// ---------------------------------------------------------------------------

/** Streaming deltas extracted from AssistantMessageEvent (partial dropped). */
export type UpdateDTO =
	| { type: "text_start"; contentIndex: number }
	| { type: "text_delta"; contentIndex: number; delta: string }
	| { type: "text_end"; contentIndex: number; content: string }
	| { type: "thinking_start"; contentIndex: number }
	| { type: "thinking_delta"; contentIndex: number; delta: string }
	| { type: "thinking_end"; contentIndex: number; content: string }
	| { type: "toolcall_start"; contentIndex: number; toolCall: ToolCallPreviewDTO }
	| { type: "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCallPreviewDTO }
	| { type: "done"; reason: string; message: ChatMessageDTO }
	| { type: "error"; reason: string; message: ChatMessageDTO };

export interface ToolCallPreviewDTO {
	id: string;
	name: string;
	/** Truncated JSON of the arguments object. */
	argumentsPreview: string;
}

export type SanitizedEvent =
	| { type: "turn_start" }
	| { type: "turn_end" }
	| { type: "message_start" }
	| { type: "message_update"; update: UpdateDTO }
	| { type: "message_end"; message: ChatMessageDTO }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; argsPreview: string }
	| { type: "tool_execution_update"; toolCallId: string; partialResultPreview: string }
	| { type: "tool_execution_end"; toolCallId: string; resultPreview: string; isError: boolean; diagram?: DiagramCardDTO; image?: ImageCardDTO; textComment?: TextCommentCardDTO; diff?: string }
	| { type: "agent_start" }
	| { type: "agent_end"; willRetry: boolean }
	| { type: "agent_settled" }
	| { type: "compaction_start"; reason: string }
	| {
			type: "compaction_end";
			reason: string;
			aborted: boolean;
			errorMessage?: string;
			/** Token counts from the compaction result, when available. */
			tokensBefore?: number;
			estimatedTokensAfter?: number;
	  }
	| { type: "queue_update"; steering: string[]; followUp: string[] }
	/** Composer "!" bash mode: streamed stdout/stderr chunk of a running
	 *  command, keyed by the renderer-minted requestId. */
	| { type: "bash_execution_update"; id: string; delta: string }
	| { type: "session_info_changed"; name?: string }
	| { type: "thinking_level_changed"; level: string }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "entry_appended" }
	| { type: "extension_error"; message: string };

export interface SessionStatusDTO {
	tabId: string;
	isStreaming: boolean;
}

export type DialogKind = "select" | "confirm" | "input" | "editor" | "planReview";

/** One row of a described question card (ask_user). */
export interface AskOptionDTO {
	/** The answer this row gives; a trailing "(Recommended)" is drawn as a chip. */
	label: string;
	/** One line under the label: what picking it means. */
	description?: string;
}

/**
 * A question with reading in it: keep the rows' descriptions and the call's
 * progress instead of flattening the question to a list of labels.
 */
export interface AskQuestionDTO {
	/** The tool's short header chip, e.g. "Import mode". */
	header: string;
	options: AskOptionDTO[];
	/** 1-based position, and how many questions the call asks. */
	index?: number;
	total?: number;
	multiSelect?: boolean;
}

export interface DialogRequestDTO {
	tabId: string;
	requestId: string;
	kind: DialogKind;
	title: string;
	/** select options */
	options?: string[];
	/** select questions that carry reading (ask_user): drawn as the question card */
	question?: AskQuestionDTO;
	/** confirm message */
	message?: string;
	/** input placeholder / editor prefill */
	placeholder?: string;
	prefill?: string;
	/** planReview: plan markdown body */
	plan?: string;
}

export interface MenuActionDTO {
	action: "new-tab" | "close-active-tab" | "prev-tab" | "next-tab" | "toggle-sidebar" | "toggle-filetree" | "toggle-theme" | "edit-externally" | "reload-history" | "focus-composer" | "search-messages" | "search-history" | "toggle-blocks" | "command-palette";
}

/** One entry of a directory listing (for the composer's @-menu). */
export interface DirEntryDTO {
	name: string;
	/** cwd-relative, forward-slash separated (e.g. "src/main/index.ts", "../sibling/x", "~/notes.txt"). */
	relPath: string;
	/** Absolute path, resolved in main (traversal, "~", symlinks) for attachments. */
	absPath: string;
	isDir: boolean;
}

export interface ListDirResultDTO {
	entries: DirEntryDTO[];
	/** True when the listing was capped (dirs first, then files, alphabetical). */
	truncated: boolean;
}

/**
 * Why the OS recognizer cannot be offered here. Every reason is a sentence the
 * renderer can show; only `denied` has an action (open the privacy pane).
 */
export type DictationUnavailableReason =
	| "unsupported-platform"
	| "no-engine"
	| "usage-description"
	| "denied"
	| "no-recognizer"
	| "no-ondevice-model";

export interface DictationStatusDTO {
	available: boolean;
	reason?: DictationUnavailableReason;
	message?: string;
	/** The language a take would be probed in first, e.g. "en-US". */
	locale?: string;
	/** Every language a take is probed in, most likely first (see `localeCandidates`). */
	locales?: string[];
	/** True when recognition happens on this machine (no audio leaves it). */
	onDevice?: boolean;
	/** The app-wide microphone: set while any box is dictating. */
	busy?: { owner: string } | null;
}

/**
 * One dictation session, pushed to every window. `owner` is the renderer's
 * token for the box that started it (`<surface>:<seq>`); a box ignores events
 * it did not start, so a stop in one composer cannot paint over another.
 *
 * `phase` only ever moves forward: `listening` (the mic is open, `text` is
 * interim and dimmed) → `transcribing` (the mic is closed, the recognizer is
 * settling the last words) → `idle` (nothing is running; `text` is the
 * transcript to commit, empty when it was discarded or failed).
 */
export interface DictationEventDTO {
	owner: string;
	phase: "listening" | "transcribing" | "idle";
	text: string;
	/** 0..1 input level while listening, for the wave bars. */
	level?: number;
	error?: { code: string; message: string } | null;
}

/** App-wide theme preference, mirrored by the main-process settings store. */
export type ThemeMode = "system" | "light" | "dark";

/**
 * The stored UI-language preference: follow the OS, or one pinned locale. The
 * locale list and its resolution live in `shared/i18n/locales.ts`; the *effective*
 * locale (what "system" resolves to) is what travels over IPC.
 */
export type { AppLanguage };

/**
 * Location of an install tool (npm/git) the package store shells out to:
 * auto-detect on PATH, or a manually configured binary path.
 */
export interface PackageToolSettingDTO {
	mode: "auto" | "manual";
	/** Manual mode only: path to the tool binary ("" = unset). */
	path: string;
}

/** Per-tool location settings, keyed by tool name. */
export interface PackageToolsSettingsDTO {
	npm: PackageToolSettingDTO;
	git: PackageToolSettingDTO;
}

/**
 * Desktop chrome preferences, stored in the roam block of the base agent
 * settings.json (~/.pi/agent/settings.json) via @roam-agent/roam-sdk; `editor` is the
 * upstream `externalEditor` key of that same file (shared with pipi's Ctrl+G).
 */
// ---------------------------------------------------------------------------
// MCP (Settings → MCP pane). Mirrors the SDK's MCP API — the programmatic twin
// of `pi mcp list/add/remove/login/logout`. Paths are absolute; config values
// are the RAW file text, never resolved, so `${VAR}` / `!cmd` secrets stay put.
// ---------------------------------------------------------------------------

/** Which two files a request merges, and which one a write targets. */
export interface McpTargetDTO {
	/** Profile whose materialized agent dir holds the global `mcp.json`. Absent /
	 * empty = the base agent dir (`~/.pi/agent`), shared with `pipi`. */
	profile?: string;
	/** Project root whose `.pi/mcp.json` participates. Omitted = no project file. */
	cwd?: string;
	/** false (default) = writes go to the profile/base agent dir; true = the project file. */
	local?: boolean;
	/** Whether the project may contribute its config at all (default true). */
	projectTrusted?: boolean;
}

/** One server as the merged config sees it. `config` is the EFFECTIVE entry — a
 * project override of enabled/exposure is already folded in. */
export interface McpServerDTO {
	name: string;
	/** Which file defines the entry ("extension" = registered by an extension). */
	scope: "global" | "project" | "extension";
	enabled: boolean;
	/** Server-level exposure; pi defaults to "codemode". */
	exposure: string;
	/** "stdio" (command line) or the URL — what `pi mcp list` prints. */
	transport: string;
	kind: "stdio" | "http" | "override";
	/** True when the entry is a URL server that signs in with OAuth. */
	oauth: boolean;
	/** True when a project file overrides this global server's enabled/exposure. */
	overridden: boolean;
	/** File that defines the entry (extension path for scope "extension"). */
	source: string;
	/** Raw mcp.json entry for the JSON editor (absent for extension servers). */
	config?: Record<string, unknown>;
	/** Live tool names from the last `check`, when one has run. */
	tools?: string[];
}

/** Snapshot of the config pi would start a session with. A broken file reports
 * in `errors` instead of throwing. */
export interface McpSnapshotDTO {
	servers: McpServerDTO[];
	errors: string[];
	paths: { global: string; project: string };
	/** Set when a project cwd is given but its config is ignored (not trusted). */
	note?: string;
}

/** Live state of one server after `checkMcpServers` (which spawns stdio kids). */
export interface McpStatusDTO {
	name: string;
	state: "disabled" | "connecting" | "connected" | "disconnected" | "needs-auth" | "failed" | "closed";
	transport: string;
	tools: string[];
	resources?: boolean;
	error?: string;
}

export interface McpCheckResultDTO {
	statuses: McpStatusDTO[];
	errors: string[];
	note?: string;
}

/** One stored OAuth record (`<agentDir>/mcp-auth.json`) — never token material. */
export interface McpCredentialDTO {
	key: string;
	hasClientInformation: boolean;
	hasTokens: boolean;
	tokensExpireAt?: number;
}

/** Where `mcpPatch` writes an enabled/exposure change. */
export type McpPatchScopeDTO = "auto" | "global" | "project";

export interface AppSettingsDTO {
	theme: ThemeMode;
	/** UI language: "system" (follow the OS) or a pinned locale id. */
	language: AppLanguage;
	/** External editor command line for the composer (e.g. "code --wait"). */
	editor: string;
	/** History panel width in px (drag-resizable; see renderer Sidebar). */
	sidebarWidth: number;
	/** File tree panel width in px (drag-resizable; see renderer FileTree). */
	filetreeWidth: number;
	/** History panel remembered folded (⟨ chip) across launches. */
	sidebarCollapsed: boolean;
	/** File tree panel remembered folded (« chip) across launches. */
	filetreeCollapsed: boolean;
	/** Ids of sessions pinned to the top of the history list, oldest pin first. */
	pinnedSessions: string[];
	/** Permission mode new tabs start with (Settings → Permissions). */
	defaultPermissionMode: PermissionMode;
	/** npm/git install-tool locations (Packages window → Package tools). */
	packageTools: PackageToolsSettingsDTO;
	/** Language dictation listens in: a locale id, or `auto` to follow the OS. */
	dictationLocale: string;
}

/**
 * Compaction settings, all in ~/.pi/agent/settings.json (shared with pipi):
 * `enabled` is the upstream `compaction.enabled` key (reached through the
 * default profile's layered SettingsManager, which routes it to the base
 * file), threshold/floor/cap live in the roam block. `windowCapTokens`
 * null = no cap.
 */
export interface CompactionSettingsDTO {
	enabled: boolean;
	thresholdPercent: number;
	floorTokens: number;
	windowCapTokens: number | null;
}

/** One entry of the Settings → Editors picker (absolute command, no system default). */
export interface EditorOptionDTO {
	label: string;
	command: string;
}

/** Partial update for setCompaction; null clears the window cap. */
export interface CompactionPatch {
	enabled?: boolean;
	thresholdPercent?: number;
	floorTokens?: number;
	windowCapTokens?: number | null;
}

// ---------------------------------------------------------------------------
// Remote control (main/remote/*) — LAN discovery, pairing, remote tabs
// ---------------------------------------------------------------------------

/**
 * One machine's own side of the feature (Settings › Remote, "This device").
 * The listener starts with the app, so `enabled` is the master switch and
 * `listening` reports whether the bind actually happened.
 */
export interface RemoteSelfDTO {
	deviceId: string;
	/** Effective name: the stored one, else the computer's name. */
	name: string;
	/** Computer name, shown next to the field as the fallback. */
	host: string;
	/** "macOS 15.2" / "Windows 11" — what the approval card on the peer shows. */
	os: string;
	port: number;
	discoverPort: number;
	/** The master switch: off means no listener and no beacon. */
	enabled: boolean;
	listening: boolean;
	/** Why the bind failed, when it did (a port taken by another app). */
	error?: string;
	/** "roam://192.168.1.24:47826" as announced, or "" with no LAN address. */
	address: string;
}

/** A device that beacons on this network, paired here, or blocked here. */
export interface RemotePeerDTO {
	deviceId: string;
	name: string;
	host: string;
	os: string;
	/** Epoch ms of the last beacon or request; 0 when it has not been seen
	 *  since launch (a remembered token outlives the peer row). */
	seenAt: number;
	/** Address the beacon came from ("192.168.1.31"). */
	address: string;
	port: number;
	/** `paired`/`blocked` are decided here and outlive discovery. */
	state: "paired" | "discovered" | "blocked";
	/** The token row this peer holds, so Revoke and Forget name one token. */
	tokenId?: string;
	grantedAt?: number;
	/** `once` dies at first use; `remember` lives until revoked here. */
	scope?: "once" | "remember";
	/** True when this machine holds its own token for that peer — the peer is
	 *  also a device in the sidebar's Remote group. */
	controlling?: boolean;
}

/** One request waiting on a click here (drawn as the modal approval card). */
export interface RemotePairingAskDTO {
	pairingId: string;
	deviceId: string;
	name: string;
	host: string;
	os: string;
	app?: string;
	version?: string;
	/** True when this device held a token before: the card says so. */
	returning: boolean;
	/** Epoch ms the request dies (3 minutes after it arrived). */
	expiresAt: number;
	/** Arrival order; the card shows the oldest. */
	receivedAt: number;
}

/** One line of the pane's activity log (newest last, capped main-side). */
export interface RemoteAuditDTO {
	at: number;
	kind:
		| "pair_request"
		| "pair_approved"
		| "pair_denied"
		| "pair_blocked"
		| "pair_timeout"
		| "token_revoked"
		| "pair_sent"
		| "prompt_tab"
		| "prompt_device"
		| "tab_action";
	deviceId: string;
	deviceName: string;
	/** Free-form tail (a tab title, the refusal reason) — English, not localized. */
	detail?: string;
	/** False for a request made by this machine (an outgoing pair). */
	inbound: boolean;
}

/** One open tab on a device this machine controls (a sidebar peer row). */
export interface RemoteTabDTO {
	/** The tab id on the *target* machine. */
	remoteTabId: string;
	/** Title the target shows (renamed session name, else the first prompt). */
	title: string;
	cwd: string;
	kind: LocalTabKind;
	/** Streaming or compacting there — the row's dot and the tab's spinner. */
	running: boolean;
	updatedAt?: number;
	/** Open here in a tab already (the row is not offered again). */
	open?: boolean;
}

/** A device this machine holds a token for — one Remote group in the sidebar. */
export interface RemoteKnownDeviceDTO {
	deviceId: string;
	name: string;
	host: string;
	port: number;
	/** Last address that answered ("192.168.1.31"). */
	address: string;
	/** False once a poll or the event stream fails; the group greys out. */
	online: boolean;
	tabs: RemoteTabDTO[];
	/** Why the last contact failed ("token revoked" on a 401). */
	error?: string;
}

/** Everything the Remote pane and the sidebar paint, pushed on every change. */
export interface RemoteStateDTO {
	self: RemoteSelfDTO;
	/** Newest activity first. */
	peers: RemotePeerDTO[];
	/** Devices this machine controls, in grant order. */
	devices: RemoteKnownDeviceDTO[];
	/** Oldest first; the pane reverses it. */
	audit: RemoteAuditDTO[];
	/** Requests waiting for a click here, oldest first. */
	pending: RemotePairingAskDTO[];
}

/** Outcome of an outgoing pairing request (the 3-minute approval wait). */
export interface RemotePairResultDTO {
	status: "approved" | "denied" | "timeout" | "blocked" | "unreachable" | "cancelled";
	device?: RemoteKnownDeviceDTO;
	/** Human-readable reason for the failures (English; the renderer localizes). */
	error?: string;
}

/**
 * What a `kind: "remote"` tab is attached to. Renderer-only: the tab lives in
 * this window, the session lives on `deviceId`, and the target's own tab id is
 * what every remote call names.
 */
export interface RemoteTabRefDTO {
	deviceId: string;
	/** Display name of that device, captured when the tab opened (the chip keeps
	 *  naming it even after the device drops off the network). */
	deviceName: string;
	remoteTabId: string;
	/**
	 * The tab's folder **on that machine** — what its Files panel shows, what the
	 * `@` menu and `/cd` resolve against, and nothing this machine can open. It is
	 * not `SessionMetaDTO.cwd`, which stays empty for a remote tab so no local
	 * path resolver ever picks up a path from another computer.
	 */
	cwd?: string;
}

// ---------------------------------------------------------------------------
// Channel names
// ---------------------------------------------------------------------------

export const IPC = {
	invoke: {
		createTab: "session:createTab",
		ensureSession: "session:ensure",
		prompt: "session:prompt",
		runBash: "session:runBash",
		abortBash: "session:abortBash",
		abort: "session:abort",
		closeTab: "session:closeTab",
		setTabProfile: "session:setTabProfile",
		listSessions: "session:list",
		searchSessions: "session:search",
		deleteSession: "session:delete",
		setModel: "session:setModel",
		setThinkingLevel: "session:setThinkingLevel",
		compact: "session:compact",
		abortCompaction: "session:abortCompaction",
		setAutoCompaction: "session:setAutoCompaction",
		clone: "session:clone",
		cd: "session:cd",
		listForkTargets: "session:listForkTargets",
		forkFromMessage: "session:forkFromMessage",
		rewind: "session:rewind",
		renameSession: "session:rename",
		exportSession: "session:export",
		importSession: "session:import",
		clearQueue: "session:clearQueue",
		listSkills: "session:listSkills",
		listModels: "session:listModels",
		listCommands: "session:listCommands",
		setPermissionMode: "session:setPermissionMode",
		listProfiles: "profiles:list",
		resolveProfileForDirectory: "profiles:resolveForDirectory",
		createProfile: "profiles:create",
		updateProfile: "profiles:update",
		removeProfile: "profiles:remove",
		renameProfile: "profiles:rename",
		setDefaultProfile: "profiles:setDefault",
		setDefaultModel: "profiles:setDefaultModel",
		addModel: "profiles:addModel",
		removeModel: "profiles:removeModel",
		listProfileModels: "profiles:listModels",
		loginProfile: "profiles:login",
		abortLogin: "profiles:loginAbort",
		authStatus: "profiles:authStatus",
		cleanProfileDir: "profiles:cleanDir",
		getSettings: "settings:get",
		setTheme: "settings:setTheme",
		setLanguage: "settings:setLanguage",
		openSubWindow: "app:openSubWindow",
		setEditor: "settings:setEditor",
		listEditors: "settings:listEditors",
		setSidebarWidth: "settings:setSidebarWidth",
		setFiletreeWidth: "settings:setFiletreeWidth",
		/** Renderer-owned availability of the Files panel (see `PiBridge.setFileTreeEnabled`). */
		setFileTreeEnabled: "ui:setFileTreeEnabled",
		setSidebarCollapsed: "settings:setSidebarCollapsed",
		setPinnedSessions: "settings:setPinnedSessions",
		recentPrompts: "settings:recentPrompts",
		setFiletreeCollapsed: "settings:setFiletreeCollapsed",
		setDefaultPermissionMode: "settings:setDefaultPermissionMode",
		setPackageTools: "settings:setPackageTools",
		openInEditor: "editor:open",
		getCompaction: "settings:getCompaction",
		setCompaction: "settings:setCompaction",
		pickDirectory: "dialog:pickDirectory",
		pickFiles: "dialog:pickFiles",
		readImage: "attachment:readImage",
		saveAttachment: "attachment:save",
		listDir: "fs:listDir",
		listDirAt: "fs:listDirAt",
		startupCommands: "session:startupCommands",
		/** Per-file git status (modified / untracked) for the Files panel dots. */
		folderExists: "fs:folderExists",
		/** Whether `path` is an existing file (a transcript snippet may name one). */
		fileExists: "fs:fileExists",
		homeDirectory: "app:homeDirectory",
		revealPath: "shell:revealPath",
		openPath: "shell:openPath",
		/** Renderer-owned "Save as…" for a file shown in the transcript. */
		savePathAs: "shell:savePathAs",
		openExternal: "shell:openExternal",
		respondDialog: "dialog:respond",
		/** Save an inline panel form, answer its picker, or run a list action. */
		panelApply: "panel:apply",
		respondAuthPrompt: "auth:respond",
		packagesList: "packages:list",
		packagesInstall: "packages:install",
		packagesRemove: "packages:remove",
		packagesUpdate: "packages:update",
		packagesCancel: "packages:cancel",
		packagesTools: "packages:tools",
		/** The activity log, replayed by a window that just opened. */
		packagesLog: "packages:log",
		mcpSnapshot: "mcp:snapshot",
		mcpCheck: "mcp:check",
		mcpAdd: "mcp:add",
		mcpRemove: "mcp:remove",
		mcpPatch: "mcp:patch",
		mcpValidate: "mcp:validate",
		mcpLogin: "mcp:login",
		mcpLogout: "mcp:logout",
		mcpCredentials: "mcp:credentials",
		/** The window's answer to `push.openSession` (a renderer→main notice). */
		openSessionAck: "session:openSessionAck",
		/** Whether the OS recognizer is usable here (probes the helper, no prompt). */
		dictationStatus: "dictation:status",
		/** The languages the OS recognizer has, for the Settings picker. */
		dictationLocales: "dictation:locales",
		/** Remember the language dictation listens in (`auto` = follow the OS). */
		dictationSetLocale: "dictation:setLocale",
		/** Open the mic for one owner; resolves the status (a refusal carries the reason). */
		dictationStart: "dictation:start",
		/** Close the mic and keep the words: the transcript arrives as an `idle` event. */
		dictationStop: "dictation:stop",
		/** Close the mic and throw the words away. */
		dictationCancel: "dictation:cancel",
		/** System Settings › Privacy, on the pane that can fix a denial. */
		dictationSettings: "dictation:openSettings",
		/** Everything the Remote pane paints: this device, peers, grants, audit. */
		remoteState: "remote:state",
		remoteSetEnabled: "remote:setEnabled",
		remoteSetName: "remote:setName",
		remoteSetPorts: "remote:setPorts",
		/** Send a discovery probe now instead of waiting for the next beacon. */
		remoteRescan: "remote:rescan",
		/** Answer the approval card: `once` mints nothing durable, `remember` a token. */
		remoteAnswerPairing: "remote:answerPairing",
		/** Drop the token this machine minted for `deviceId` (Revoke and Forget). */
		remoteRevoke: "remote:revoke",
		remoteRevokeAll: "remote:revokeAll",
		remoteUnblock: "remote:unblock",
		/** Ask a peer to grant control (waits up to 3 minutes for its click). */
		remotePair: "remote:pair",
		/** Drop our own token for a device (the sidebar's Forget). */
		remoteForgetDevice: "remote:forgetDevice",
		/** Attach a renderer tab to one of that device's tabs; resolves the snapshot. */
		remoteAttach: "remote:attach",
		/** Detach a remote tab (closing it locally; the session there keeps running). */
		remoteDetach: "remote:detach",
		remotePrompt: "remote:prompt",
		remoteAbort: "remote:abort",
		/** `roam -p` semantics: the target runs the prompt in its own new tab. */
		remotePromptDevice: "remote:promptDevice",
		/** Re-poll one device's open tabs. */
		remoteRefreshTabs: "remote:refreshTabs",
		/** The far tab's own folder, its skills, and the actions that change it
		 *  *there*: rename, clone (a sibling on that machine), /cd, export. */
		remoteListDir: "remote:listDir",
		remoteSkills: "remote:skills",
		remoteRename: "remote:rename",
		remoteClone: "remote:clone",
		remoteCd: "remote:cd",
		remoteExport: "remote:export",
	},
	push: {
		sessionEvent: "session:event",
		sessionStatus: "session:status",
		sessionMeta: "session:meta",
		sessionTasks: "session:tasks",
		dialogRequest: "dialog:request",
		dialogNotify: "dialog:notify",
		/** A recognised TUI config panel, to be rendered as an inline form card. */
		panelShow: "panel:show",
		profilesChanged: "profiles:changed",
		menuAction: "menu:action",
		authPrompt: "auth:prompt",
		authPromptCancel: "auth:promptCancel",
		authNotify: "auth:notify",
		/** One appended activity-log line (progress event or host notice). */
		packagesLog: "packages:logline",
		/** An operation started: the log was emptied, drop every painted line. */
		packagesLogClear: "packages:logClear",
		/** A package install/remove/update succeeded; the main window offers to restart open sessions. */
		packagesChanged: "packages:changed",
		/** An already-open Settings window should switch to this pane (deep link from the menu/rail/palette). */
		settingsPane: "settings:pane",
		/** The persisted theme mode changed (Settings › Appearance or the rail): glyph + hint follow. */
		themeChanged: "settings:theme",
		/** The effective UI locale changed (Settings › Appearance → Language, or the OS language). */
		localeChanged: "settings:locale",
		/** Sidebar listing rows: partial while a store sweep runs, then the final list. */
		sessionsRows: "sessions:rows",
		/** Search matches for one query: partial while the sweep runs, then final. */
		sessionsSearch: "sessions:search",
		/** The `open_session` tool asks the window to open a tab and answer it. */
		openSession: "session:openSession",
		/** One dictation session's live state (listening → transcribing → idle). */
		dictationEvent: "dictation:event",
		/** The Remote pane's whole state: peers, grants, pending asks, audit. */
		remoteState: "remote:state",
	},
} as const;

// ---------------------------------------------------------------------------
// Preload API surface (window.pi)
// ---------------------------------------------------------------------------

export interface PiApi {
	/** `process.platform` of the host ("darwin" | "win32" | …), read
	 *  synchronously by the renderer to pick its keyboard-hint notation
	 *  (keyhints.ts). Exposed as a plain value, not an IPC call, so hints
	 *  built during component construction already know the OS. */
	platform: string;
	createTab(opts: { cwd?: string; profileName?: string | null; kind?: LocalTabKind }): Promise<TabDescriptor>;
	/** The agent asked (through its `open_session` tool) for a tab; answer with
	 *  `openSessionAck` or main keeps waiting. */
	onOpenSessionRequest(cb: (req: OpenSessionRequestDTO) => void): () => void;
	openSessionAck(ack: OpenSessionAckDTO): void;
	/** Build the tab's runtime. `resumePath` opens that transcript; `opts.mode`
	 *  says what happens to it: `fork` copies it into the tab's folder and leaves
	 *  the original untouched, `relocate` moves it into the tab's folder (same
	 *  session id and entries, stored folder becomes the tab's), default opens it
	 *  where it lies. */
	ensureSession(
		tabId: string,
		resumePath?: string,
		opts?: { mode?: "fork" | "relocate" },
	): Promise<EnsureResult>;
	/** `mode` decides queueing when a turn is already streaming (default followUp). */
	/** Send a prompt; resolves once the main process has handed it to the session
	 *  (after any compaction retry), with the disposition + expanded queued text. */
	prompt(tabId: string, text: string, attachments?: string[], mode?: "steer" | "followUp"): Promise<PromptResultDTO>;
	abort(tabId: string): Promise<void>;
	/** Composer "!" mode: run a shell command on the tab's session (bash on
	 *  macOS/Linux, cmd.exe on Windows). Output streams via the session-event
	 *  channel keyed by `requestId`; resolves with the final result once the
	 *  command exits (the SDK also records it into the transcript). */
	runBash(tabId: string, requestId: string, command: string, excludeFromContext: boolean): Promise<BashResultDTO>;
	/** Cancel the tab's running bash command(s). */
	abortBash(tabId: string): Promise<void>;
	closeTab(tabId: string): Promise<TabCloseResult>;
	/** Switch the tab's profile: disposes the runtime and starts a fresh session
	 *  under the new profile's agent dir; returns that session's snapshot. */
	setTabProfile(tabId: string, profileName: string | null): Promise<EnsureResult>;
	listSessions(): Promise<SessionListItemDTO[]>;
	/** Rows pushed by the host: the cached/partial listing while a sweep runs
	 *  (`final` false) and the settled list when it lands. */
	onSessionsRows(cb: (rows: SessionListItemDTO[], final: boolean) => void): () => void;
	/** SDK SessionManager.search: name + message text, case-insensitive, newest first. */
	searchSessions(query: string): Promise<SessionListItemDTO[]>;
	/** Progressive matches for `query`: the hits found so far (`final` false), then
	 *  the complete set. Same rows `searchSessions` resolves with. */
	onSessionsSearch(cb: (query: string, rows: SessionListItemDTO[], final: boolean) => void): () => void;
	/** Delete a session transcript file (SDK SessionManager.deleteSession). Throws if the session is open in a tab. */
	deleteSession(path: string): Promise<boolean>;
	/** "provider/modelId"; empty string cycles to the next available model. Resolves to the new ref. */
	setModel(tabId: string, modelRef: string): Promise<string>;
	setThinkingLevel(tabId: string, level: string): Promise<string[]>;
	/** Manual compaction (waits for the current turn). Throws while compacting. */
	compact(tabId: string, customInstructions?: string): Promise<CompactResultDTO>;
	abortCompaction(tabId: string): Promise<void>;
	/** Global per-agent-dir setting — affects other pi/roam sessions too. */
	setAutoCompaction(tabId: string, enabled: boolean): Promise<boolean>;
	/** In-place clone (new transcript file, same history); returns a fresh snapshot. */
	clone(tabId: string): Promise<EnsureResult>;
	/** Relocate the session to a new project folder (/cd); returns a fresh snapshot. */
	cd(tabId: string, dirPath: string): Promise<EnsureResult>;
	listForkTargets(tabId: string): Promise<ForkTargetDTO[]>;
	/** Fork the transcript up to (not including) a user message; `editorText` is that message. */
	forkFromMessage(tabId: string, entryId: string): Promise<EnsureResult>;
	/** Rewind the active branch to a user message (optionally summarize the dropped part). */
	rewind(tabId: string, entryId: string, summarize: boolean): Promise<EnsureResult>;
	renameSession(tabId: string, name: string): Promise<void>;
	/** Menu ⋯ "Export session…" and the "/export" slash command: main asks for a
	 *  target file (or writes the command's own `outputPath` argument) and writes
	 *  the tab's session as a shareable `.roam` archive (`.md` → summary alone). */
	exportSession(tabId: string, outputPath?: string): Promise<SessionExportResultDTO>;
	/** History banner's Load button: main asks for a `.roam` archive, restores it
	 *  and resolves with where it landed (the renderer opens it as a tab). */
	importSession(): Promise<SessionImportResultDTO>;
	/** Drop queued steering/follow-up messages; resolves to what was cleared. */
	clearQueue(tabId: string): Promise<QueueDTO>;
	listSkills(tabId: string): Promise<SkillDTO[]>;
	/** Slash commands the tab's session can execute (needs ensureSession first). */
	listCommands(tabId: string): Promise<CommandDTO[]>;
	/** Models available to the tab's session (needs ensureSession first). */
	listModels(tabId: string): Promise<ModelRefDTO[]>;
	/** Switch the tab's tool-permission mode; resolves to the applied mode. */
	setPermissionMode(tabId: string, mode: PermissionMode): Promise<PermissionMode>;
	listProfiles(): Promise<ProfilesDataDTO>;
	/**
	 * Profile for a NEW session in `cwd`: the directory's remembered profile
	 * (the last session launched there) beats the stored default; null when
	 * neither names an existing profile.
	 */
	resolveProfileForDirectory(cwd: string): Promise<string | null>;
	createProfile(name: string, profile: ProfileDTO): Promise<void>;
	updateProfile(name: string, profile: ProfileDTO): Promise<void>;
	removeProfile(name: string): Promise<void>;
	renameProfile(oldName: string, newName: string): Promise<void>;
	setDefaultProfile(name: string): Promise<void>;
	/** Select a profile's default model; resolves to a human-readable message. */
	setProfileDefaultModel(name: string, model: string): Promise<string>;
	/** Append a model to a profile without selecting it (rejects duplicates and a fourth model). */
	addProfileModel(name: string, model: string): Promise<string>;
	/** Remove a model from a profile; the default promotes to the next remaining model. */
	removeProfileModel(name: string, model: string): Promise<string>;
	/**
	 * Models the profile form offers in its drop list (SDK listAvailableModels).
	 * A stored profile is listed through its materialized dir (same data as
	 * `roam --as <name> --list-models`); an unsaved draft falls back to its login
	 * dir, else the base agent dir. `provider` narrows to the form's provider
	 * choice (profile models are bare ids resolved against it). Free-typed ids
	 * outside the list stay legal — the picker only suggests.
	 */
	listProfileModels(name: string | null, provider?: string): Promise<ProfileModelOptionDTO[]>;
	/**
	 * Run the SDK's interactive provider login for a profile (OAuth or api-key
	 * setup). `provider` overrides the stored profile's — lets an unsaved form
	 * sign in without persisting the profile; the credential lands in the
	 * profile dir's auth.json either way.
	 */
	loginProfile(name: string, provider?: string): Promise<void>;
	/** Abort a running login flow for a profile (idempotent). */
	abortLogin(name: string): Promise<void>;
	/** Non-secret credential summary from the profile's materialized auth.json. */
	getProfileAuthStatus(name: string): Promise<ProfileAuthStatusDTO>;
	/** Remove a profile's materialized dir when the profile is not (or no longer) stored; no-op otherwise. */
	cleanProfileDir(name: string): Promise<void>;
	getSettings(): Promise<AppSettingsDTO>;
	setTheme(theme: ThemeMode): Promise<void>;
	/**
	 * Change the UI language. Main resolves it ("system" → the OS language),
	 * persists the preference, rebuilds the native menu and pushes the effective
	 * locale to every window, which relabels in place — no reload.
	 */
	setLanguage(language: AppLanguage): Promise<void>;
	/**
	 * Open one of the modal sub windows (Settings / About) from the rail.
	 * `pane` deep-links Settings to a nav entry ("Packages"); an open window
	 * switches panes through `onSettingsPane` instead of reloading.
	 */
	openSubWindow(kind: "settings" | "about", pane?: string): Promise<void>;
	/**
	 * Enable/disable the View › Toggle File Tree item (and its ⌘⌥B accelerator)
	 * for the tab in front. A cowork tab has no folder to browse, so the panel
	 * must not open there; the renderer knows the kind (the menu does not), so it
	 * pushes the state rather than the main process re-deriving it.
	 */
	setFileTreeEnabled(enabled: boolean): Promise<void>;
	/** External editor command line for the composer ("" = none picked yet). */
	setEditor(command: string): Promise<void>;
	/** Installed blocking-GUI editors for the Settings picker. */
	listEditors(): Promise<EditorOptionDTO[]>;
	/** Persist the drag-resized history panel width. */
	setSidebarWidth(width: number): Promise<void>;
	/** Persist the drag-resized file tree panel width. */
	setFiletreeWidth(width: number): Promise<void>;
	/** Persist whether the history panel starts folded next launch. */
	setSidebarCollapsed(collapsed: boolean): Promise<void>;
	/** Persist whether the file tree panel starts folded next launch. */
	setFiletreeCollapsed(collapsed: boolean): Promise<void>;
	/** Persist the pinned-session id list (oldest pin first). */
	setPinnedSessions(ids: string[]): Promise<void>;
	/** Prompts sent so far (oldest first) — the blank session pane's ↑/↓ recall. */
	recentPrompts(): Promise<string[]>;
	/** Permission mode new tabs start with (Settings → Permissions). */
	setDefaultPermissionMode(mode: PermissionMode): Promise<void>;
	/** Persist npm/git tool-location settings (partial patch; see AppSettings). */
	setPackageTools(patch: Partial<PackageToolsSettingsDTO>): Promise<void>;
	/**
	 * Open `text` in the configured editor via a temp file and wait for the
	 * process to exit; resolves to the edited content (undefined when the file
	 * was left empty). GUI editors need a blocking flag like `--wait`.
	 */
	openInEditor(text: string): Promise<string | undefined>;
	/** Read the compaction settings (enabled + threshold/floor/cap context settings). */
	getCompactionSettings(): Promise<CompactionSettingsDTO>;
	/** Apply a partial compaction patch; resolves to the full updated snapshot. */
	setCompactionSettings(patch: CompactionPatch): Promise<CompactionSettingsDTO>;
	pickDirectory(opts?: { title?: string; buttonLabel?: string }): Promise<string | undefined>;
	/** Whether `dir` is an existing folder (session resume needs a real cwd). */
	folderExists(dir: string): Promise<boolean>;
	/**
	 * Whether `path` is an existing *file*. A transcript snippet that names a
	 * file is a handle on it, so it earns the same "Save as…" an attachment
	 * gets — but only when the path really resolves, since a button that opens a
	 * failed Save dialog is a broken promise. A folder is not a file here.
	 */
	fileExists(path: string): Promise<boolean>;
	/** The user's home directory — the blank state's fallback working folder. */
	homeDirectory(): Promise<string>;
	/** Native multi-file picker for prompt attachments; absolute paths ([] on cancel). */
	pickFiles(): Promise<string[]>;
	/** Base64 data URL for an image attachment preview; undefined when unreadable. */
	readImage(path: string): Promise<string | undefined>;
	/**
	 * Persist dropped/pasted file bytes (a data URL) into the app's media-inbox
	 * dir and resolve to the saved absolute path — clipboard and browser-drag
	 * payloads carry no filesystem path, so they must land on disk before the
	 * path-reference attachment pipeline can use them.
	 */
	saveAttachment(name: string, dataUrl: string): Promise<string>;
	/** Real filesystem path of a File from a drop/paste event ("" when unknown, e.g. browser images). */
	getPathForFile(file: File): string;
	/**
	 * List one directory of the tab's cwd tree ("" = cwd root), keeping names
	 * that start with `prefix` (case-insensitive; dotfiles only when the prefix
	 * starts with "."). Empty on escape/error.
	 */
	listDir(tabId: string, subpath: string, prefix?: string): Promise<ListDirResultDTO>;
	/**
	 * The same listing rooted at an explicit folder instead of a tab's cwd — for
	 * the startup card, which has no session yet. Empty on error.
	 */
	listDirAt(cwd: string, subpath: string, prefix?: string): Promise<ListDirResultDTO>;
	/**
	 * Prompt templates + skills a session in `cwd` under `profileName` would
	 * offer as slash commands, scanned from the filesystem: the startup card's
	 * "/" menu, before any session exists. Builtins are added renderer-side.
	 */
	startupCommands(cwd: string, profileName: string | null): Promise<CommandDTO[]>;
	/**
	 * Reveal an absolute path in the system file explorer (Finder / Windows
	 * Explorer select it in its parent folder; xdg-open fallback on Linux).
	 * Resolves to "" on success, or the error message.
	 */
	revealPath(path: string): Promise<string>;
	/**
	 * Open an absolute path with the OS default application (a .html diagram
	 * lands in the default browser). Resolves to "" on success, or the error.
	 */
	openPath(path: string): Promise<string>;
	/**
	 * Save a copy of `path` where the user picks in a native Save dialog. Used by
	 * the "Save as…" affordance on a file shown in the transcript: a sent
	 * attachment lives wherever it was sent from, so the only way to get your own
	 * copy is to ask where it should land. The source is never moved or deleted.
	 * Resolves `{ canceled: true }` when the dialog is dismissed (or the path is
	 * unreadable, with `error` set), else `{ canceled: false, path }`.
	 */
	savePathAs(path: string): Promise<{ canceled: boolean; path?: string; error?: string }>;
	/**
	 * Open a URL in a NEW tab of the OS default web browser (http/https only).
	 * Resolves to "" on success, or the error message.
	 */
	openExternal(url: string): Promise<string>;
	respondDialog(requestId: string, value: unknown): void;
	/** Answer a bridged login prompt; null rejects it as "Login cancelled". */
	respondAuthPrompt(requestId: string, value: string | null): void;
	onSessionEvent(cb: (msg: { tabId: string; event: SanitizedEvent }) => void): () => void;
	onSessionStatus(cb: (status: SessionStatusDTO) => void): () => void;
	onSessionMeta(cb: (msg: { tabId: string; meta: SessionMetaDTO }) => void): () => void;
	onSessionTasks(cb: (msg: { tabId: string; tasks: TaskDTO[] }) => void): () => void;
	onDialogRequest(cb: (req: DialogRequestDTO) => void): () => void;
	onDialogNotify(cb: (note: { message: string; type?: string }) => void): () => void;
	/** A command printed a TUI panel: render it as a card instead of a toast/dialog. */
	onPanelShow(cb: (msg: { tabId: string; panel: PanelCardDTO }) => void): () => void;
	/** Act on the panel card; resolves with the refreshed card + status line. */
	applyPanel(tabId: string, request: PanelApplyRequestDTO): Promise<PanelApplyResultDTO>;
	onProfilesChanged(cb: (data: ProfilesDataDTO) => void): () => void;
	/** The Settings window was asked to show this pane by title ("Packages"). */
	onSettingsPane(cb: (pane: string) => void): () => void;
	/** The theme mode changed anywhere (rail, ⌘⇧L, Settings): every window re-syncs. */
	onThemeChanged(cb: (theme: ThemeMode) => void): () => void;
	/** The effective locale changed: every window relabels in place and sets `<html lang dir>`. */
	onLocaleChanged(cb: (locale: string) => void): () => void;
	onPackagesLog(cb: (entry: PackageLogEntryDTO) => void): () => void;
	/** An operation just started and reset the log — the panel empties itself. */
	onPackagesLogClear(cb: () => void): () => void;
	/** A package install/remove/update succeeded — the main window offers to restart open sessions so the change takes effect. */
	onPackagesChanged(cb: () => void): () => void;
	listPackages(): Promise<PackageDTO[]>;
	/** Availability of the npm/git binaries package ops shell out to. */
	checkPackageTools(): Promise<PackageToolsDTO>;
	/** Resolves to the fresh package list; rejects with the SDK error message. */
	installPackage(source: string): Promise<PackageDTO[]>;
	removePackage(source: string): Promise<PackageDTO[]>;
	/** Omit source to update every configured package. */
	updatePackages(source?: string): Promise<PackageDTO[]>;
	/** Stop the running install/remove/update; resolves false when none ran. */
	cancelPackageOp(): Promise<boolean>;
	/** The whole activity log, oldest first — the panel's initial paint. */
	packageLog(): Promise<PackageLogEntryDTO[]>;
	/** Merged mcp.json view for one target: servers + load errors + file paths. */
	mcpSnapshot(target: McpTargetDTO): Promise<McpSnapshotDTO>;
	/** Connect to every enabled server and report state/tools (spawns stdio kids). */
	mcpCheck(target: McpTargetDTO): Promise<McpCheckResultDTO>;
	/** Add or replace a server; the raw entry is validated before anything writes. */
	mcpAdd(name: string, config: unknown, target: McpTargetDTO): Promise<McpSnapshotDTO>;
	/** Remove a server from the targeted file only (OAuth credentials stay). */
	mcpRemove(name: string, target: McpTargetDTO): Promise<McpSnapshotDTO>;
	/** Patch enabled/exposure of an existing server (connection config untouched). */
	mcpPatch(
		name: string,
		patch: { enabled?: boolean; exposure?: string },
		scope: McpPatchScopeDTO,
		target: McpTargetDTO,
	): Promise<McpSnapshotDTO>;
	/** Validate a raw entry without writing it: null = OK, else pi's message. */
	mcpValidate(name: string, config: unknown): Promise<string | null>;
	/** Run pi's OAuth sign-in for one server (opens the system browser). */
	mcpLogin(name: string, target: McpTargetDTO): Promise<string[]>;
	/** Forget a server's stored credentials: false when it never signed in. */
	mcpLogout(name: string, target: McpTargetDTO): Promise<boolean>;
	/** Stored OAuth records for the target's agent dir (no token material). */
	mcpCredentials(target: McpTargetDTO): Promise<McpCredentialDTO[]>;
	/**
	 * Can this machine dictate? Probes the helper without prompting for
	 * permission (the prompt belongs to the first real listen, which is a
	 * deliberate click). Cached briefly main-side.
	 */
	dictationStatus(): Promise<DictationStatusDTO>;
	/**
	 * Locales the OS recognizer knows. Windows answers with its installed
	 * recognizer cultures, macOS with Speech.framework's list — the app cannot
	 * know either without asking.
	 */
	dictationLocales(): Promise<string[]>;
	/**
	 * Remember the language dictation listens in: a locale id, or `auto` to follow
	 * the language the OS itself is set up to dictate in. Resolves the locale that
	 * will actually be listened for (a locale the recognizer lacks is mapped to
	 * the language's own).
	 */
	dictationSetLocale(locale: string): Promise<string>;
	/**
	 * Open the microphone for `owner`. Rejects nothing: a refusal comes back as a
	 * status with `available: false` and a `reason`, because "you cannot dictate"
	 * is a state to paint, not an exception to catch. `text` then streams through
	 * `onDictationEvent`.
	 */
	dictationStart(owner: string, locale?: string): Promise<DictationStatusDTO>;
	/** Stop listening and keep the words; the transcript lands in an `idle` event. */
	dictationStop(owner: string): Promise<void>;
	/** Stop listening and discard the words: the draft is left exactly as it was. */
	dictationCancel(owner: string): Promise<void>;
	/** Open System Settings on the Privacy pane that can undo a denial. */
	openDictationSettings(which: "microphone" | "speech"): Promise<void>;
	onDictationEvent(cb: (event: DictationEventDTO) => void): () => void;
	// ---- remote control (main/remote/*) ----
	/**
	 * This device's side of the LAN feature plus every peer, grant, pending ask
	 * and audit line — one snapshot, because the pane and the sidebar paint the
	 * same state and a half-applied update would show a token that is gone.
	 */
	remoteState(): Promise<RemoteStateDTO>;
	/** Pushed on every change (a beacon arrived, a token was minted, a request
	 *  is waiting). Same shape `remoteState()` resolves, never a partial. */
	onRemoteState(cb: (state: RemoteStateDTO) => void): () => void;
	/** The master switch: off tears the listener and the beacon down. */
	remoteSetEnabled(enabled: boolean): Promise<RemoteStateDTO>;
	/** Device name advertised to peers ("" restores the computer's name). */
	remoteSetName(name: string): Promise<RemoteStateDTO>;
	remoteSetPorts(port: number, discoverPort: number): Promise<RemoteStateDTO>;
	/** Probe the network now instead of waiting for the next beacon. */
	remoteRescan(): Promise<RemoteStateDTO>;
	/**
	 * Answer the modal approval card. `once` lets that one request through and
	 * mints nothing; `remember` mints a token; `deny` refuses; `block` refuses
	 * and makes every later request from that device a 403.
	 */
	remoteAnswerPairing(
		pairingId: string,
		answer: "once" | "remember" | "deny" | "block",
	): Promise<RemoteStateDTO>;
	/** Drop the token minted for `deviceId` (Revoke and Forget are the same act). */
	remoteRevoke(deviceId: string): Promise<RemoteStateDTO>;
	remoteRevokeAll(): Promise<RemoteStateDTO>;
	remoteUnblock(deviceId: string): Promise<RemoteStateDTO>;
	/**
	 * Ask `deviceId` for control and wait for its answer (up to 3 minutes — the
	 * target shows the card, this call holds the long poll). Resolves a status
	 * rather than throwing: every failure is a state the sidebar paints.
	 */
	remotePair(deviceId: string): Promise<RemotePairResultDTO>;
	/** Forget our own token for a device: its group leaves the sidebar. */
	remoteForgetDevice(deviceId: string): Promise<RemoteStateDTO>;
	/** Re-poll one device's open tabs; null when it cannot be reached. */
	remoteRefreshTabs(deviceId: string): Promise<RemoteKnownDeviceDTO | null>;
	/**
	 * Attach the renderer's `tabId` to a session on another machine: main opens
	 * the event stream, replays the branch as `tabId`'s transcript and resolves
	 * the snapshot. The tab is renderer-only — nothing here touches SessionHost.
	 */
	remoteAttach(tabId: string, deviceId: string, remoteTabId: string): Promise<EnsureResult>;
	/** Close this window's tab; the session on the other machine keeps running. */
	remoteDetach(tabId: string): Promise<void>;
	/** Prompt / stop a remote tab (never routed through `prompt`/`abort`). */
	remotePrompt(tabId: string, text: string): Promise<void>;
	remoteAbort(tabId: string): Promise<void>;
	/**
	 * `roam -p` semantics on another machine: the target runs the prompt
	 * silently — headless, in a workspace of its own, with no tab opened in its
	 * window. `true` means it accepted the prompt.
	 */
	remotePromptDevice(deviceId: string, text: string): Promise<boolean>;
	/**
	 * The far tab's own surroundings. Every one of these is a request to the
	 * machine that owns the session: this window has no folder to list, no
	 * session to rename and no file to write, so there is nothing local to try
	 * first and nothing to fall back to.
	 */
	remoteListDir(tabId: string, subpath: string, prefix?: string): Promise<ListDirResultDTO>;
	remoteSkills(tabId: string): Promise<SkillDTO[]>;
	remoteRename(tabId: string, name: string): Promise<void>;
	/** Clone where the session lives: the fork is a tab on that machine only. */
	remoteClone(tabId: string): Promise<void>;
	/** `/cd` there; resolves the folder the session moved to. */
	remoteCd(tabId: string, dirPath: string): Promise<string>;
	/** Export there (a default path when none is given); resolves that path. */
	remoteExport(tabId: string, outputPath?: string): Promise<string>;
	onMenuAction(cb: (action: MenuActionDTO) => void): () => void;
	onAuthPrompt(cb: (prompt: AuthPromptDTO) => void): () => void;
	/** The SDK resolved a prompt out-of-band (e.g. OAuth callback beat manual code). */
	onAuthPromptCancel(cb: (msg: { requestId: string }) => void): () => void;
	onAuthNotify(cb: (note: AuthNotifyDTO) => void): () => void;
}

declare global {
	interface Window {
		pi: PiApi;
	}
}
