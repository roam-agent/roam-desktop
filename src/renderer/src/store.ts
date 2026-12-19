/**
 * Renderer state: one TabState per tab, an event reducer applying sanitized
 * session events, and a tiny pub/sub so UI modules re-render only what changed.
 */

import { parseComposedPrompt } from "../../shared/attachments.ts";
import { t } from "../../shared/i18n/index.ts";
import type { MessageKey } from "../../shared/i18n/en.ts";
import { stripLeadingSkillBlocks } from "../../shared/skill-block.ts";
import type {
	BashResultDTO,
	ChatMessageDTO,
	ContentBlockDTO,
	DiagramCardDTO,
	ImageCardDTO,
	EnsureResult,
	PermissionMode,
	PromptResultDTO,
	QueueDTO,
	SanitizedEvent,
	SessionListItemDTO,
	RemoteStateDTO,
	RemoteTabRefDTO,
	SessionMetaDTO,
	TaskCompletionCardDTO,
	TabDescriptor,
	TabKind,
	TextCommentCardDTO,
	TaskDTO,
	UpdateDTO,
} from "../../shared/ipc-types.ts";
import type { PanelCardDTO, PanelValues } from "../../shared/panels.ts";

export interface ToolBlock {
	toolCallId: string;
	name: string;
	argsPreview: string;
	status: "running" | "done" | "error";
	resultPreview?: string;
	/** draw_diagram result figure (from tool_execution_end.diagram): the row
	 *  renders the visual card instead of the JSON/ASCII previews. */
	diagram?: DiagramCardDTO;
	/** preview_image result figure (from tool_execution_end.image): the row
	 *  renders the inline image instead of the JSON/ASCII previews. */
	image?: ImageCardDTO;
	/** text_comment result block (from tool_execution_end.textComment): the row
	 *  renders the passage with its comments beside it instead of a preview. */
	textComment?: TextCommentCardDTO;
	/** edit result unified diff (from tool_execution_end.diff, upgraded by the
	 *  toolResult message): the card renders git-diff style instead of the raw
	 *  JSON args + result text. */
	diff?: string;
}

/**
 *  Transcript item. `queued` is set when the message was echoed while the
 *  agent was streaming, i.e. it went into the steering/follow-up queue
 *  instead of starting a turn: "pending" = the main process has not confirmed it
 *  reached the session yet (a send racing auto-compaction is retried there, so
 *  this can last seconds — nothing may conclude it was lost), "queued" = the
 *  session holds it in the SDK queue, "delivered" = the agent consumed it (the
 *  echo is reordered to its true transcript slot at that moment), "dropped" =
 *  the queue was discarded (abort) before delivery. `matchKey` is the text the
 *  queue and delivery events carry: slash commands are *expanded* before
 *  queueing, so it differs from the raw `text` the user typed. `echoId` lets the
 *  send promise address this row after a reorder.
 */
export type ChatItem =
	| {
			kind: "user";
			text: string;
			ts?: number;
			attachments?: string[];
			echoId?: number;
			queued?: {
				mode: "steer" | "followUp";
				state: "pending" | "queued" | "delivered" | "dropped";
				matchKey?: string;
			};
	  }
	| { kind: "assistant"; message: ChatMessageDTO }
	| { kind: "toolResult"; message: ChatMessageDTO }
	/** Composer "!" bash run: command executed by the SDK shell (bash on unix,
	 *  cmd.exe on Windows). `running` until the invoke resolves; output streams
	 *  in via bash_execution_update deltas; `error` = IPC/startup failure. */
	| {
			kind: "bash";
			requestId: string;
			command: string;
			output: string;
			running: boolean;
			excludeFromContext?: boolean;
			exitCode?: number | null;
			cancelled?: boolean;
			truncated?: boolean;
			fullOutputPath?: string;
			error?: string;
			ts?: number;
	  }
	| { kind: "compaction"; text: string }
	| {
			kind: "notice";
			text: string;
			/** Set for notices this app writes, so a language switch can re-say them:
			 *  `text` is the resolved string (what older readers use). Notices that
			 *  came from the agent carry only `text`. */
			i18n?: { key: MessageKey; vars?: Record<string, string | number> };
			task?: TaskCompletionCardDTO;
			ts?: number;
	  }
	/** A TUI panel rendered inline instead of as a toast or a modal: a config
	 *  dump becomes an editable form, a row/status dump a read-only list, and a
	 *  `ui.select` a picker. `saved` is the snapshot the file had when a form
	 *  card was built, so the renderer can mark it dirty. */
	| {
			kind: "panel";
			panel: PanelCardDTO;
			saved: PanelValues;
			status?: string;
			error?: string;
			busy?: boolean;
			ts?: number;
	  };

