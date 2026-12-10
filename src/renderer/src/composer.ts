/**
 * Composer: a fixed 3-line chat box (overflow scrolls inside) whose bottom
 * strip carries the buttons — paperclip file picker with pending-attachment
 * chips, the "⋯" session-actions menu (rename/clone/cd/fork/rewind/export,
 * plus /init), the external-editor ✎ and the transcript-search magnifier on
 * the left, the round Send/Stop button on the
 * right (Enter to send, Shift+Enter newline, Esc stops while streaming).
 * Files also arrive by drag & drop onto the box and by pasting images (and
 * copied files) into the textarea; pathless payloads (clipboard images,
 * browser drags) are persisted via `attachment:save` and attach by path.
 * An "@"-triggered file/folder picker menu rooted at the active tab's cwd
 * inserts an inline @path reference *and* adds an attachment chip; the same
 * picker opens for the path argument of "/export" and "/cd" (a bare path, no
 * chip — see findSlashPathArg); a
 * "/" at the start of any word opens the slash-command menu (extension commands, prompt
 * templates and skills — the session-executable set — plus the "/compact"
 * builtin, which submit() intercepts like the pi TUI and never sends).
 * With the menus closed, ArrowUp at the start of the draft walks back through
 * the tab's sent prompts (its own transcript, so a resumed session is the
 * whole history) and ArrowDown walks forward, restoring the stashed draft once
 * past the newest — readline-style recall of prompt *text* only; attachment
 * chips are never touched.
 *
 * A single status strip above the box merges the session capabilities
 * (model and thinking pickers, skills popover, manual compact/abort) with
 * the live state: steer/queue status, the last exchange's token usage and
 * cost, and the context gauge. The permission-mode dropdown (bypass / accept
 * edits / plan mode; Shift+Tab cycles forward) sits in the box's bottom strip.
 * The chatbox + strip are per-tab: drafts and attachments are parked on
 * the TabState and restored on tab switch.
 */

import { isImagePath, MAX_ATTACHMENTS } from "../../shared/attachments.ts";
import type {
	ChatMessageDTO,
	CommandDTO,
	DirEntryDTO,
	ListDirResultDTO,
	ModelRefDTO,
	PermissionMode,
	ProfilesDataDTO,
	SkillDTO,
} from "../../shared/ipc-types.ts";
import type { Dialogs } from "./dialogs.ts";
import { icon } from "./icons.ts";
import { thumbSrc } from "./image-thumb.ts";
import { formatTokens, store, type TabState } from "./store.ts";
import { searchSvg } from "./message-search.ts";

/** How far back from the caret to look for the "@" trigger. */
const MAX_AT_TOKEN = 256;

/** Renderer-side guard, kept in sync with the main-process inbox cap. */
const MAX_DND_SAVE_BYTES = 25 * 1024 * 1024;

/** Shift+Tab cycles forward through this order (the SDK's canonical order). */
export const PERMISSION_ORDER: PermissionMode[] = ["bypass", "acceptEdits", "auto", "plan"];
/** Right-hand hints for the thinking menu, keyed by the SDK's level ids. */
const THINKING_HINTS: Record<string, string> = {
	off: "no reasoning",
	minimal: "lightest",
	low: "light",
	medium: "balanced",
	high: "slower",
};

/** Row glyph per model family: fast Haiku gets the ⚡, OpenAI-style ids a
 *  cube, reasoning Claude models the spark. */
function modelGlyph(model: string): string {
	const id = model.toLowerCase();
	if (id.includes("haiku") || id.includes("mini")) return "bolt";
	if (id.startsWith("gpt") || id.includes("codex") || id.startsWith("o1") || id.startsWith("o3")) return "cube";
	return "sparkle";
}

export const PERMISSION_UI: Record<PermissionMode, { chip: string; hint: string }> = {
	// Plain text glyphs — ⚡ and ⏸ would render as fixed-color emoji and
	// ignore the chip's CSS tint.
	bypass: { chip: "» bypass", hint: "every tool runs without asking" },
	acceptEdits: { chip: "✓ accept edits", hint: "file edits run freely; shell and other tools ask first" },
	auto: { chip: "◎ auto", hint: "in-project reads and edits run unattended; everything else is judged by the model" },
	plan: { chip: "∥ plan mode", hint: "read-only research; changes are blocked" },
};

function basename(path: string): string {
	const parts = path.split(/[/\\]/);
	return parts[parts.length - 1] || path;
}

function fileToDataUrl(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

/** "provider/model-id" → "model-id" for the toolbar chip (full ref stays in the title). */
function shortModel(ref: string): string {
	const slash = ref.indexOf("/");
	return slash < 0 ? ref : ref.slice(slash + 1);
}

function paperclipSvg(): SVGSVGElement {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", "16");
	svg.setAttribute("height", "16");
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "2");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	const path = document.createElementNS(ns, "path");
	path.setAttribute("d", "m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48");
	svg.append(path);
	return svg;
}

/** The "@" mention under the caret, if any. */
function findAtToken(value: string, caret: number): { atStart: number; raw: string } | null {
	const start = Math.max(0, caret - MAX_AT_TOKEN);
	for (let i = caret - 1; i >= start; i--) {
		const ch = value[i];
		if (ch === "\n" || ch === "\r") return null;
		if (ch !== "@") continue;
		const before = i === 0 ? "" : value[i - 1];
		// "foo@bar" is an email, not a mention — keep scanning left.
		if (before && !/\s/.test(before)) continue;
		const raw = value.slice(i + 1, caret);
		// Spaces are legal inside a mention — real paths contain them
		// ("@My Documents/Fi"). Prose ("hi @bob there") and the text after an
		// inserted "@path " completion are filtered downstream: updateAtMenu
		// rejects tokens continuing a recorded insertion, and applyListing
		// drops unmatched whitespace filters before the menu ever paints.
		return { atStart: i, raw };
	}
	return null;
}

/** A "/" command token at the caret — the word under the caret may sit
 *  anywhere in the prompt ("please run /compact now"), not just at a line
 *  start; any word beginning with "/" opens the menu. */
function findSlashToken(value: string, caret: number): { slashStart: number; raw: string } | null {
	let i = caret;
	while (i > 0 && !/\s/.test(value[i - 1] ?? "")) i--;
	const token = value.slice(i, caret);
	return token.startsWith("/") ? { slashStart: i, raw: token } : null;
}

/** Slash commands whose argument is a filesystem path, completed by the same
 *  picker as "@" (cwd-rooted, "~/" for home, "../" traversal — plus absolute
 *  paths, which mention mode rejects). `dirsOnly` narrows "/cd" to
 *  directories: a file can never be its argument. */
const SLASH_PATH_ARG: Record<string, { dirsOnly: boolean }> = {
	export: { dirsOnly: false },
	cd: { dirsOnly: true },
};

/** Detect a path-argument token: the (trimmed) draft starts with a
 *  path-taking slash command followed by a space, and the caret sits in the
 *  argument after it. The argument may contain spaces (spaced paths), like
 *  the "@" token. */
function findSlashPathArg(value: string, caret: number): { argStart: number; raw: string; dirsOnly: boolean } | null {
	const lead = value.length - value.trimStart().length;
	const m = /^\/(\w+)/.exec(value.slice(lead, caret));
	if (!m) return null;
	const spec = SLASH_PATH_ARG[m[1]!];
	if (!spec) return null;
	const cmdEnd = lead + m[0].length;
	// The command word must be complete — a space/tab (not a newline: submit
	// intercepts only "<cmd> <arg>" on one line) separates it from the arg.
	if (cmdEnd >= value.length || !/[^\S\n]/.test(value[cmdEnd]!)) return null;
	if (caret <= cmdEnd) return null;
	let argStart = cmdEnd;
	while (argStart < caret && /[^\S\n]/.test(value[argStart]!)) argStart++;
	const raw = value.slice(argStart, caret);
	if (raw.includes("\n") || raw.length > MAX_AT_TOKEN) return null;
	return { argStart, raw, dirsOnly: spec.dirsOnly };
}

/** Session capabilities the composer's ⋯ menu exposes; wired to IPC in main.ts. */
export interface TabActions {
	rename(tab: TabState): void;
	clone(tab: TabState): void;
	changeFolder(tab: TabState): void;
	forkMessage(tab: TabState): void;
	rewind(tab: TabState): void;
	/** Write this tab's session as a shareable `.roam` archive (TUI /export).
	 *  `outputPath` = the command's own argument ("" / undefined → save dialog). */
	exportSession(tab: TabState, outputPath?: string): void;
	createAgentsMd(tab: TabState): void;
	/** Open the in-session message search bar (⌘F, rendered Ctrl+F on Windows). */
	search(tab: TabState): void;
}

interface AtState {
	/** Index of the token start (the "@", or the first argument character) in the textarea value. */
	atStart: number;
	/** "mention" = the "@" attach picker (splices "@path", adds a chip);
	 *  "pathArg" = the argument of a path-taking slash command ("/export …",
	 *  "/cd …") — same picker, splices a bare path, never adds a chip. */
	mode: "mention" | "pathArg";
	/** "/cd" completes directories only — a file can never be its argument. */
	dirsOnly: boolean;
	/** Token text up to and including the last "/" — the dir to list ("" = cwd). */
	dir: string;
	/** Token text after the last "/" — prefix filter on entry names. */
	filter: string;
	entries: DirEntryDTO[];
	truncated: boolean;
	loading: boolean;
	active: number;
}

export class Composer {
	private textarea: HTMLTextAreaElement;
	private root: HTMLElement;
	private box: HTMLElement;
	private button: HTMLButtonElement;
	private attachButton: HTMLButtonElement;
	private sessionMenuBtn: HTMLButtonElement;
	private editorBtn: HTMLButtonElement;
	private searchBtn: HTMLButtonElement;
	private actions: TabActions | null = null;
	private attachmentsRow: HTMLElement;
	private atMenu: HTMLElement;
	private slashMenu: HTMLElement;
	private attachments: string[] = [];
	/** Folder-ness is only known when picked from the @-menu (drives 📁 chips). */
	private folderPaths = new Set<string>();
	private at: AtState | null = null;
	private atCache = new Map<string, ListDirResultDTO>();
	/** Guards against stale async listings after the token or dir moved on. */
	private atRequest = 0;
	/** Skip one re-evaluation after programmatically inserting an inline path. */
	private suppressAtNext = false;
	/** Inline mentions the @-menu already inserted ("@path " with the trailing
	 *  space). A caret past one of these is prose, not a live mention —
	 *  rejected synchronously so the menu never flashes while typing on. */
	private completedAt: string[] = [];
	/** Active "/" token state (null = menu closed). */
	private slash: { slashStart: number; filter: string; entries: CommandDTO[]; active: number } | null = null;
	/** Commands per tab (fetched lazily; cleared on tab switch — commands are cwd/extension dependent). */
	private slashCache = new Map<string, CommandDTO[]>();
	private slashRequest = 0;
	/** TUI-builtin parity: "/compact" and "/export" are intercepted at submit
	 *  and never reach session.prompt(), so they are merged into the menu
	 *  client-side (the SDK only lists the commands prompt() can execute). */
	private static readonly BUILTIN_SLASH: CommandDTO[] = [
		{ name: "compact", description: "Compact the context now (optional focus instructions)", source: "builtin" },
		{ name: "export", description: "Export the session as a shareable .roam file (optional path)", source: "builtin" },
	];
	private lastTabId: string | null = null;
	// Prompt-history recall (ArrowUp/ArrowDown in an empty or caret-at-start box).
	/** Recalled prompts, oldest first, rebuilt when the transcript changes. */
	private history: string[] = [];
	/** Transcript identity the cache was built from (tab id + item count). */
	private historyKey = "";
	/** Index into `history` while walking, or `history.length` = the live draft. */
	private historyIndex: number | null = null;
	/** Draft parked when a walk started, restored past the newest entry. */
	private historyStash = "";
	private onSend: (text: string, attachments: string[], mode?: "steer" | "followUp") => void;
	private dialogs: Dialogs;
	// status widgets (built in the constructor / buildMeta)
	private modelBtn!: HTMLButtonElement;
	private thinkingBtn!: HTMLButtonElement;
	private skillsBtn!: HTMLButtonElement;
	private compactBtn!: HTMLButtonElement;
	private blocksBtn!: HTMLButtonElement;
	private ctxChip!: HTMLElement;
	private ctxGauge!: HTMLElement;
	private ctxFill!: HTMLElement;
	private ctxLabel!: HTMLElement;
	private queueChip!: HTMLButtonElement;
	private queueClearBtn!: HTMLButtonElement;
	private queueRow!: HTMLElement;
	// Steer ⇄ Queue switch, visible only while a turn is running.
	private deliverEl!: HTMLElement;
	private deliverButtons: HTMLButtonElement[] = [];
	private usageChip!: HTMLElement;
	// permission-mode chip in the chat box's bottom strip (constructor)
	private permissionBtn!: HTMLButtonElement;
	// TUI parity: mid-run input steers (delivered at the next turn boundary).
	// Follow-up waits for the whole run to settle — wrong default behind long
	// tool loops; the chip toggles it for the rare ask-when-done case.
	private sendMode: "steer" | "followUp" = "steer";
	private skillsPopover: HTMLElement | null = null;
	private closeSkillsPopover: (() => void) | null = null;
	/** The one open chip menu (model / thinking) — the skills popover's sibling. */
	private chipMenu: HTMLElement | null = null;
	private closeChipMenuFn: (() => void) | null = null;
	/** Session profile moved out of the tab pill: the chip is the tab's profile. */
	private profileBtn!: HTMLButtonElement;
	private profiles: ProfilesDataDTO = { profiles: {} };
	private onProfilePick: ((tab: TabState, profileName: string) => void) | null = null;

	constructor(root: HTMLElement, onSend: (text: string, attachments: string[], mode?: "steer" | "followUp") => void, dialogs: Dialogs) {
		this.onSend = onSend;
		this.dialogs = dialogs;
		this.textarea = document.createElement("textarea");
		this.textarea.className = "composer-input";
		this.textarea.placeholder = "Message pi… (Enter to send, Shift+Enter for newline, ! runs a command)";
		this.textarea.title = "Enter to send · Shift+Enter for newline · ↑/↓ recall your earlier prompts · ! runs a shell command (Esc cancels it) · ⌥⌘C to jump here";
		// Fixed 3-line box; overflow scrolls inside the textarea (no autosize).
		this.textarea.rows = 3;

		this.attachButton = document.createElement("button");
		this.attachButton.className = "composer-attach";
		this.attachButton.title = "Attach files or folders";
		this.attachButton.append(paperclipSvg());

		this.sessionMenuBtn = document.createElement("button");
		this.sessionMenuBtn.className = "composer-attach composer-session-menu";
		this.sessionMenuBtn.textContent = "⋯";
		this.sessionMenuBtn.title = "Session actions";
		this.sessionMenuBtn.addEventListener("click", () => this.openSessionMenu(this.sessionMenuBtn));

		this.editorBtn = document.createElement("button");
		this.editorBtn.className = "composer-attach composer-editor-btn";
		this.editorBtn.textContent = "✎";
		this.editorBtn.title = "Open the draft in the external editor (⌘⌥E · pick it under Settings → Editors)";
		this.editorBtn.addEventListener("click", () => void this.editExternally());

		// Transcript search lives in the chat pane, but its trigger sits with the
		// rest of the strip chrome so the row reads as one button set.
		this.searchBtn = document.createElement("button");
		this.searchBtn.className = "composer-attach composer-search-btn";
		// Authored in glyph form only: tooltip.ts re-renders it as "Ctrl+F" on
		// Windows/Linux, so the PC spelling must not be written out here too.
		this.searchBtn.title = "Search messages in this session (⌘F)";
		this.searchBtn.append(searchSvg());
		this.searchBtn.addEventListener("click", () => {
			const tab = store.active;
			if (!tab) return;
			this.actions?.search(tab);
		});

		this.button = document.createElement("button");
		this.button.className = "composer-send";
		this.button.textContent = "Send";

		// Agent work-block visibility: thinking blocks and all tool activity.
		// Hidden blocks are replaced by a "Running…" spinner while a turn streams.
		this.blocksBtn = document.createElement("button");
		this.blocksBtn.className = "composer-icon-btn blocks-btn";
		// The prototype's stacked-diamonds glyph: the work-block layer stack.
		// Same 16px optical size as the attach/pencil/search glyphs beside it.
		this.blocksBtn.append(icon("layers"));
		this.blocksBtn.title = "Show or hide the agent's work blocks (thinking and tool activity) in the chat";
		this.blocksBtn.setAttribute("aria-label", "Toggle work blocks");
		this.blocksBtn.addEventListener("click", () => this.toggleBlocks());

		// Steer ⇄ Queue: the delivery mode for the NEXT message while a turn runs.
		// Idle turns have no choice to make, so the switch is hidden then and a
		// plain ⏎ just sends.
		this.deliverEl = document.createElement("div");
		this.deliverEl.className = "deliver";
		this.deliverEl.setAttribute("role", "radiogroup");
		this.deliverEl.setAttribute("aria-label", "Delivery mode while the agent is working");
		this.deliverEl.hidden = true;
		for (const mode of ["steer", "followUp"] as const) {
			const item = document.createElement("button");
			item.className = "deliver-item";
			item.dataset.mode = mode === "steer" ? "steer" : "queue";
			item.setAttribute("role", "radio");
			item.setAttribute("aria-checked", mode === "steer" ? "true" : "false");
			item.textContent = mode === "steer" ? "Steer" : "Queue";
			item.title =
				mode === "steer"
					? "Steer — the agent reads this at its next step"
					: "Queue — delivered when this turn ends";
			item.addEventListener("click", () => this.setSendMode(mode));
			this.deliverButtons.push(item);
			this.deliverEl.append(item);
		}

		// Pending-message status: shows the mode for the next message and the
		// number still queued; the ✕ drops them. Lives in the queue row above the
		// box, not in either band — it reports the turn in flight, not the draft.
		this.queueChip = this.chipButton("⇢", "Queue status", () => {
			this.setSendMode(this.sendMode === "steer" ? "followUp" : "steer");
		});
		this.queueChip.hidden = true;
		this.queueClearBtn = this.chipButton("✕", "Drop all queued messages", () => {
			const tabId = store.activeTabId;
			if (tabId) void window.pi.clearQueue(tabId).catch((err) => this.showError(err));
		});
		this.queueClearBtn.hidden = true;

		this.attachmentsRow = document.createElement("div");
		this.attachmentsRow.className = "composer-attachments";
		this.attachmentsRow.hidden = true;

		this.atMenu = document.createElement("div");
		this.atMenu.className = "at-menu";
		this.atMenu.hidden = true;
		// Rows act on click, but the textarea must keep focus/caret.
		this.atMenu.addEventListener("mousedown", (e) => e.preventDefault());

		this.slashMenu = document.createElement("div");
		this.slashMenu.className = "at-menu slash-menu";
		this.slashMenu.hidden = true;
		this.slashMenu.addEventListener("mousedown", (e) => e.preventDefault());

		this.attachButton.addEventListener("click", () => void this.pickFiles());
		this.textarea.addEventListener("keydown", (e) => {
			if (e.isComposing) return;
			if (this.handleSlashKeydown(e)) return;
			if (this.handleAtKeydown(e)) return;
			if (this.handleHistoryKeydown(e)) return;
			if (e.key === "Escape" && store.active?.streaming) {
				e.preventDefault();
				void window.pi.abort(store.activeTabId);
				return;
			}
			if (e.key === "Escape" && store.activeTabId && store.hasRunningBash(store.activeTabId)) {
				e.preventDefault();
				void window.pi.abortBash(store.activeTabId).catch(() => {});
				return;
			}
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				this.submit();
			}
		});
		this.textarea.addEventListener("input", () => {
			this.updateAtMenu();
			this.updateSlashMenu();
		});
		// Caret moves (click / arrows) do not fire input; the token must follow it.
		this.textarea.addEventListener("click", () => {
			this.updateAtMenu();
			this.updateSlashMenu();
		});
		this.textarea.addEventListener("keyup", (e) => {
			if (e.key.startsWith("Arrow")) {
				this.updateAtMenu();
				this.updateSlashMenu();
			}
		});
		this.button.addEventListener("click", () => {
			if (store.active?.streaming) {
				const tabId = store.activeTabId;
				void window.pi.abort(tabId);
			} else {
				this.submit();
			}
		});