export interface TabState {
	tabId: string;
	cwd: string;
	/** Project tab (works inside `cwd`) or cowork tab (scratch workspace, no
	 *  visible CWD, no /cd). Mirrors `meta.kind`, which main derives from the
	 *  cwd — the renderer only reads it. */
	kind: TabKind;
	profileName: string | null;
	ready: boolean;
	streaming: boolean;
	compacting: boolean;
	/** Show the agent's work blocks (thinking + all tool activity) in the
	 *  chat; false collapses the transcript to the conversation and shows a
	 *  "Running…" spinner while a turn is in flight. */
	showBlocks: boolean;
	/** Latest main-pushed session snapshot (model, usage, persisted...). */
	meta?: SessionMetaDTO;
	/** Set on a `kind: "remote"` tab: the machine and session it is attached
	 *  to (mirror of `meta.remote`). Presence is the guard every local-only
	 *  action checks — see `isRemoteTab`. */
	remote?: RemoteTabRefDTO;
	/** Queued messages while a turn is streaming. */
	queue: QueueDTO;
	/** Pending "undelivered" sweep after a queue_update (see scheduleDropCheck). */
	dropTimer?: ReturnType<typeof setTimeout>;
	/** Pinned todo glance: the tab session's task list (pushed on change). */
	tasks: TaskDTO[];
	// Convenience mirrors of meta fields (kept in sync by setTabMeta).
	sessionId?: string;
	sessionName?: string;
	model: string;
	thinkingLevel: string;
	/** Tool-permission mode (set on create, mirrored from meta; the composer
	 *  dropdown writes it optimistically via setPermissionMode). */
	permissionMode: PermissionMode;
	items: ChatItem[];
	tools: Map<string, ToolBlock>;
	/** Live blocks of the in-flight assistant message, by content index. */
	streamBlocks: Map<number, ContentBlockDTO>;
	streamingToolCalls: Map<number, string>; // contentIndex -> toolCallId
	/** Per-tab composer state: draft text + pending attachment paths. */
	draft: string;
	draftAttachments: string[];
	/** Subset of draftAttachments picked as folders (drives the 📁 chip). */
	draftFolders: string[];
}

/** A tab whose session lives on another machine: renderer-only — no
 *  SessionHost tab exists for it, so every `window.pi.*(tabId)` call that would
 *  touch a local session has to be skipped. */
export function isRemoteTab(tab: TabState | undefined): tab is TabState & { remote: RemoteTabRefDTO } {
	return Boolean(tab && tab.kind === "remote" && tab.remote);
}

/** A tab is *running* while a turn streams **or** its context is being
 *  compacted: both are work the user waits on, so every running indicator
 *  (tab dot, sidebar dot) keys on this — never on `streaming` alone. */
export function tabIsRunning(tab: TabState | undefined): boolean {
	return Boolean(tab && (tab.streaming || tab.compacting));
}

export type StoreEvent =
	| { type: "tabs" } // tab list or labels changed
	| { type: "active" }
	| { type: "chat"; tabId: string } // items changed
	| { type: "stream"; tabId: string } // streaming buffer changed
	| { type: "status"; tabId: string } // streaming flag changed
	| { type: "meta"; tabId: string } // meta/queue/compacting changed
	| { type: "tasks"; tabId: string } // task list changed
	| { type: "remote" } // LAN peers, devices or pending requests changed
	| { type: "history" }; // sidebar refresh

type Listener = (event: StoreEvent) => void;

/** "12345" -> "12.3k", "1234567" -> "1.23M". */
/**
 * A notice this app writes itself. The resolved string is stored for readers that
 * only look at `text`, and the key travels beside it so a later language switch can
 * say it again instead of leaving one English row in a translated transcript.
 */
function notice(key: MessageKey, vars?: Record<string, string | number>): ChatItem {
	return { kind: "notice", text: t(key, vars), i18n: vars ? { key, vars } : { key } };
}

export function formatTokens(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
	if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
	return String(count);
}

/** Renderer-side cap on live bash output: keep the tail (the freshest part);
 *  the SDK truncates the recorded transcript copy independently. */
const BASH_OUTPUT_CAP = 64 * 1024;
function capBashOutput(text: string): string {
	if (text.length <= BASH_OUTPUT_CAP) return text;
	return `…[${text.length - BASH_OUTPUT_CAP} bytes above dropped]…\n` + text.slice(-BASH_OUTPUT_CAP);
}

/** Card cap for a finalized tool result: the expanded row shows the full
 *  output (the old standalone result row did), head-capped only for
 *  pathological sizes. */
const TOOL_RESULT_CARD_CAP = 256 * 1024;
function capToolResultCard(text: string): string {
	if (text.length <= TOOL_RESULT_CARD_CAP) return text;
	return `${text.slice(0, TOOL_RESULT_CARD_CAP)}… [truncated ${text.length - TOOL_RESULT_CARD_CAP} chars]`;
}

const TOOL_PREVIEW_LIMIT = 4096;
function truncatePreview(text: string): string {
	if (text.length <= TOOL_PREVIEW_LIMIT) return text;
	return `${text.slice(0, TOOL_PREVIEW_LIMIT)}… [truncated ${text.length - TOOL_PREVIEW_LIMIT} chars]`;
}

/** Args preview for a rebuilt tool card — mirrors the main-side previewArgs
 *  in session-sanitize.ts: bash-style tools show the raw command instead of
 *  the JSON envelope. */
function previewArgsForCard(args: unknown): string {
	if (args && typeof args === "object" && !Array.isArray(args)) {
		const a = args as Record<string, unknown>;
		if (typeof a.command === "string" && a.command.trim() !== "") {
			const timeout = typeof a.timeout === "number" ? `  [timeout ${a.timeout}s]` : "";
			return truncatePreview(a.command + timeout);
		}
	}
	let text: string;
	try {
		text = JSON.stringify(args) ?? "";
	} catch {
		text = String(args);
	}
	return truncatePreview(text);
}

/** Human-readable text of a toolResult message (content blocks → text). */
function toolResultText(message: ChatMessageDTO): string {
	return textOfContent(message.content);
}

/** Rebuild a tab's tool cards from its loaded transcript. Live runs populate
 *  tab.tools from tool_execution_* events; a resumed transcript only carries
 *  messages, so without this every resumed tool row would fall back to
 *  "running…" with no command/output. The separate toolResult row is
 *  suppressed for carded results (chat-view.ts), so the card must carry
 *  everything: status, args preview and the full result text. */
function rebuildToolBlocks(tab: TabState): void {
	const argsById = new Map<string, unknown>();
	for (const item of tab.items) {
		if (item.kind !== "assistant" || typeof item.message.content === "string") continue;
		for (const block of item.message.content) {
			if (block.type === "toolCall" && block.id) argsById.set(block.id, block.arguments);
		}
	}
	for (const item of tab.items) {
		if (item.kind !== "toolResult") continue;
		const message = item.message;
		const toolCallId = message.toolCallId;
		if (!toolCallId) continue;
		const text = toolResultText(message);
		tab.tools.set(toolCallId, {
			toolCallId,
			name: message.toolName ?? "tool",
			argsPreview: previewArgsForCard(argsById.get(toolCallId)),
			status: message.isError ? "error" : "done",
			...(text.trim() ? { resultPreview: capToolResultCard(text) } : {}),
			...(message.diagram ? { diagram: message.diagram } : {}),
			...(message.image ? { image: message.image } : {}),
			...(message.textComment ? { textComment: message.textComment } : {}),
			...(message.diff ? { diff: message.diff } : {}),
		});
	}
}

function textOfContent(content: ChatMessageDTO["content"]): string {
	if (typeof content === "string") return content;
	return content
		.map((block) => {
			switch (block.type) {
				case "text":
					return block.text;
				case "thinking":
					return "";
				case "image":
					return "[image]";
				default:
					return "";
			}
		})
		.filter(Boolean)
		.join("\n");
}

export function messageToItems(message: ChatMessageDTO): ChatItem[] {
	if (message.role === "user") {
		// Reverse the composer's attachment decoration so resumed sessions show
		// chips/preview instead of the raw path block. Skill invocations are stored
		// expanded for the model; show only what the user typed.
		const { text, attachments } = parseComposedPrompt(stripLeadingSkillBlocks(textOfContent(message.content)));
		return [{ kind: "user", text, ts: message.timestamp, ...(attachments.length > 0 ? { attachments } : {}) }];
	}
	if (message.role === "assistant") return [{ kind: "assistant", message }];
	if (message.role === "toolResult") return [{ kind: "toolResult", message }];
	if (message.role === "bashExecution") {
		// Resumed "!" run: replay the recorded block, already finished.
		return [
			{
				kind: "bash",
				requestId: `msg:${message.timestamp ?? 0}`,
				command: message.command ?? "",
				output: message.output ?? "",
				running: false,
				exitCode: message.exitCode ?? null,
				cancelled: message.cancelled,
				truncated: message.truncated,
				...(message.fullOutputPath !== undefined ? { fullOutputPath: message.fullOutputPath } : {}),
				excludeFromContext: message.excludeFromContext,
				ts: message.timestamp,
			},
		];
	}
	if (message.role === "custom" && message.display !== false) {
		return [
			{
				kind: "notice",
				text: typeof message.content === "string" ? message.content : textOfContent(message.content),
				task: message.task,
				ts: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
			},
		];
	}
	return [];
}

class Store {
	private echoSeq = 0;

	tabs = new Map<string, TabState>();
	order: string[] = [];
	activeTabId = "";
	history: SessionListItemDTO[] = [];
	/** The last pushed LAN snapshot (this device, peers, controlled devices,
	 *  pending asks). Painted by the sidebar group and the Remote pane. */
	remoteState?: RemoteStateDTO;
	/** sessionId -> tabId for live sessions, to flag working ones in the sidebar. */
	liveSessions = new Map<string, string>();

	private listeners = new Set<Listener>();

	on(fn: Listener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	emit(event: StoreEvent): void {
		for (const fn of this.listeners) fn(event);
	}

	get active(): TabState | undefined {
		return this.tabs.get(this.activeTabId);
	}

	addTab(desc: TabDescriptor): TabState {
		const state: TabState = {
			tabId: desc.tabId,
			cwd: desc.cwd,
			kind: desc.kind,
			profileName: desc.profileName,
			ready: false,
			streaming: false,
			compacting: false,
			showBlocks: false,
			queue: { steering: [], followUp: [] },
			tasks: [],
			model: "",
			thinkingLevel: "",
			permissionMode: desc.permissionMode,
			items: [],
			tools: new Map(),
			streamBlocks: new Map(),
			streamingToolCalls: new Map(),
			draft: "",
			draftAttachments: [],
			draftFolders: [],
		};
		this.tabs.set(desc.tabId, state);
		this.order.push(desc.tabId);
		this.setActive(desc.tabId);
		this.emit({ type: "tabs" });
		return state;
	}

	removeTab(tabId: string): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		if (tab.sessionId) this.liveSessions.delete(tab.sessionId);
		const closedIndex = this.order.indexOf(tabId);
		this.tabs.delete(tabId);
		this.order = this.order.filter((id) => id !== tabId);
		if (this.activeTabId === tabId) {
			// Activate the tab that sat next to the closed one (right neighbor,
			// falling back to the new last tab) rather than always the last tab.
			this.activeTabId = this.order[Math.min(closedIndex, this.order.length - 1)] ?? "";
		}
		this.emit({ type: "tabs" });
		this.emit({ type: "active" });
	}

	setActive(tabId: string): void {
		if (this.activeTabId === tabId) return;
		this.activeTabId = tabId;
		this.emit({ type: "active" });
	}

	/** A remote tab: attached to a session on another machine. It is created
	 *  here only — main never hears about it, so closing it drops nothing but
	 *  this window's view. */
	addRemoteTab(deviceId: string, deviceName: string, remoteTabId: string): TabState {
		const existing = this.order
			.map((id) => this.tabs.get(id))
			.find((tab) => tab?.remote?.deviceId === deviceId && tab.remote.remoteTabId === remoteTabId);
		if (existing) return existing;
		const state = this.addTab({
			tabId: `remote-${deviceId}-${remoteTabId}-${Date.now().toString(36)}`,
			cwd: "",
			profileName: null,
			// A remote tab runs with the *target's* settings; the dropdown is
			// read-only there, so this value is only a placeholder.
			permissionMode: "auto",
			kind: "remote",
		});
		state.remote = { deviceId, deviceName, remoteTabId };
		return state;
	}