		// Permission-mode dropdown: first chip of the meta band, left of the
		// capability chips; Shift+Tab cycles forward.
		this.permissionBtn = document.createElement("button");
		this.permissionBtn.className = "permission-btn";
		this.permissionBtn.addEventListener("click", () => this.openPermissionMenu(this.permissionBtn));
		// One rounded chat box with TWO bands inside it:
		//   meta   — what this session IS (permission · model · thinking · skills …
		//            context), quiet and secondary;
		//   actions — what you can DO (blocks · attach · editor · search · ⋯ …
		//            [Steer|Queue] · send).
		// One width-constrained row cannot hold both sets plus Send: at the ~820px
		// dock width the send disc escaped the rounded corner. Splitting the bands
		// keeps the send cluster in the bottom-right corner at every width while
		// costing roughly the same height as the old toolbar-above-the-box layout.
		const meta = this.buildMeta();
		const actions = document.createElement("div");
		actions.className = "composer-actions";
		const actionSpacer = document.createElement("span");
		actionSpacer.className = "toolbar-spacer";
		actions.append(
			this.blocksBtn,
			this.attachButton,
			this.editorBtn,
			this.searchBtn,
			this.sessionMenuBtn,
			actionSpacer,
			this.deliverEl,
			this.button,
		);
		const box = document.createElement("div");
		box.className = "composer-box";
		box.append(this.textarea, meta, actions);
		this.box = box;
		this.root = root;
		// Queue status sits ABOVE the box, not in either band: it reports pending
		// messages, which belong to the turn in flight rather than to the draft.
		this.queueRow = document.createElement("div");
		this.queueRow.className = "composer-queue-row";
		this.queueRow.hidden = true;
		this.queueRow.append(this.queueChip, this.queueClearBtn);
		root.append(this.attachmentsRow, this.atMenu, this.slashMenu, this.queueRow, box);
		this.wireDropAndPaste();
		window.addEventListener("keydown", (e) => {
			if (e.key !== "Tab" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
			// Reverse-tab stays functional inside the extension dialogs' modals.
			if (document.querySelector(".dialog-overlay") || !store.active) return;
			e.preventDefault();
			this.cyclePermissionMode();
		});
	}

	// ------------------------------------------------------------------
	// Capability toolbar (model / thinking / skills / compact / context %)
	// ------------------------------------------------------------------

	private chipButton(text: string, title: string, onClick: () => void): HTMLButtonElement {
		const btn = document.createElement("button");
		btn.className = "composer-chip";
		btn.textContent = text;
		btn.title = title;
		btn.addEventListener("click", () => onClick());
		return btn;
	}

	private buildMeta(): HTMLElement {
		const bar = document.createElement("div");
		bar.className = "composer-meta";
		this.modelBtn = this.chipButton("◈ Model", "Pick the session model", () => void this.pickModel().catch((err) => this.showError(err)));
		this.thinkingBtn = this.chipButton("✦ Thinking", "Pick the thinking level", () => this.pickThinking());
		const sep = document.createElement("span");
		sep.className = "toolbar-sep";
		const spacer = document.createElement("span");
		spacer.className = "toolbar-spacer";
		this.skillsBtn = this.chipButton("⌘ Skills", "Insert a /skill invocation", () => this.toggleSkills());
		this.skillsBtn.classList.add("chip-skills");
		// Compact is a slash command (`/compact`); keeping a dedicated chip in the
		// quiet band would give a rare one-shot action the same weight as the model.
		this.compactBtn = this.chipButton("⤓ Compact", "Compact the context now", () => void this.onCompact().catch((err) => this.showError(err)));
		this.compactBtn.hidden = true;
		this.profileBtn = this.chipButton("● profile", "Session profile — click to switch this tab's profile", () => this.pickProfile());
		this.profileBtn.classList.add("chip-profile");
		bar.append(this.profileBtn, this.permissionBtn, sep, this.modelBtn, this.thinkingBtn, this.skillsBtn, spacer);
		// Last-exchange usage: in / cache-read / output tokens + cost.
		this.usageChip = document.createElement("span");
		this.usageChip.className = "composer-chip composer-chip-static usage-chip";
		this.usageChip.hidden = true;
		// Context gauge: mini fill bar + percent, right-aligned.
		this.ctxChip = document.createElement("span");
		this.ctxChip.className = "composer-chip composer-chip-static";
		this.ctxGauge = document.createElement("span");
		this.ctxGauge.className = "ctx-gauge";
		this.ctxFill = document.createElement("span");
		this.ctxFill.className = "ctx-gauge-fill";
		this.ctxGauge.append(this.ctxFill);
		this.ctxLabel = document.createElement("span");
		this.ctxLabel.textContent = "—";
		this.ctxChip.append(this.ctxGauge, this.ctxLabel);
		bar.append(this.usageChip, this.ctxChip);
		return bar;
	}

	setActions(actions: TabActions): void {
		this.actions = actions;
	}

	/** Profile list for the composer's profile chip (main pushes it on change). */
	setProfiles(data: ProfilesDataDTO): void {
		this.profiles = data;
		this.sync();
	}

	onPickProfile(handler: (tab: TabState, profileName: string) => void): void {
		this.onProfilePick = handler;
	}

	private pickProfile(): void {
		const tab = store.active;
		if (!tab) return;
		const menu = this.openChipMenu(this.profileBtn, 236);
		const rows: HTMLElement[] = [this.chipHead("Session profile")];
		const names = Object.keys(this.profiles.profiles ?? {}).sort((a, b) => a.localeCompare(b));
		for (const name of names) {
			rows.push(
				this.chipRow({
					iconName: "bot",
					label: name,
					checked: name === tab.profileName,
					run: () => {
						this.closeChipMenu();
						this.onProfilePick?.(tab, name);
					},
				}),
			);
		}
		if (names.length === 0) rows.push(this.chipLabel("No profiles configured."));
		menu.replaceChildren(...rows);
	}

	/** Session-actions menu, anchored upward (the composer sits at the bottom). */
	private openSessionMenu(anchor: HTMLElement): void {
		document.querySelector(".profile-menu")?.remove();
		const tab = store.active;
		if (!tab || !this.actions) return;
		const actions = this.actions;
		const menu = document.createElement("div");
		menu.className = "profile-menu";
		const persisted = tab.meta?.persisted === true;
		const item = (text: string, run: () => void, opts: { disabled?: boolean; title?: string } = {}) => {
			const row = document.createElement("div");
			row.className = "profile-menu-item";
			if (opts.disabled) row.classList.add("profile-menu-disabled");
			row.textContent = text;
			if (opts.title) row.title = opts.title;
			if (!opts.disabled) {
				row.addEventListener("click", () => {
					menu.remove();
					run();
				});
			}
			menu.append(row);
		};
		item("Rename session…", () => actions.rename(tab));
		item("Clone (branch copy, same history)", () => actions.clone(tab), {
			disabled: !persisted,
			title: persisted ? "New transcript file with the full history" : "Available after the first assistant reply",
		});
		item("Change folder… (/cd)", () => actions.changeFolder(tab));
		item("Fork from message…", () => actions.forkMessage(tab));
		item("Rewind to message…", () => actions.rewind(tab));
		item("Export session… (/export)", () => actions.exportSession(tab), {
			disabled: !persisted,
			title: persisted ? "Save this session as a .roam share file" : "Available after the first assistant reply",
		});
		const sepRow = document.createElement("div");
		sepRow.className = "profile-menu-sep";
		menu.append(sepRow);
		item("Create/improve AGENTS.md (/init)", () => actions.createAgentsMd(tab));
		const rect = anchor.getBoundingClientRect();
		menu.style.left = `${Math.min(rect.left, window.innerWidth - 280)}px`;
		menu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
		document.body.append(menu);
		const dismiss = (e: MouseEvent) => {
			if (!menu.contains(e.target as Node)) {
				menu.remove();
				document.removeEventListener("mousedown", dismiss);
			}
		};
		document.addEventListener("mousedown", dismiss);
	}

	/** Permission-mode menu, anchored upward like the session menu. */
	private openPermissionMenu(anchor: HTMLElement): void {
		document.querySelector(".profile-menu")?.remove();
		const tab = store.active;
		if (!tab) return;
		const menu = document.createElement("div");
		menu.className = "profile-menu";
		for (const mode of PERMISSION_ORDER) {
			const ui = PERMISSION_UI[mode];
			const row = document.createElement("div");
			row.className = "profile-menu-item";
			row.textContent = ui.chip;
			row.title = `${ui.hint} (Switch: Shift+Tab; in chat: /permissions ${mode === "acceptEdits" ? "accept-edits" : mode})`;
			if (mode === tab.permissionMode) row.classList.add("profile-menu-checked");
			row.addEventListener("click", () => {
				menu.remove();
				this.applyPermissionMode(mode);
			});
			menu.append(row);
		}
		const rect = anchor.getBoundingClientRect();
		menu.style.left = `${Math.min(rect.left, window.innerWidth - 280)}px`;
		menu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
		document.body.append(menu);
		const dismiss = (e: MouseEvent) => {
			if (!menu.contains(e.target as Node)) {
				menu.remove();
				document.removeEventListener("mousedown", dismiss);
			}
		};
		document.addEventListener("mousedown", dismiss);
	}