	/** The tab already showing that remote session, if any. */
	remoteTabFor(deviceId: string, remoteTabId: string): TabState | undefined {
		for (const id of this.order) {
			const tab = this.tabs.get(id);
			if (tab?.remote?.deviceId === deviceId && tab.remote.remoteTabId === remoteTabId) return tab;
		}
		return undefined;
	}

	/** Main-pushed LAN snapshot: whole-state, because the pane and the sidebar
	 *  paint the same object (a partial update could show a revoked token). */
	applyRemoteState(state: RemoteStateDTO): void {
		this.remoteState = state;
		// A remote tab mirrors the row the target reports for it: renaming there,
		// or /cd-ing there, has to land here without a re-attach. Nothing local
		// owns those values, so this is a copy, not a merge.
		for (const tab of this.tabs.values()) {
			if (!isRemoteTab(tab)) continue;
			const row = state.devices
				.find((device) => device.deviceId === tab.remote.deviceId)
				?.tabs.find((entry) => entry.remoteTabId === tab.remote.remoteTabId);
			if (!row) continue;
			let metaChanged = false;
			if (row.cwd !== (tab.remote.cwd ?? "")) {
				tab.remote = { ...tab.remote, cwd: row.cwd };
				metaChanged = true;
			}
			if (row.title !== (tab.sessionName ?? "")) {
				tab.sessionName = row.title;
				metaChanged = true;
			}
			// The target's dot is this tab's dot: it is the only machine running.
			if (row.running !== tab.streaming) {
				tab.streaming = row.running;
				metaChanged = true;
			}
			if (metaChanged) {
				this.emit({ type: "meta", tabId: tab.tabId });
				this.emit({ type: "tabs" });
			}
		}
		this.emit({ type: "remote" });
	}

	/** A remote tab's replay (attach): the far transcript, no local session. */
	applyRemoteEnsure(tabId: string, result: EnsureResult): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		tab.ready = true;
		this.setTabMeta(tab, result.meta);
		tab.items = [];
		tab.tools.clear();
		tab.streamBlocks.clear();
		tab.streamingToolCalls.clear();
		for (const message of result.messages) {
			tab.items.push(...messageToItems(message));
		}
		rebuildToolBlocks(tab);
		this.emit({ type: "meta", tabId });
		this.emit({ type: "chat", tabId });
		this.emit({ type: "tabs" }); // label derives from the target's title
	}

	/**
	 * A frame from a remote tab's event stream. Session events go through the
	 * normal reducer; `remote_prompt` is the SSE-only notice that *another*
	 * controller prompted this same tab, and it has no local echo to promote —
	 * so it becomes a plain user row.
	 */
	applyRemoteEvent(tabId: string, event: unknown): void {
		const tab = this.tabs.get(tabId);
		if (!tab?.remote) return;
		const extra = event as { type?: string; text?: string; from?: string };
		if (extra.type === "remote_prompt" && typeof extra.text === "string") {
			tab.items.push({ kind: "user", text: extra.text, ts: Date.now() });
			this.emit({ type: "chat", tabId });
			return;
		}
		this.applyEvent(tabId, event as SanitizedEvent);
	}

	applyEnsure(tab: TabState, result: EnsureResult): void {
		tab.ready = true;
		this.setTabMeta(tab, result.meta);
		// Resume may have restored a different profile (transcript-model
		// inference) — sync the tab badge.
		if (result.profileName !== undefined) tab.profileName = result.profileName;
		for (const message of result.messages) {
			tab.items.push(...messageToItems(message));
		}
		if (result.modelFallbackMessage) {
			tab.items.push({ kind: "notice", text: result.modelFallbackMessage });
		}
		rebuildToolBlocks(tab);
		this.emit({ type: "meta", tabId: tab.tabId });
		this.emit({ type: "chat", tabId: tab.tabId });
		// The label may derive from the first message (a resumed transcript has no
		// session name), so the tab bar has to repaint — otherwise a tab reopened
		// by the packages-changed restart keeps rendering "New session".
		this.emit({ type: "tabs" });
		this.emit({ type: "history" });
	}

	/** A main-pushed session:meta update (no message repaint). */
	applyMeta(tabId: string, meta: SessionMetaDTO): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		this.setTabMeta(tab, meta);
		this.emit({ type: "meta", tabId });
		this.emit({ type: "history" }); // name/persisted changes affect the sidebar
	}

	/** A main-pushed session:tasks update for the pinned todo glance. */
	applyTasks(tabId: string, tasks: TaskDTO[]): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		tab.tasks = tasks;
		this.emit({ type: "tasks", tabId });
	}

	/** Full repaint after a session replacement (clone/fork/cd/rewind). */
	replaceSnapshot(tabId: string, result: EnsureResult): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		this.setTabMeta(tab, result.meta);
		tab.items = [];
		tab.tools.clear();
		tab.streamBlocks.clear();
		tab.streamingToolCalls.clear();
		tab.compacting = false;
		for (const message of result.messages) {
			tab.items.push(...messageToItems(message));
		}
		if (result.modelFallbackMessage) {
			tab.items.push({ kind: "notice", text: result.modelFallbackMessage });
		}
		rebuildToolBlocks(tab);
		this.emit({ type: "meta", tabId });
		this.emit({ type: "chat", tabId });
		this.emit({ type: "tabs" }); // label may derive from the first message
		this.emit({ type: "history" });
	}

	private setTabMeta(tab: TabState, meta: SessionMetaDTO): void {
		if (tab.sessionId && tab.sessionId !== meta.sessionId) this.liveSessions.delete(tab.sessionId);
		// A remote session's id is namespaced (`device:tabId` here), but it is not
		// one of this machine's live sessions — the sidebar's working dot must not
		// claim a history row for it.
		if (meta.kind !== "remote") this.liveSessions.set(meta.sessionId, tab.tabId);
		tab.remote = meta.remote;
		tab.meta = meta;
		tab.sessionId = meta.sessionId;
		tab.sessionName = meta.sessionName;
		tab.model = meta.model;
		tab.thinkingLevel = meta.thinkingLevel;
		tab.cwd = meta.cwd;
		tab.kind = meta.kind;
		tab.permissionMode = meta.permissionMode;
	}

	/** Local notice row (e.g. the /export confirmation): same rendering as the
	 *  SDK-event notices, but produced renderer-side. Backtick spans in `text`
	 *  render as inline code snippets (chat-view renderNoticeItem). */
	addNotice(tabId: string, text: string): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		tab.items.push({ kind: "notice", text, ts: Date.now() });
		this.emit({ type: "chat", tabId });
	}

	/** Optimistic permission-mode update after window.pi.setPermissionMode. */
	applyPermissionMode(tabId: string, mode: PermissionMode): void {
		const tab = this.tabs.get(tabId);
		if (!tab || tab.permissionMode === mode) return;
		tab.permissionMode = mode;
		this.emit({ type: "meta", tabId });
	}

	/** Optimistic echo of the user's sent message (the SDK emits no event for it).
	 *  Returns the transcript index plus the `echoId` used to reconcile the row
	 *  once the main process reports what it did with the send — indexes shift
	 *  when deliveries reorder the transcript, echo ids do not. */
	appendUserItem(tabId: string, text: string, attachments?: string[], queueMode?: "steer" | "followUp"): { index: number; echoId: number } {
		const tab = this.tabs.get(tabId);
		if (!tab) return { index: -1, echoId: -1 };
		const echoId = ++this.echoSeq;
		tab.items.push({
			kind: "user",
			text,
			ts: Date.now(),
			...(attachments && attachments.length > 0 ? { attachments } : {}),
			echoId,
			...(queueMode ? { queued: { mode: queueMode, state: "pending" as const } } : {}),
		});
		this.emit({ type: "chat", tabId });
		this.emit({ type: "tabs" }); // label comes from the first user message
		return { index: tab.items.length - 1, echoId };
	}

	/**
	 *  Reconcile an echo with the main process' report (`session-host.prompt()`).
	 *  While it was "pending" nothing was allowed to call it lost: a send racing
	 *  auto-compaction sits in the host's retry loop for seconds and the SDK queue
	 *  legitimately does not hold it yet. Now that the session has it, enrol the
	 *  echo in queue reconciliation under the text the *queue* carries (slash
	 *  commands arrive expanded, unlike the raw bubble), or retire it as a plain
	 *  message when it never entered a queue at all (it started a run, or an
	 *  extension command handled it). "unknown" (or no result at all: the send
	 *  stalled in the host) means the session deferred it and nothing is known
	 *  beyond "not lost" — enrol it on the raw text and let the queue events settle
	 *  it, the pre-existing reconciliation.
	 */
	resolveEcho(tabId: string, echoId: number, result?: PromptResultDTO): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		const item = tab.items.find((i) => i.kind === "user" && i.echoId === echoId);
		if (item?.kind !== "user" || !item.queued || item.queued.state !== "pending") return;
		if (result && result.disposition !== "queued" && result.disposition !== "unknown") {
			item.queued.state = "delivered";
		} else {
			item.queued.state = "queued";
			if (result?.queuedText) item.queued.matchKey = result.queuedText;
			// The snapshot may predate this enqueue (the queue_update event and the
			// IPC reply are different channels): re-check shortly so a send that
			// really never made it cannot rot as "queued".
			this.scheduleDropCheck(tab);
		}
		this.emit({ type: "chat", tabId });
	}

	/** Drop the echo of a send the session rejected. */
	removeEcho(tabId: string, echoId: number): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		const index = tab.items.findIndex((i) => i.kind === "user" && i.echoId === echoId);
		if (index >= 0) this.removeItemAt(tabId, index);
	}

	removeItemAt(tabId: string, index: number): void {
		const tab = this.tabs.get(tabId);
		if (!tab || index < 0 || index >= tab.items.length) return;
		tab.items.splice(index, 1);
		this.emit({ type: "chat", tabId });
	}

	/** Composer "!" mode: open a live bash block for a run (before invoking). */
	beginBash(tabId: string, requestId: string, command: string, excludeFromContext: boolean): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		tab.items.push({ kind: "bash", requestId, command, output: "", running: true, excludeFromContext, ts: Date.now() });
		this.emit({ type: "chat", tabId });
	}

	/** Settle a bash block once the runBash invoke resolves (result or error). */
	resolveBash(tabId: string, requestId: string, result: BashResultDTO | { error: string }): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		const item = tab.items.find((i) => i.kind === "bash" && i.requestId === requestId);
		if (!item || item.kind !== "bash" || !item.running) return;
		item.running = false;
		if ("error" in result) {
			item.error = result.error;
		} else {
			item.output = capBashOutput(result.output);
			item.exitCode = result.exitCode;
			item.cancelled = result.cancelled;
			item.truncated = result.truncated;
			if (result.fullOutputPath !== undefined) item.fullOutputPath = result.fullOutputPath;
		}
		this.emit({ type: "chat", tabId });
	}

	/** True while a bash block in this tab is still executing. */
	hasRunningBash(tabId: string): boolean {
		const tab = this.tabs.get(tabId);
		return !!tab?.items.some((i) => i.kind === "bash" && i.running);
	}

	/**
	 * A TUI panel arrived (a notice that parsed as a settings block or a
	 * row/status dump, or a select that became a picker): put the card at the
	 * transcript tail, where the panel would have been printed. Re-running the
	 * command that prints it (the extension's own reload trigger) drops the
	 * previous card instead of stacking duplicates and puts the fresh one at the
	 * end, where the user just looked.
	 */
	addPanel(tabId: string, panel: PanelCardDTO): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		const saved: PanelValues = {};
		if (panel.kind === "form") for (const field of panel.fields) saved[field.key] = field.value;
		const item: ChatItem = { kind: "panel", panel, saved, ts: Date.now() };
		// One card per source: re-running the command refreshes its card in place
		// (a picker card is keyed by its own panelId instead, see below).
		tab.items = tab.items.filter(
			(i) => !(i.kind === "panel" && i.panel.source === panel.source && !(panel.kind === "list" && panel.selectable)),
		);
		tab.items.push(item);
		this.emit({ type: "chat", tabId });
	}

	/** Local edit of a panel field (the form is a controlled input). */
	setPanelField(tabId: string, panelId: string, key: string, value: string | boolean): void {
		const item = this.findPanel(tabId, panelId);
		if (!item || item.panel.kind !== "form") return;
		const field = item.panel.fields.find((f) => f.key === key);
		if (!field || field.locked) return;
		field.value = value;
		item.status = undefined;
		item.error = undefined;
		this.emit({ type: "chat", tabId });
	}

	/** Revert the form to the last values read from disk. */
	resetPanel(tabId: string, panelId: string): void {
		const item = this.findPanel(tabId, panelId);
		if (!item || item.panel.kind !== "form") return;
		for (const field of item.panel.fields) {
			const saved = item.saved[field.key];
			if (saved !== undefined) field.value = saved;
		}
		item.status = undefined;
		item.error = undefined;
		this.emit({ type: "chat", tabId });
	}

	/**
	 * Adopt the card the main process rebuilt after a save. The refreshed card is
	 * authoritative (env overrides, file precedence), so it replaces the renderer
	 * draft wholesale rather than patching the fields the user touched.
	 */
	applyPanelResult(
		tabId: string,
		panelId: string,
		result: { panel?: PanelCardDTO; message?: string; error?: string },
	): void {
		const item = this.findPanel(tabId, panelId);
		if (!item) return;
		item.busy = false;
		if (result.error) {
			item.error = result.error;
			item.status = undefined;
			this.emit({ type: "chat", tabId });
			return;
		}
		if (result.panel) {
			item.panel = result.panel;
			item.saved = {};
			if (result.panel.kind === "form") {
				for (const field of result.panel.fields) item.saved[field.key] = field.value;
			}
		}
		item.status = result.message;
		item.error = undefined;
		this.emit({ type: "chat", tabId });
	}

	setPanelBusy(tabId: string, panelId: string, busy: boolean): void {
		const item = this.findPanel(tabId, panelId);
		if (!item) return;
		item.busy = busy;
		item.error = undefined;
		this.emit({ type: "chat", tabId });
	}

	private findPanel(
		tabId: string,
		panelId: string,
	): Extract<ChatItem, { kind: "panel" }> | undefined {
		const tab = this.tabs.get(tabId);
		const item = tab?.items.find((i) => i.kind === "panel" && i.panel.panelId === panelId);
		return item?.kind === "panel" ? item : undefined;
	}

	applyStatus(tabId: string, isStreaming: boolean): void {
		const tab = this.tabs.get(tabId);
		if (!tab || tab.streaming === isStreaming) return;
		tab.streaming = isStreaming;
		if (!isStreaming) {
			tab.streamBlocks.clear();
			tab.streamingToolCalls.clear();
		}
		this.emit({ type: "status", tabId });
		this.emit({ type: "history" }); // working indicators live in the sidebar
	}

	applyEvent(tabId: string, event: SanitizedEvent): void {
		const tab = this.tabs.get(tabId);
		if (!tab) return;
		switch (event.type) {
			case "bash_execution_update": {
				// Live "!" run chunk: append to the block the renderer minted this
				// requestId for (the SDK echoes executeBash's `id` option).
				for (const item of tab.items) {
					if (item.kind === "bash" && item.requestId === event.id && item.running) {
						item.output = capBashOutput(item.output + event.delta);
						this.emit({ type: "chat", tabId });
						break;
					}
				}
				break;
			}

			case "message_start":
				tab.streamBlocks.clear();
				tab.streamingToolCalls.clear();
				this.emit({ type: "stream", tabId });
				break;

			case "message_update":
				this.applyUpdate(tab, event.update);
				this.emit({ type: "stream", tabId });
				break;

			case "message_end": {
				// The SDK echoes user messages back as message_end; the optimistic
				// echo in appendUserItem already shows them, so only assistant and
				// toolResult messages are appended here. A queued echo (steer /
				// follow-up) is promoted to "delivered" and moved to the end of the
				// item list — its true transcript slot, after whatever the agent
				// streamed while the message waited in the queue.
				if (event.message.role !== "user") {
					tab.items.push(...messageToItems(event.message));
				} else {
					this.promoteQueued(tab, event.message);
				}
				if (event.message.role === "toolResult") {
					// The card preview from tool_execution_end is capped (4096); the
					// finalized message carries the full result, so the expanded card
					// can show it — the standalone result row is suppressed for bash.
					const tool = tab.tools.get(event.message.toolCallId ?? "");
					if (tool) {
						tool.status = event.message.isError ? "error" : "done";
						const text = toolResultText(event.message);
						if (text.trim()) tool.resultPreview = capToolResultCard(text);
						if (event.message.diagram) tool.diagram = event.message.diagram;
						if (event.message.image) tool.image = event.message.image;
						if (event.message.textComment) tool.textComment = event.message.textComment;
						if (event.message.diff) tool.diff = event.message.diff;
					}
				}
				this.finalizeStream(tab);
				this.emit({ type: "chat", tabId }); // finalized message must hit the item list
				break;
			}

			case "turn_end":
				break; // message_end already carried the finalized message

			case "tool_execution_start":
				tab.tools.set(event.toolCallId, {
					toolCallId: event.toolCallId,
					name: event.toolName,
					argsPreview: event.argsPreview,
					status: "running",
				});
				this.emit({ type: "chat", tabId });
				break;

			case "tool_execution_update": {
				const tool = tab.tools.get(event.toolCallId);
				if (tool) {
					tool.resultPreview = event.partialResultPreview;
					this.emit({ type: "chat", tabId });
				}
				break;
			}

			case "tool_execution_end": {
				const tool = tab.tools.get(event.toolCallId);
				if (tool) {
					tool.status = event.isError ? "error" : "done";
					tool.resultPreview = event.resultPreview;
					if (event.diagram) tool.diagram = event.diagram;
					if (event.image) tool.image = event.image;
					if (event.textComment) tool.textComment = event.textComment;
					if (event.diff) tool.diff = event.diff;
					this.emit({ type: "chat", tabId });
				}
				break;
			}

			case "compaction_start":
				tab.compacting = true;
				tab.items.push({ kind: "compaction", text: t("store.compacting") });
				this.emit({ type: "chat", tabId });
				this.emit({ type: "meta", tabId });
				break;

			case "compaction_end": {
				tab.compacting = false;
				const after =
					event.estimatedTokensAfter === undefined ? "?" : `~${formatTokens(event.estimatedTokensAfter)}`;
				if (event.aborted) {
					tab.items.push(notice("store.compactionAborted"));
				} else if (event.errorMessage) {
					// The SDK already prefixes "Compaction failed: " on the wire.
					const reason = event.errorMessage.startsWith("Compaction failed: ")
						? event.errorMessage.slice("Compaction failed: ".length)
						: event.errorMessage;
					tab.items.push(notice("store.compactionFailed", { reason }));
				} else {
					tab.items.push(
						typeof event.tokensBefore === "number"
							? notice("store.compacted", { before: formatTokens(event.tokensBefore), after })
							: notice("store.compactedPlain"),
					);
				}
				this.emit({ type: "chat", tabId });
				this.emit({ type: "meta", tabId });
				break;
			}

			case "auto_retry_start":
				tab.items.push(
						notice("store.retrying", {
							attempt: event.attempt,
							max: event.maxAttempts,
							error: event.errorMessage,
						}),
					);
				this.emit({ type: "chat", tabId });
				break;

			case "auto_retry_end":
				if (!event.success) {
					tab.items.push(notice("store.retryFailed", { error: event.finalError ?? t("store.unknownError") }));
					this.emit({ type: "chat", tabId });
				}
				break;

			case "session_info_changed":
				tab.sessionName = event.name;
				this.emit({ type: "meta", tabId });
				this.emit({ type: "history" });
				break;

			case "thinking_level_changed":
				tab.thinkingLevel = event.level;
				this.emit({ type: "meta", tabId });
				break;

			case "queue_update":
				tab.queue = { steering: event.steering, followUp: event.followUp };
				// Delivery removes the message from the queue immediately before
				// its user message_end arrives; an abort/clear removes it with
				// nothing following. Let the delivery chain win the race, then
				// mark any still-"queued" echo whose text left the queue as
				// undelivered.
				this.scheduleDropCheck(tab);
				this.emit({ type: "meta", tabId });
				break;

			case "entry_appended":
				// History sidebar refreshes on this signal.
				this.emit({ type: "history" });
				break;

			case "extension_error":
				tab.items.push(notice("store.extensionError", { message: event.message }));
				this.emit({ type: "chat", tabId });
				break;

			case "agent_start":
			case "turn_start":
				break;

			case "agent_end": {
				// A run ending is the last chance to be honest about pending
				// echoes: delivery drains the SDK queue (queue_update) and claims
				// the echo (message_end) before or at this point. Anything still
				// "queued" that the queue arrays don't hold was lost on the way
				// (rejected, swallowed, or a stalled send) — show it as dropped
				// instead of letting the bubble rot. abort() also clears the
				// queues, so a stopped run reconciles here too.
				let stale = false;
				for (const item of tab.items) {
					if (item.kind === "user" && this.echoIsLost(tab, item)) {
						item.queued!.state = "dropped";
						stale = true;
					}
				}
				if (stale) this.emit({ type: "chat", tabId });
				break;
			}

			case "agent_settled":
				break;
		}
	}

	private applyUpdate(tab: TabState, update: UpdateDTO): void {
		switch (update.type) {
			case "text_start":
				tab.streamBlocks.set(update.contentIndex, { type: "text", text: "" });
				break;
			case "text_delta": {
				const block = tab.streamBlocks.get(update.contentIndex);
				if (block?.type === "text") block.text += update.delta;
				else tab.streamBlocks.set(update.contentIndex, { type: "text", text: update.delta });
				break;
			}
			case "text_end":
				tab.streamBlocks.set(update.contentIndex, { type: "text", text: update.content });
				break;
			case "thinking_start":
				tab.streamBlocks.set(update.contentIndex, { type: "thinking", thinking: "" });
				break;
			case "thinking_delta": {
				const block = tab.streamBlocks.get(update.contentIndex);
				if (block?.type === "thinking") block.thinking += update.delta;
				else tab.streamBlocks.set(update.contentIndex, { type: "thinking", thinking: update.delta });
				break;
			}
			case "thinking_end":
				tab.streamBlocks.set(update.contentIndex, { type: "thinking", thinking: update.content });
				break;
			case "toolcall_start":
				tab.streamingToolCalls.set(update.contentIndex, update.toolCall.id);
				tab.streamBlocks.set(update.contentIndex, {
					type: "toolCall",
					id: update.toolCall.id,
					name: update.toolCall.name,
					arguments: update.toolCall.argumentsPreview,
				});
				break;
			case "toolcall_delta":
				break; // arguments preview already captured at toolcall_start
			case "toolcall_end":
				tab.streamingToolCalls.set(update.contentIndex, update.toolCall.id);
				tab.streamBlocks.set(update.contentIndex, {
					type: "toolCall",
					id: update.toolCall.id,
					name: update.toolCall.name,
					arguments: update.toolCall.argumentsPreview,
				});
				break;
			case "done":
			case "error":
				break; // message_end follows with the finalized message
		}
	}

	/**
	 *  Match an SDK-delivered user message to its optimistic queued echo
	 *  (FIFO; exact text first, then composed-prefix when attachments were
	 *  folded into the prompt) and mark it delivered, moving it to the end
	 *  of the item list — the position it actually entered the transcript
	 *  at. Silent no-op for direct prompts, whose untagged echo is already
	 *  last (and for user messages that arrived outside a desktop send).
	 */
	private promoteQueued(tab: TabState, message: ChatMessageDTO): void {
		if (!message || message.role !== "user") return;
		const delivered = textOfContent(message.content);
		if (!delivered) return;
		let match: ChatItem | undefined;
		for (const item of tab.items) {
			if (item.kind !== "user" || item.queued?.state !== "queued" || !item.text) continue;
			// The queue and the delivery carry the expanded text, so match against it
			// when the send went through a slash command; the prefix rule keeps
			// attachment-composed sends claiming their raw echo.
			const key = item.queued.matchKey ?? item.text;
			if (key === delivered) {
				match = item;
				break;
			}
			if (!match && delivered.startsWith(key)) match = item;
		}
		if (!match) {
			// A delivery can outrun the host's reply (event and IPC reply are different
			// channels): claim a still-pending echo, but only on an exact text match so
			// an unrelated prefix can never steal a send that is mid-retry.
			for (const item of tab.items) {
				if (item.kind !== "user" || item.queued?.state !== "pending" || !item.text) continue;
				if (item.text === delivered) {
					match = item;
					break;
				}
			}
		}
		if (!match || match.kind !== "user" || !match.queued) return;
		match.queued.state = "delivered";
		const idx = tab.items.indexOf(match);
		if (idx !== -1 && idx !== tab.items.length - 1) {
			tab.items.splice(idx, 1);
			tab.items.push(match);
		}
	}

	/** See the queue_update case: settle "queued" echoes that no delivery will claim. */
	private scheduleDropCheck(tab: TabState): void {
		if (tab.dropTimer !== undefined) return;
		tab.dropTimer = setTimeout(() => {
			delete tab.dropTimer;
			if (!this.tabs.has(tab.tabId)) return;
			let changed = false;
			for (const item of tab.items) {
				if (item.kind === "user" && this.echoIsLost(tab, item)) {
					item.queued!.state = "dropped";
					changed = true;
				}
			}
			if (changed) this.emit({ type: "chat", tabId: tab.tabId });
		}, 600);
	}

	/** Whether this echo is still pending in either queue array. The queue carries
	 *  the expanded text (`matchKey`) when the send went through a slash command;
	 *  the prefix fallback keeps attachment-composed sends matched. */
	private queueHolds(tab: TabState, item: Extract<ChatItem, { kind: "user" }>): boolean {
		const raw = item.queued?.matchKey ?? item.text;
		const holds = (list: string[]) => list.some((t) => t === raw || t.startsWith(raw));
		return holds(tab.queue.steering) || holds(tab.queue.followUp);
	}

	/** A "queued" echo the latest queue snapshot no longer holds: it was lost
	 *  (abort/clear) rather than delivered. "pending" echoes are never judged
	 *  here - the main process may still be retrying the send. */
	private echoIsLost(tab: TabState, item: Extract<ChatItem, { kind: "user" }>): boolean {
		return item.queued?.state === "queued" && !this.queueHolds(tab, item);
	}

	private finalizeStream(tab: TabState): void {
		tab.streamBlocks.clear();
		tab.streamingToolCalls.clear();
		this.emit({ type: "stream", tabId: tab.tabId });
	}

	/** "<cwd folder name> - <session title>"; title is the session name or the first
	 *  user message. A cowork tab has no project folder, so it gets no folder
	 *  prefix — the scratch workspace's name is a timestamp, not a label. */
	tabLabel(tab: TabState): string {
		let title = t("store.newSession");
		if (tab.sessionName) {
			title = tab.sessionName;
		} else {
			const first = tab.items.find((item) => item.kind === "user");
			if (first && first.kind === "user") {
				const text = first.text.replace(/\s+/g, " ").trim();
				if (text) title = text.length > 32 ? `${text.slice(0, 32)}…` : text;
			}
		}
		if (tab.kind === "cowork") return title;
		const folder = tab.cwd ? tab.cwd.replace(/[/\\]+$/, "").split(/[/\\]/).filter(Boolean).pop() : undefined;
		return folder ? `${folder} - ${title}` : title;
	}
}

export const store = new Store();