	private applyPermissionMode(mode: PermissionMode): void {
		const tab = store.active;
		if (!tab) return;
		void window.pi
			.setPermissionMode(tab.tabId, mode)
			.then((applied) => store.applyPermissionMode(tab.tabId, applied))
			.catch((err) => this.showError(err));
	}

	private cyclePermissionMode(): void {
		const tab = store.active;
		if (!tab) return;
		const index = Math.max(0, PERMISSION_ORDER.indexOf(tab.permissionMode));
		const next = PERMISSION_ORDER[(index + 1) % PERMISSION_ORDER.length];
		if (next) this.applyPermissionMode(next);
	}

	private showError(err: unknown): void {
		this.dialogs.notify(`Error: ${String((err as Error).message ?? err)}`, "error");
	}

	/**
	 * Model / thinking pickers, drawn as the composer's own popover menus
	 * (head caption, rows with a glyph, a right-hand hint and a ✓ on the
	 * current value) rather than a centered dialog — same lifetime rules as
	 * the skills popover: one open at a time, dismissed outside or by Escape.
	 */
	private openChipMenu(anchor: HTMLElement, width: number): HTMLElement {
		this.closeChipMenu();
		const menu = document.createElement("div");
		menu.className = "chip-pop";
		menu.style.minWidth = `${width}px`;
		const rect = anchor.getBoundingClientRect();
		const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
		menu.style.left = `${left}px`;
		menu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
		document.body.append(menu);
		const dismiss = (e: MouseEvent): void => {
			if (!menu.contains(e.target as Node)) this.closeChipMenu();
		};
		const escape = (e: KeyboardEvent): void => {
			if (e.key === "Escape") this.closeChipMenu();
		};
		document.addEventListener("mousedown", dismiss);
		document.addEventListener("keydown", escape);
		this.chipMenu = menu;
		this.closeChipMenuFn = () => {
			document.removeEventListener("mousedown", dismiss);
			document.removeEventListener("keydown", escape);
			menu.remove();
			this.chipMenu = null;
			this.closeChipMenuFn = null;
		};
		return menu;
	}

	private closeChipMenu(): void {
		this.closeChipMenuFn?.();
	}

	private chipHead(text: string): HTMLElement {
		const head = document.createElement("div");
		head.className = "cp-head";
		head.textContent = text;
		return head;
	}

	private chipLabel(text: string): HTMLElement {
		const label = document.createElement("div");
		label.className = "cp-label";
		label.textContent = text;
		return label;
	}

	private chipRow(opts: {
		iconName?: string;
		label: string;
		hint?: string;
		checked?: boolean;
		disabled?: boolean;
		title?: string;
		run?: () => void;
	}): HTMLButtonElement {
		const row = document.createElement("button");
		row.type = "button";
		row.className = "cp-row";
		if (opts.title) row.title = opts.title;
		if (opts.checked) {
			row.classList.add("cp-row-on");
			row.setAttribute("aria-checked", "true");
		}
		if (opts.iconName) row.append(icon(opts.iconName, "sm"));
		const name = document.createElement("span");
		name.className = "cp-name";
		name.textContent = opts.label;
		row.append(name);
		if (opts.hint) {
			const hint = document.createElement("span");
			hint.className = "cp-hint";
			hint.textContent = opts.hint;
			row.append(hint);
		}
		if (opts.checked) row.append(icon("check", "sm", "cp-check"));
		if (opts.disabled) row.disabled = true;
		else if (opts.run) row.addEventListener("click", opts.run);
		return row;
	}

	private chipSeparator(): HTMLElement {
		const sep = document.createElement("div");
		sep.className = "cp-sep";
		return sep;
	}

	private async pickModel(): Promise<void> {
		const tab = store.active;
		if (!tab) return;
		const menu = this.openChipMenu(this.modelBtn, 288);
		const loading = this.chipLabel("Loading models…");
		menu.append(this.chipHead("Available models"), loading);
		let models: ModelRefDTO[];
		try {
			models = await window.pi.listModels(tab.tabId);
		} catch (err) {
			this.showError(err);
			this.closeChipMenu();
			return;
		}
		// The menu may have been dismissed while the SDK was answering.
		if (this.chipMenu !== menu) return;
		const rows: HTMLElement[] = [this.chipHead("Available models")];
		let provider = "";
		for (const model of models) {
			// Refs are "<provider>/<model>"; the provider is the group caption,
			// the bare model id the row — as the TUI lists them.
			const slash = model.ref.indexOf("/");
			const group = slash > 0 ? model.ref.slice(0, slash) : "";
			const id = slash > 0 ? model.ref.slice(slash + 1) : model.ref;
			if (group && group !== provider) {
				rows.push(this.chipLabel(group));
				provider = group;
			}
			rows.push(
				this.chipRow({
					iconName: modelGlyph(id),
					label: id,
					hint: model.available === false ? "unavailable" : model.current ? "current" : "",
					checked: model.current,
					disabled: model.available === false,
					title: model.ref,
					run: () => void this.chooseModel(tab, model.ref),
				}),
			);
		}
		if (models.length === 0) rows.push(this.chipLabel("No models for this profile."));
		rows.push(
			this.chipSeparator(),
			this.chipRow({ iconName: "bolt", label: "Cycle to the next model", run: () => void this.chooseModel(tab, "") }),
			this.chipRow({ iconName: "gear", label: "Manage models…", run: () => void window.pi.openSubWindow("settings") }),
		);
		menu.replaceChildren(...rows);
	}

	private async chooseModel(tab: TabState, ref: string): Promise<void> {
		this.closeChipMenu();
		try {
			const applied = await window.pi.setModel(tab.tabId, ref);
			this.dialogs.notify(`Model: ${applied || "(none)"}`, "info");
		} catch (err) {
			this.showError(err);
		}
	}

	private pickThinking(): void {
		const tab = store.active;
		const levels = tab?.meta?.availableThinkingLevels ?? [];
		if (!tab || levels.length === 0) {
			this.dialogs.notify("No thinking levels available for the current model.", "info");
			return;
		}
		const current = tab.meta?.thinkingLevel;
		const menu = this.openChipMenu(this.thinkingBtn, 262);
		const rows: HTMLElement[] = [this.chipHead("Thinking level")];
		for (const level of levels) {
			rows.push(
				this.chipRow({
					iconName: level === "off" ? "dot" : level === "high" ? "layers" : "bot",
					label: level,
					hint: THINKING_HINTS[level] ?? "",
					checked: level === current,
					run: () => void this.chooseThinking(tab, level),
				}),
			);
		}
		rows.push(
			this.chipSeparator(),
			this.chipRow({ iconName: "info", label: "Thinking stays folded", hint: "after a turn", disabled: true }),
		);
		menu.replaceChildren(...rows);
	}

	private async chooseThinking(tab: TabState, level: string): Promise<void> {
		this.closeChipMenu();
		try {
			await window.pi.setThinkingLevel(tab.tabId, level);
		} catch (err) {
			this.showError(err);
		}
	}

	private toggleSkills(): void {
		this.closeSkills();
		const tab = store.active;
		if (!tab) return;
		const popover = document.createElement("div");
		popover.className = "skill-pop";
		popover.textContent = "Loading skills…";
		// A row click must not blur-lose the textarea caret before the insert.
		popover.addEventListener("mousedown", (e) => e.preventDefault());
		const rect = this.skillsBtn.getBoundingClientRect();
		popover.style.left = `${rect.left}px`;
		popover.style.bottom = `${window.innerHeight - rect.top + 6}px`;
		document.body.append(popover);
		this.skillsPopover = popover;
		const dismiss = (e: MouseEvent) => {
			if (!popover.contains(e.target as Node)) this.closeSkills();
		};
		document.addEventListener("mousedown", dismiss);
		this.closeSkillsPopover = () => {
			document.removeEventListener("mousedown", dismiss);
			popover.remove();
			this.skillsPopover = null;
			this.closeSkillsPopover = null;
		};
		const requestTab = tab.tabId;
		void window.pi
			.listSkills(requestTab)
			.then((skills) => {
				if (!this.skillsPopover || store.activeTabId !== requestTab) return;
				this.renderSkills(skills, popover);
			})
			.catch((err) => this.showError(err));
	}

	private renderSkills(skills: SkillDTO[], popover: HTMLElement): void {
		if (skills.length === 0) {
			popover.replaceChildren(this.skillRow("(no skills found — add SKILL.md under <agentDir>/skills or .pi/skills)", "", () => {}));
			return;
		}
		popover.replaceChildren(
			...skills.map((skill) =>
				this.skillRow(
					`/skill:${skill.name}`,
					skill.disableModelInvocation ? `${skill.description} (explicit invocation only)` : skill.description,
					() => {
						this.insertAtCaret(`/skill:${skill.name} `);
						this.closeSkills();
					},
				),
			),
		);
	}

	private skillRow(name: string, description: string, run: () => void): HTMLElement {
		const row = document.createElement("div");
		row.className = "skill-row";
		row.append(document.createTextNode(name));
		if (description) {
			const desc = document.createElement("span");
			desc.className = "skill-row-desc";
			desc.textContent = ` — ${description}`;
			row.append(desc);
		}
		row.addEventListener("click", run);
		return row;
	}

	private closeSkills(): void {
		this.closeSkillsPopover?.();
	}

	/**
	 * Attach a path chosen outside the composer (the Files panel's row menu).
	 * The mention branch of attachFromAt minus the token rewrite: no `@` menu is
	 * open, so the reference lands at the caret as plain text — the chip, not the
	 * token, is what carries the resolved path to the agent.
	 */
	attachFromTree(entry: DirEntryDTO): void {
		const inline = `@${entry.relPath}${entry.isDir ? "/" : ""} `;
		if (!this.completedAt.includes(inline)) {
			this.completedAt.push(inline);
			if (this.completedAt.length > 50) this.completedAt.shift();
		}
		// Otherwise the menu reopens on the inserted text and swallows the next key.
		this.suppressAtNext = true;
		const value = this.textarea.value;
		const caret = this.textarea.selectionStart ?? value.length;
		// A reference glued to a word would read as part of it.
		const gap = caret > 0 && !/\s/.test(value.slice(caret - 1, caret)) ? " " : "";
		this.textarea.value = value.slice(0, caret) + gap + inline + value.slice(this.textarea.selectionEnd ?? caret);
		const next = caret + gap.length + inline.length;
		this.textarea.setSelectionRange(next, next);
		this.addAttachment(entry.absPath, entry.isDir);
		this.textarea.focus();
	}

	/** Insert text at the textarea caret (used by the skills popover). */
	private insertAtCaret(text: string): void {
		const value = this.textarea.value;
		const caret = this.textarea.selectionStart ?? value.length;
		this.textarea.value = value.slice(0, caret) + text + value.slice(caret);
		const next = caret + text.length;
		this.textarea.setSelectionRange(next, next);
		this.textarea.focus();
	}

	private async onCompact(): Promise<void> {
		const tab = store.active;
		if (!tab) return;
		if (tab.compacting) {
			await this.runCompact();
			return;
		}
		const instructions = await this.dialogs.promptLocal(
			"Compact the context now",
			"",
			"Optional focus instructions — leave empty to skip",
		);
		if (instructions === undefined) return;
		await this.runCompact(instructions || undefined);
	}

	/** Compact now with optional focus instructions, or abort a running
	 *  compaction. Shared by the toolbar chip and the typed "/compact". */
	private async runCompact(instructions?: string): Promise<void> {
		const tab = store.active;
		if (!tab) return;
		if (tab.compacting) {
			await window.pi.abortCompaction(tab.tabId);
			return;
		}
		const result = await window.pi.compact(tab.tabId, instructions);
		const after = result.estimatedTokensAfter === undefined ? "?" : `~${formatTokens(result.estimatedTokensAfter)}`;
		this.dialogs.notify(`Compacted ${formatTokens(result.tokensBefore)} → ${after} tokens`, "info");
	}

	// ------------------------------------------------------------------
	// Merged status pieces: queue (steer) + last-exchange usage
	// ------------------------------------------------------------------

	/** Toggle the active tab's agent work blocks and repaint the chat (◫ chip / ⌘⇧H). */
	toggleBlocks(): void {
		const tab = store.active;
		if (!tab) return;
		tab.showBlocks = !tab.showBlocks;
		this.syncToolbar(store.active);
		// Re-render the transcript through the normal chat path (hidden rows
		// simply don't exist after the rebuild).
		store.emit({ type: "chat", tabId: tab.tabId });
	}

	/** Switch the delivery mode for the next message (Steer ⇄ Queue). */
	setSendMode(mode: "steer" | "followUp"): void {
		this.sendMode = mode;
		this.renderQueueStatus(store.active);
	}

	private renderQueueStatus(active: TabState | undefined): void {
		const steering = active?.queue.steering ?? [];
		const followUp = active?.queue.followUp ?? [];
		const queued = steering.length + followUp.length;
		const streaming = Boolean(active) && active?.streaming === true;
		// The switch only exists mid-turn: idle, ⏎ just sends.
		this.deliverEl.hidden = !streaming;
		for (const btn of this.deliverButtons) {
			const on = (btn.dataset.mode === "steer") === (this.sendMode === "steer");
			btn.classList.toggle("active", on);
			btn.setAttribute("aria-checked", on ? "true" : "false");
		}
		// The chip reports the queue, not the mode — the switch already says the mode.
		const show = Boolean(active) && queued > 0;
		this.queueChip.hidden = !show;
		this.queueClearBtn.hidden = !show;
		this.queueRow.hidden = !show;
		if (!show || !active) return;
		const modeLabel = this.sendMode === "steer" ? "steer" : "follow-up";
		this.queueChip.textContent = `⇢ ${queued} queued`;
		const lines: string[] = [];
		for (const text of steering) lines.push(`Steering: ${text}`);
		for (const text of followUp) lines.push(`Follow-up: ${text}`);
		// Honest about *when* the next send runs: steering waits for a turn
		// boundary (far away behind long tool loops), follow-up waits for the
		// agent to stop (may never come during an endless tool loop).
		const when =
			this.sendMode === "steer"
				? "interrupts at the next turn boundary"
				: "runs only after the agent stops (a long tool loop delays it)";
		this.queueChip.title = `${queued} pending · next sends as ${modeLabel} and ${when}${lines.length ? `\n\n${lines.join("\n")}` : ""}`;
	}

	/** Usage of the most recent finalized assistant exchange, if any. */
	private lastUsage(tab: TabState | undefined): NonNullable<ChatMessageDTO["usage"]> | null {
		if (!tab) return null;
		for (let i = tab.items.length - 1; i >= 0; i--) {
			const item = tab.items[i];
			if (item?.kind === "assistant" && item.message.usage) return item.message.usage;
		}
		return null;
	}

	private renderUsage(active: TabState | undefined): void {
		const usage = this.lastUsage(active);
		this.usageChip.hidden = !usage;
		if (!usage) return;
		const group = (n: number) => n.toLocaleString("en-US");
		const seg = (text: string, title: string, cls?: string): HTMLElement => {
			const span = document.createElement("span");
			span.textContent = text;
			span.title = title;
			if (cls) span.className = cls;
			return span;
		};
		const segments: HTMLElement[] = [seg(`↑ ${formatTokens(usage.input)}`, `Input tokens (prompt + history): ${group(usage.input)}`)];
		if (usage.cacheRead || usage.cacheWrite) {
			segments.push(seg(`⚡ ${formatTokens(usage.cacheRead)}`, `Cache read / written tokens: ${group(usage.cacheRead)} / ${group(usage.cacheWrite)}`, "usage-seg-cache"));
		}
		segments.push(seg(`↓ ${formatTokens(usage.output)}`, `Output tokens (assistant reply): ${group(usage.output)}`));
		if (usage.costTotal) {
			segments.push(seg(`$${usage.costTotal < 1 ? usage.costTotal.toFixed(4) : usage.costTotal.toFixed(2)}`, `Cost of this exchange: $${usage.costTotal.toFixed(6)}`, "usage-seg-cost"));
		}
		this.usageChip.replaceChildren(...segments);
		this.usageChip.title = `Last exchange — total ${group(usage.total)} tokens (input ${group(usage.input)}, cache read ${group(usage.cacheRead)}, output ${group(usage.output)})`;
	}

	/** Load text into the input (fork/rewind bring back the chosen message). */
	loadText(text: string): void {
		this.textarea.value = text;
		this.focus();
	}

	/** Round-trip the draft through the external editor (blocks until it exits).
	 *  Public for the ⌘⌥E menu accelerator (main.ts routes it here). */
	async editExternally(): Promise<void> {
		try {
			const edited = await window.pi.openInEditor(this.textarea.value);
			// undefined = editor produced an empty file — keep the draft as-is.
			if (edited !== undefined) this.loadText(edited);
		} catch (err) {
			this.dialogs.notify(`External editor failed: ${String((err as Error).message ?? err)}`, "error");
		}
	}

	// ------------------------------------------------------------------
	// Paste + drag & drop (attachments)
	// ------------------------------------------------------------------

	/**
	 * Clipboard images and dropped files arrive as File payloads with no
	 * filesystem path. Real dragged paths come from webUtils; anything else is
	 * persisted through `attachment:save` so it can join the path-reference
	 * attachment pipeline. Drops outside the composer are swallowed so
	 * Electron's default navigation can't whisk the window to the file.
	 */
	private wireDropAndPaste(): void {
		this.textarea.addEventListener("paste", (e) => {
			const files = [...(e.clipboardData?.files ?? [])];
			if (files.length === 0) return; // plain-text paste flows normally
			e.preventDefault();
			if (!store.active) {
				this.dialogs.notify("Open a chat tab before attaching files.", "info");
				return;
			}
			for (const file of files) void this.attachPayload(file);
		});

		let dragDepth = 0;
		// The whole composer shell is the drop target, not just the input box: a
		// file dragged at the composer usually lands on the chips band or the
		// padding around the box, and a drop there has to attach too (nothing else
		// would happen — the document handler just cancels the navigation).
		this.root.addEventListener("dragenter", (e) => {
			if (!e.dataTransfer?.types.includes("Files")) return;
			e.preventDefault();
			dragDepth++;
			this.box.classList.add("composer-drop-active");
		});
		this.root.addEventListener("dragover", (e) => {
			if (!e.dataTransfer?.types.includes("Files")) return;
			e.preventDefault(); // required to allow the drop
			e.dataTransfer.dropEffect = "copy";
		});
		this.root.addEventListener("dragleave", (e) => {
			// Leaving into a child also fires dragleave on the parent — only a
			// departure from the shell itself ends the gesture.
			if (e.relatedTarget && this.root.contains(e.relatedTarget as Node)) return;
			if (--dragDepth <= 0) {
				dragDepth = 0;
				this.box.classList.remove("composer-drop-active");
			}
		});
		this.root.addEventListener("drop", (e) => {
			if (!e.dataTransfer?.types.includes("Files")) return;
			e.preventDefault();
			dragDepth = 0;
			this.box.classList.remove("composer-drop-active");
			if (!store.active) {
				this.dialogs.notify("Open a chat tab before attaching files.", "info");
				return;
			}
			for (const file of [...e.dataTransfer.files]) void this.attachPayload(file);
			this.focus();
		});

		document.addEventListener("dragover", (e) => {
			if (e.dataTransfer?.types.includes("Files") && !this.root.contains(e.target as Node)) e.preventDefault();
		});
		document.addEventListener("drop", (e) => {
			if (e.dataTransfer?.types.includes("Files") && !this.root.contains(e.target as Node)) e.preventDefault();
		});
	}

	/** Attach one dropped/pasted File: its real path when known, else a saved copy. */
	private async attachPayload(file: File): Promise<void> {
		try {
			const path = window.pi.getPathForFile(file);
			if (path) {
				this.addAttachment(path);
				return;
			}
		} catch {
			// No path (browser image, clipboard payload) — persist the bytes.
		}
		if (file.size > MAX_DND_SAVE_BYTES) {
			this.dialogs.notify(`"${file.name}" is too large to attach (max ${Math.round(MAX_DND_SAVE_BYTES / (1024 * 1024))} MB).`, "error");
			return;
		}
		try {
			const dataUrl = await fileToDataUrl(file);
			this.addAttachment(await window.pi.saveAttachment(file.name, dataUrl));
		} catch (err) {
			this.dialogs.notify(`Could not attach "${file.name}": ${String((err as Error).message ?? err)}`, "error");
		}
	}

	// ------------------------------------------------------------------
	// Attachments (paperclip + @-menu share the chip pipeline)
	// ------------------------------------------------------------------

	private async pickFiles(): Promise<void> {
		const paths = await window.pi.pickFiles();
		for (const path of paths) this.addAttachment(path);
	}

	private addAttachment(path: string, isFolder = false): void {
		if (this.attachments.includes(path)) return;
		if (this.attachments.length >= MAX_ATTACHMENTS) {
			this.dialogs.notify(`Too many attachments (max ${MAX_ATTACHMENTS}).`, "error");
			return;
		}
		this.attachments.push(path);
		if (isFolder) this.folderPaths.add(path);
		this.renderAttachments();
	}

	/** Put paths back after a failed send so a retry keeps them. */
	restoreAttachments(paths: string[]): void {
		for (const path of paths) {
			if (!this.attachments.includes(path)) this.attachments.push(path);
		}
		this.renderAttachments();
	}

	private removeAttachment(path: string): void {
		this.attachments = this.attachments.filter((p) => p !== path);
		this.folderPaths.delete(path);
		this.renderAttachments();
	}

	private renderAttachments(): void {
		this.attachmentsRow.hidden = this.attachments.length === 0;
		this.attachmentsRow.replaceChildren(
			...this.attachments.map((path) => {
				const chip = document.createElement("span");
				chip.className = "attachment-chip";
				chip.title = path;
				if (isImagePath(path)) {
					const thumb = document.createElement("img");
					thumb.className = "attachment-thumb";
					void thumbSrc(path).then((src) => {
						if (src) thumb.src = src;
						else thumb.remove(); // unreadable -> plain chip
					});
					chip.append(thumb);
				} else if (this.folderPaths.has(path)) {
					chip.append(document.createTextNode("📁 "));
				}
				const name = document.createElement("span");
				name.className = "attachment-chip-name";
				name.textContent = basename(path);
				chip.append(name);
				const remove = document.createElement("button");
				remove.className = "attachment-chip-remove";
				remove.textContent = "×";
				remove.title = "Remove attachment";
				remove.addEventListener("click", () => this.removeAttachment(path));
				chip.append(remove);
				return chip;
			}),
		);
	}

	// ------------------------------------------------------------------
	// "@" mention menu
	// ------------------------------------------------------------------

	private updateAtMenu(): void {
		if (this.suppressAtNext) {
			this.suppressAtNext = false;
			this.closeAtMenu();
			return;
		}
		const value = this.textarea.value;
		const caret = this.textarea.selectionStart ?? value.length;
		// An explicit "@" wins over path-arg completion ("/export @foo" attaches).
		const mention = findAtToken(value, caret);
		const arg = mention ? null : findSlashPathArg(value, caret);
		const tok = mention ?? (arg ? { atStart: arg.argStart, raw: arg.raw } : null);
		// Absolute paths are path-arg only — the "@" mention is an attach picker
		// rooted at the cwd tree ("../" and "~" still cross it).
		if (!tok || (mention !== null && tok.raw.startsWith("/"))) {
			this.closeAtMenu();
			return;
		}
		const mode = mention ? ("mention" as const) : ("pathArg" as const);
		// A token that starts with an inserted mention ("@path " + prose) is
		// finished — reject synchronously so the menu never flashes open.
		if (mention && /\s/.test(tok.raw) && this.completedAt.some((t) => `@${tok.raw}`.startsWith(t))) {
			this.closeAtMenu();
			return;
		}
		const slash = tok.raw.lastIndexOf("/");
		let dir = tok.raw.slice(0, slash + 1);
		let filter = tok.raw.slice(slash + 1);
		// "~" is the home directory itself, so "@~doc" browses home and narrows within
		// it, exactly like "@~/doc"; treating it as a plain filter matches nothing.
		if (dir === "" && filter.startsWith("~")) {
			dir = "~";
			filter = filter.slice(1);
		}
		const dirsOnly = arg?.dirsOnly ?? false;
		const prev = this.at;
		if (prev && prev.mode === mode && prev.dirsOnly === dirsOnly && prev.dir === dir && prev.filter === filter) {
			// Same token (caret nudge, or edits outside it shifted indices): keep
			// the arrow-key selection, just refresh the splice offset.
			prev.atStart = tok.atStart;
			return;
		}
		this.at = { atStart: tok.atStart, mode, dirsOnly, dir, filter, entries: [], truncated: false, loading: false, active: 0 };
		this.refreshAtEntries();
	}

	private refreshAtEntries(): void {
		const at = this.at;
		if (!at) return;
		// The prefix filter runs in main (applied before its entry cap), so the
		// per-fetch cache key includes it.
		const key = `${at.dir}:${at.filter.toLowerCase()}`;
		const cached = this.atCache.get(key);
		if (cached) {
			this.applyListing(cached);
			return;
		}
		const tabId = store.activeTabId;
		if (!tabId) {
			this.applyListing({ entries: [], truncated: false });
			return;
		}
		at.loading = true;
		at.entries = [];
		// A whitespace filter is often prose mid-sentence ("hi @bob there") —
		// keep the menu hidden while the listing is in flight so a miss never
		// paints a loading flash; applyListing opens it only on real matches.
		if (/\s/.test(at.filter)) this.atMenu.hidden = true;
		else this.renderAtMenu();
		const request = ++this.atRequest;
		const dir = at.dir;
		const filter = at.filter;
		const settle = (res: ListDirResultDTO): void => {
			this.atCache.set(key, res);
			if (request !== this.atRequest || !this.at || this.at.dir !== dir || this.at.filter.toLowerCase() !== filter.toLowerCase()) return;
			this.applyListing(res);
		};
		// The main handler never rejects for fs errors, but keep the renderer
		// honest about an IPC failure instead of spinning forever.
		void window.pi.listDir(tabId, dir, filter).then(settle).catch(() => settle({ entries: [], truncated: false }));
	}

	private applyListing(res: ListDirResultDTO): void {
		const at = this.at;
		if (!at) return;
		at.loading = false;
		// Main already applied the prefix filter; "/cd" narrows to directories —
		// a file can never be its argument.
		at.entries = at.dirsOnly ? res.entries.filter((e) => e.isDir) : res.entries;
		at.truncated = res.truncated;
		// Prose like "hi @bob there": an unmatched token that contains spaces is
		// almost certainly not a path — drop the menu so Enter keeps sending.
		if (at.entries.length === 0 && /\s/.test(at.filter)) {
			this.closeAtMenu();
			return;
		}
		if (at.active >= at.entries.length) at.active = 0;
		this.renderAtMenu();
	}

	private renderAtMenu(): void {
		const at = this.at;
		if (!at) return;
		const rows: HTMLElement[] = at.entries.map((entry, i) => {
			const row = document.createElement("div");
			row.className = i === at.active ? "at-row at-row-active" : "at-row";
			const icon = document.createElement("span");
			icon.className = "at-row-icon";
			icon.textContent = entry.isDir ? "📁" : "📄";
			const name = document.createElement("span");
			name.className = "at-row-name";
			name.textContent = entry.name;
			name.title = entry.relPath || at.dir;
			row.append(icon, name);
			if (entry.isDir && at.mode === "mention") {
				// Enter navigates into dirs; attaching one is the paperclip button.
				// (No attach affordance while completing a path argument.)
				const attach = document.createElement("button");
				attach.className = "at-row-attach";
				attach.title = `Attach folder "${entry.name}"`;
				attach.append(paperclipSvg());
				attach.addEventListener("click", (e) => {
					e.stopPropagation();
					this.attachFromAt(entry);
				});
				row.append(attach);
			}
			row.addEventListener("click", () => (entry.isDir ? this.navigateAt(entry) : this.attachFromAt(entry)));
			return row;
		});
		if (at.loading && at.entries.length === 0) rows.push(this.atEmptyRow("…"));
		else if (at.entries.length === 0) rows.push(this.atEmptyRow("No matches"));
		else if (at.truncated) rows.push(this.atEmptyRow("More items — keep typing to narrow"));
		this.atMenu.replaceChildren(...rows);
		this.atMenu.hidden = false;
		this.atMenu.querySelector(".at-row-active")?.scrollIntoView({ block: "nearest" });
	}

	private atEmptyRow(text: string): HTMLElement {
		const row = document.createElement("div");
		row.className = "at-empty";
		row.textContent = text;
		return row;
	}

	private handleAtKeydown(e: KeyboardEvent): boolean {
		const at = this.at;
		if (!at) return false;
		switch (e.key) {
			case "Escape":
				this.closeAtMenu();
				return true;
			case "ArrowDown":
			case "ArrowUp": {
				const n = at.entries.length;
				if (n === 0) return false;
				e.preventDefault();
				at.active = (at.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
				this.renderAtMenu();
				return true;
			}
			case "Enter":
			case "Tab": {
				// Nothing selectable: let Enter reach the send path / Tab move focus.
				if (at.entries.length === 0) return false;
				e.preventDefault();
				const entry = at.entries[at.active];
				if (entry) {
					if (entry.isDir) this.navigateAt(entry);
					else this.attachFromAt(entry);
				}
				return true;
			}
			default:
				return false;
		}
	}

	/** Replace the token (including its trigger) with new text, then re-evaluate. */
	private replaceAtToken(newText: string): void {
		const at = this.at;
		if (!at) return;
		const value = this.textarea.value;
		const end = at.atStart + (at.mode === "mention" ? 1 : 0) + at.dir.length + at.filter.length;
		this.textarea.value = value.slice(0, at.atStart) + newText + value.slice(end);
		const caret = at.atStart + newText.length;
		this.textarea.setSelectionRange(caret, caret);
		this.at = null; // force a fresh evaluation of the edited token
		this.updateAtMenu();
	}

	private navigateAt(entry: DirEntryDTO): void {
		this.replaceAtToken(`${this.at?.mode === "pathArg" ? "" : "@"}${entry.relPath}/`);
	}

	private attachFromAt(entry: DirEntryDTO): void {
		// Completing a command argument picks a bare path — no "@", no chip. The
		// trailing space ends the token and the suppress flag stops the menu from
		// reopening on the inserted path (same anti-flash as the mention below).
		if (this.at?.mode === "pathArg") {
			this.suppressAtNext = true;
			this.replaceAtToken(`${entry.relPath} `);
			return;
		}
		// Keep a visible inline reference in the sentence; the chip carries the
		// read instruction to the agent. The trailing space ends the token and
		// the suppress flag stops the menu from reopening on the inserted path.
		const inline = `@${entry.relPath}${entry.isDir ? "/" : ""} `;
		if (!this.completedAt.includes(inline)) {
			this.completedAt.push(inline);
			if (this.completedAt.length > 50) this.completedAt.shift();
		}
		this.suppressAtNext = true;
		this.replaceAtToken(inline);
		// Main resolves each entry once (tilde, traversal, symlinks), so the chip uses
		// its absolute path instead of re-deriving one from the display path.
		this.addAttachment(entry.absPath, entry.isDir);
	}

	private closeAtMenu(): void {
		this.at = null;
		this.atRequest++; // drop any in-flight listing
		this.atMenu.hidden = true;
		this.atMenu.replaceChildren();
	}

	// ------------------------------------------------------------------
	// "/" slash-command menu (TUI-style)
	// ------------------------------------------------------------------

	private updateSlashMenu(): void {
		const value = this.textarea.value;
		const caret = this.textarea.selectionStart ?? value.length;
		const tok = findSlashToken(value, caret);
		if (!tok) {
			this.closeSlashMenu();
			return;
		}
		// A "/" word inside the argument of a path-taking command ("/export
		// /tmp/…") is a path, not a command — the path picker owns that region.
		const arg = findSlashPathArg(value, caret);
		if (arg && tok.slashStart >= arg.argStart) {
			this.closeSlashMenu();
			return;
		}
		const filter = tok.raw.slice(1);
		const prev = this.slash;
		if (prev && prev.filter === filter) {
			// Caret nudge or edits outside the token: keep the selection, refresh the offset.
			prev.slashStart = tok.slashStart;
			return;
		}
		this.slash = { slashStart: tok.slashStart, filter, entries: [], active: 0 };
		this.closeAtMenu();
		this.refreshSlashEntries();
	}

	private refreshSlashEntries(): void {
		const slash = this.slash;
		if (!slash) return;
		const tabId = store.activeTabId;
		const filter = slash.filter;
		const request = ++this.slashRequest;
		const apply = (commands: CommandDTO[]): void => {
			if (request !== this.slashRequest || !this.slash || this.slash.filter !== filter) return;
			const lower = filter.toLowerCase();
			// Merge per name: an SDK build that already reports a builtin must not
			// duplicate it, and one it reports must not shadow the other builtin.
			const missing = Composer.BUILTIN_SLASH.filter((b) => !commands.some((c) => c.name === b.name));
			const merged = [...missing, ...commands];
			this.slash.entries = merged.filter(
				(c) => !lower || c.name.toLowerCase().includes(lower) || (c.description ?? "").toLowerCase().includes(lower),
			);
			this.slash.active = 0;
			this.renderSlashMenu();
		};
		if (!tabId) {
			apply([]);
			return;
		}
		const cached = this.slashCache.get(tabId);
		if (cached) {
			apply(cached);
			return;
		}
		void window.pi
			.listCommands(tabId)
			.then((commands) => {
				this.slashCache.set(tabId, commands);
				apply(commands);
			})
			.catch(() => apply([]));
	}

	private renderSlashMenu(): void {
		const slash = this.slash;
		if (!slash) return;
		const rows: HTMLElement[] = slash.entries.map((cmd, i) => {
			const row = document.createElement("div");
			row.className = i === slash.active ? "at-row at-row-active" : "at-row";
			const name = document.createElement("span");
			name.className = "slash-row-name";
			name.textContent = `/${cmd.name}`;
			const desc = document.createElement("span");
			desc.className = "slash-row-desc";
			desc.textContent = cmd.description ?? cmd.source;
			row.append(name, desc);
			row.addEventListener("click", () => this.selectSlash(cmd));
			return row;
		});
		if (rows.length === 0) {
			const empty = document.createElement("div");
			empty.className = "at-empty";
			empty.textContent = "No matching commands";
			rows.push(empty);
		}
		this.slashMenu.replaceChildren(...rows);
		this.slashMenu.hidden = false;
		this.slashMenu.querySelector(".at-row-active")?.scrollIntoView({ block: "nearest" });
	}

	private handleSlashKeydown(e: KeyboardEvent): boolean {
		const slash = this.slash;
		if (!slash || this.slashMenu.hidden) return false;
		switch (e.key) {
			case "Escape":
				this.closeSlashMenu();
				return true;
			case "ArrowDown":
			case "ArrowUp": {
				const n = slash.entries.length;
				if (n === 0) return false;
				e.preventDefault();
				slash.active = (slash.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
				this.renderSlashMenu();
				return true;
			}
			case "Enter":
			case "Tab": {
				// No candidates: let Enter send the message / Tab move focus.
				const cmd = slash.entries[slash.active];
				if (!cmd) return false;
				e.preventDefault();
				this.selectSlash(cmd);
				return true;
			}
			default:
				return false;
		}
	}

	/** Replace the "/" token with the chosen invocation, leaving the caret to type args. */
	private selectSlash(cmd: CommandDTO): void {
		const slash = this.slash;
		if (!slash) return;
		const value = this.textarea.value;
		const end = slash.slashStart + 1 + slash.filter.length;
		const insert = `/${cmd.name} `;
		this.textarea.value = value.slice(0, slash.slashStart) + insert + value.slice(end);
		const caret = slash.slashStart + insert.length;
		this.textarea.setSelectionRange(caret, caret);
		this.closeSlashMenu();
	}

	private closeSlashMenu(): void {
		this.slash = null;
		this.slashRequest++; // drop any in-flight fetch
		this.slashMenu.hidden = true;
		this.slashMenu.replaceChildren();
	}

	// ------------------------------------------------------------------
	// Prompt-history recall (ArrowUp / ArrowDown, menus closed)
	// ------------------------------------------------------------------

	/** The tab's sent prompts, oldest first — the transcript's user items with
	 *  blanks and consecutive repeats dropped. Cached per tab + item count, so a
	 *  resumed session offers its whole history without rebuilding per keystroke. */
	private historyEntries(): string[] {
		const tab = store.active;
		const key = tab ? `${tab.tabId}:${tab.items.length}` : "";
		if (key === this.historyKey) return this.history;
		this.historyKey = key;
		const out: string[] = [];
		for (const item of tab?.items ?? []) {
			if (item.kind !== "user") continue;
			// A dropped queue entry never reached the session, so it is not a prompt.
			if (item.queued?.state === "dropped") continue;
			const text = item.text;
			if (!text.trim() || out[out.length - 1] === text) continue;
			out.push(text);
		}
		this.history = out;
		return out;
	}

	private endHistoryWalk(): void {
		this.historyIndex = null;
		this.historyStash = "";
	}

	/**
	 * The draft to park when the tab changes: while an *untouched* recall is on
	 * screen the textarea holds a transcript line, so the parked draft stays the
	 * text the user had typed before the walk started.
	 */
	private draftText(): string {
		if (this.historyIndex !== null && this.textarea.value === this.history[this.historyIndex]) return this.historyStash;
		return this.textarea.value;
	}

	/**
	 * Readline-style recall. A walk starts only on ArrowUp with the caret at the
	 * very beginning of the draft (unmodified ↑/↓ inside a multi-line draft must
	 * keep moving the caret; at index 0 it has nowhere to go, so recall is the
	 * useful action). While walking, ↑/↓ move through the entries as long as the
	 * text is untouched — any edit ends the walk, and ↓ past the newest entry
	 * puts the parked draft back.
	 */
	private handleHistoryKeydown(e: KeyboardEvent): boolean {
		const down = e.key === "ArrowDown";
		if (!down && e.key !== "ArrowUp") return false;
		if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || this.textarea.disabled) return false;
		const value = this.textarea.value;
		// An edited recall is no longer a transcript line: drop the walk and let the
		// arrow move the caret (↑ from index 0 then starts a fresh walk).
		if (this.historyIndex !== null && value !== this.history[this.historyIndex]) this.endHistoryWalk();
		if (this.historyIndex === null) {
			if (down || this.textarea.selectionStart !== 0 || this.textarea.selectionEnd !== 0) return false;
		}
		const entries = this.historyEntries();
		if (entries.length === 0) return false;
		if (this.historyIndex === null) {
			this.historyStash = value;
			this.historyIndex = entries.length; // virtual slot: the live draft
		}
		const next = this.historyIndex + (down ? 1 : -1);
		if (next < 0) {
			// Oldest prompt reached: stay put rather than losing it.
			e.preventDefault();
			return true;
		}
		if (next >= entries.length) {
			// Past the newest: put the parked draft back and leave the walk.
			this.textarea.value = this.historyStash;
			this.textarea.setSelectionRange(this.historyStash.length, this.historyStash.length);
			this.endHistoryWalk();
			e.preventDefault();
			return true;
		}
		this.historyIndex = next;
		this.textarea.value = entries[next] ?? "";
		this.textarea.setSelectionRange(this.textarea.value.length, this.textarea.value.length);
		this.textarea.scrollTop = 0;
		e.preventDefault();
		return true;
	}

	private submit(): void {
		const text = this.textarea.value.trim();
		if (!text) return;
		if (!store.activeTabId) return;
		// TUI-builtin parity (interactive-mode.ts): "/compact [instructions]"
		// compacts the context instead of being sent as a chat message.
		if (text === "/compact" || text.startsWith("/compact ")) {
			const rest = text.slice("/compact".length).trim();
			this.textarea.value = "";
			this.endHistoryWalk();
			this.closeSlashMenu();
			this.closeAtMenu();
			void this.runCompact(rest || undefined);
			return;
		}
		// TUI-builtin parity: "/export [path]" writes the session as a shareable
		// `.roam` archive (the same helper the ⋯ row uses, and the file the
		// history banner's ⤓ Load restores). A `.md` path writes the readable
		// summary alone. No argument → save dialog; a typed path is honoured as
		// the target, like the TUI's argument.
		if (text === "/export" || text.startsWith("/export ")) {
			const target = text.slice("/export".length).trim();
			const tab = store.active;
			// Same gate as the ⋯ row: there is no transcript file to dump yet.
			if (tab && tab.meta?.persisted !== true) {
				this.dialogs.notify("Export needs a stored transcript — available after the first assistant reply.", "info");
				return;
			}
			this.textarea.value = "";
			this.endHistoryWalk();
			this.closeSlashMenu();
			this.closeAtMenu();
			if (tab) this.actions?.exportSession(tab, target || undefined);
			return;
		}
		// "!" bash mode (TUI parity): run the draft as a shell command through the
		// SDK executor — bash on macOS/Linux, cmd.exe on Windows — instead of a
		// model prompt. "!!" also runs it but keeps it out of the model context.
		// TUI accepts whitespace after the bang (interactive-mode.ts trims the
		// rest of the line), so "! ls" must intercept here too; a bare "!"/"!!"
		// has no command and falls through as a normal prompt.
		if (/^!!?(?=\s*\S)/.test(text)) {
			const excludeFromContext = text.startsWith("!!");
			const command = text.slice(excludeFromContext ? 2 : 1).trim();
			if (command) {
				if (this.attachments.length > 0 || this.folderPaths.size > 0) {
					this.dialogs.notify("Remove the attachments first to run a shell command (!)", "error");
					return;
				}
				if (store.hasRunningBash(store.activeTabId)) {
					this.dialogs.notify("A command is already running — Esc cancels it", "error");
					return;
				}
				this.textarea.value = "";
				this.endHistoryWalk();
				this.closeAtMenu();
				this.closeSlashMenu();
				void this.runBash(store.activeTabId, command, excludeFromContext);
				return;
			}
		}
		const attachments = this.attachments;
		const mode = store.active?.streaming ? this.sendMode : undefined;
		this.textarea.value = "";
		this.endHistoryWalk();
		this.attachments = [];
		this.folderPaths.clear();
		this.closeAtMenu();
		this.closeSlashMenu();
		this.renderAttachments();
		this.onSend(text, attachments, mode);
	}

	/**
	 * Run a composer "!" command: open the live transcript block, hand the run
	 * to the session host (output streams back as bash_execution_update events
	 * on the store), settle the block from the invoke result. The SDK records
	 * the command + output into the transcript itself (deferred while streaming).
	 */
	private async runBash(tabId: string, command: string, excludeFromContext: boolean): Promise<void> {
		const requestId = crypto.randomUUID();
		store.beginBash(tabId, requestId, command, excludeFromContext);
		try {
			const result = await window.pi.runBash(tabId, requestId, command, excludeFromContext);
			store.resolveBash(tabId, requestId, result);
		} catch (err) {
			store.resolveBash(tabId, requestId, { error: String((err as Error).message ?? err) });
		}
	}

	/** Reflect the active tab's state (streaming -> Stop, else Send). */
	sync(): void {
		const active = store.active;
		const ready = Boolean(active);
		this.textarea.disabled = !ready;
		this.button.disabled = !ready;
		this.attachButton.disabled = !ready;
		this.sessionMenuBtn.disabled = !ready;
		if (active?.streaming) {
			this.button.textContent = "■";
			this.button.title = "Stop this turn (Esc)";
			this.button.classList.add("composer-stop");
		} else {
			this.button.textContent = "↑";
			this.button.title = "Send (Enter)";
			this.button.classList.remove("composer-stop");
		}
		if (active) {
			this.textarea.placeholder = `Message pi… (${active.cwd})`;
		}
		this.syncToolbar(active);
		// Per-tab chatbox: park the leaving tab's draft, restore the entering
		// tab's. A tab switch also changes the cwd the listings came from.
		if (store.activeTabId !== this.lastTabId) {
			const prev = this.lastTabId ? store.tabs.get(this.lastTabId) : undefined;
			if (prev) {
				prev.draft = this.draftText();
				prev.draftAttachments = [...this.attachments];
				prev.draftFolders = [...this.folderPaths];
			}
			this.lastTabId = store.activeTabId;
			this.textarea.value = active?.draft ?? "";
			this.attachments = active ? [...active.draftAttachments] : [];
			this.folderPaths = new Set(active?.draftFolders ?? []);
			this.renderAttachments();
			this.closeAtMenu();
			this.closeSlashMenu();
			this.closeSkills();
			this.endHistoryWalk();
			this.history = [];
			this.historyKey = "";
			this.atCache.clear();
			this.slashCache.clear();
		}
	}

	/**
	 * Park the currently rendered tab's draft into its TabState without waiting
	 * for a tab switch. Used before tabs are torn down programmatically (the
	 * packages-changed restart), where the normal switch-path park would find
	 * the old tab already gone.
	 */
	flushDraft(): void {
		const prev = this.lastTabId ? store.tabs.get(this.lastTabId) : undefined;
		if (!prev) return;
		prev.draft = this.draftText();
		prev.draftAttachments = [...this.attachments];
		prev.draftFolders = [...this.folderPaths];
	}

	private syncToolbar(active: TabState | undefined): void {
		// Permission chip in the meta band: the mode is tab state (set at
		// create), so it shows from the first moment — no session required.
		// The session profile lives here now, not on the tab pill.
		this.profileBtn.hidden = !active;
		this.profileBtn.textContent = `● ${active?.profileName ?? "profile"} ▾`;
		this.profileBtn.title = active?.profileName
			? `Session profile: ${active.profileName} — click to switch this tab's profile`
			: "Session profile";
		this.profileBtn.disabled = !active;
		this.permissionBtn.hidden = !active;
		const mode = active?.permissionMode ?? "bypass";
		const permissionUi = PERMISSION_UI[mode];
		this.permissionBtn.textContent = `${permissionUi.chip} ▾`;
		this.permissionBtn.title = `${permissionUi.chip} — ${permissionUi.hint} (Shift+Tab cycles)`;
		this.permissionBtn.classList.toggle("permission-acceptEdits", mode === "acceptEdits");
		this.permissionBtn.classList.toggle("permission-auto", mode === "auto");
		this.permissionBtn.classList.toggle("permission-plan", mode === "plan");
		const model = active?.meta?.model;
		this.modelBtn.textContent = `◈ ${model ? shortModel(model) : "Model"}`;
		this.modelBtn.title = model ? `Model — ${model}` : "Pick the session model";
		this.modelBtn.disabled = !active;
		this.thinkingBtn.textContent = active?.meta ? `✦ ${active.meta.thinkingLevel}` : "✦ Thinking";
		this.thinkingBtn.disabled = !active;
		this.skillsBtn.disabled = !active;
		if (active?.compacting) {
			this.compactBtn.textContent = "✕ Abort compaction";
			this.compactBtn.classList.add("composer-chip-danger");
		} else {
			this.compactBtn.textContent = "⤓ Compact";
			this.compactBtn.classList.remove("composer-chip-danger");
		}
		this.compactBtn.disabled = !active;
		const blocksHidden = active ? !active.showBlocks : false;
		this.blocksBtn.classList.toggle("on", !blocksHidden);
		this.blocksBtn.classList.toggle("blocks-off", blocksHidden);
		this.blocksBtn.setAttribute("aria-pressed", blocksHidden ? "false" : "true");
		this.blocksBtn.title = blocksHidden
			? "Thinking and tool blocks are hidden — click to show them (⌘⇧H)"
			: "Hide thinking and tool blocks ⌘⇧H (a spinner shows while the agent runs)";
		this.blocksBtn.disabled = !active;
		const usage = active?.meta?.contextUsage;
		if (usage && usage.percent !== null) {
			const percent = usage.percent;
			this.ctxLabel.textContent = `${percent >= 10 ? percent.toFixed(0) : percent.toFixed(1)}%`;
			this.ctxFill.style.width = `${Math.min(100, percent)}%`;
			this.ctxChip.classList.toggle("ctx-chip-warn", percent >= 80);
			this.ctxChip.classList.toggle("ctx-chip-danger", percent >= 95);
			this.ctxChip.title = `context: ${usage.tokens === null ? "?" : formatTokens(usage.tokens)} / ${formatTokens(usage.contextWindow)} tokens`;
		} else {
			this.ctxLabel.textContent = "—";
			this.ctxFill.style.width = "0%";
			this.ctxChip.classList.remove("ctx-chip-warn", "ctx-chip-danger");
			this.ctxChip.title = "context usage unknown (send a message to measure)";
		}
		this.renderQueueStatus(active);
		this.renderUsage(active);
	}

	/** True while the chat box owns the keyboard — the external-editor chord
	 *  (⌘⌥E) is gated on this so it can't fire from the search bar, file tree,
	 *  etc. */
	isFocused(): boolean {
		return document.activeElement === this.textarea;
	}

	/** Jump the caret into the chat box (View > Focus Chat Box, ⌥⌘C). No-op when
	 *  disabled — with no tab open the textarea isn't focusable anyway. */
	focus(): void {
		this.textarea.focus();
		// Land the caret at the end of the draft instead of wherever the last
		// blur left it, so the chord doubles as "resume typing".
		this.textarea.setSelectionRange(this.textarea.value.length, this.textarea.value.length);
	}
}
