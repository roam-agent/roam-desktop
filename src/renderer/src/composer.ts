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

import { onLocaleChange, t } from "../../shared/i18n/index.ts";
import { MAX_ATTACHMENTS } from "../../shared/attachments.ts";
import { basename, renderAttachChips } from "./attachment-chips.ts";
import type {
	ChatMessageDTO,
	CommandDTO,
	DirEntryDTO,
	ModelRefDTO,
	PermissionMode,
	ProfilesDataDTO,
	SkillDTO,
} from "../../shared/ipc-types.ts";
import { Completion, paperclipSvg } from "./completion.ts";
import { commitAtCaret, DictationControl } from "./dictation.ts";
import type { Dialogs } from "./dialogs.ts";
import { icon } from "./icons.ts";
import { formatTokens, isRemoteTab, store, type TabState } from "./store.ts";
import { tabPort } from "./tab-port.ts";
import { searchSvg } from "./message-search.ts";

/** Renderer-side guard, kept in sync with the main-process inbox cap. */
const MAX_DND_SAVE_BYTES = 25 * 1024 * 1024;

/** Shift+Tab cycles forward through this order (the SDK's canonical order). */
export const PERMISSION_ORDER: PermissionMode[] = ["bypass", "acceptEdits", "auto", "plan"];
/** Right-hand hints for the thinking menu, keyed by the SDK's level ids.
 *  A function, not a table: a module-level label map would freeze whatever
 *  language was active when the bundle loaded, and the menu is rebuilt per open. */
function thinkingHint(level: string): string {
	switch (level) {
		case "off":
			return t("comp.think.off");
		case "minimal":
			return t("comp.think.minimal");
		case "low":
			return t("comp.think.low");
		case "medium":
			return t("comp.think.medium");
		case "high":
			return t("comp.think.high");
		default:
			return "";
	}
}

/** Row glyph per model family: fast Haiku gets the ⚡, OpenAI-style ids a
 *  cube, reasoning Claude models the spark. */
function modelGlyph(model: string): string {
	const id = model.toLowerCase();
	if (id.includes("haiku") || id.includes("mini")) return "bolt";
	if (id.startsWith("gpt") || id.includes("codex") || id.startsWith("o1") || id.startsWith("o3")) return "cube";
	return "sparkle";
}

/** Chip label + one-line hint for a permission mode.
 *  A function for the same reason as `thinkingHint`: the chip is read on every
 *  locale change, so a frozen table would keep the old language. */
export function permissionUi(mode: PermissionMode): { chip: string; hint: string } {
	// Plain text glyphs in the catalogue — ⚡ and ⏸ would render as fixed-color
	// emoji and ignore the chip's CSS tint.
	switch (mode) {
		case "acceptEdits":
			return { chip: t("comp.perm.acceptEdits.chip"), hint: t("comp.perm.acceptEdits.hint") };
		case "auto":
			return { chip: t("comp.perm.auto.chip"), hint: t("comp.perm.auto.hint") };
		case "plan":
			return { chip: t("comp.perm.plan.chip"), hint: t("comp.perm.plan.hint") };
		default:
			return { chip: t("comp.perm.bypass.chip"), hint: t("comp.perm.bypass.hint") };
	}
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

export class Composer {
	private textarea: HTMLTextAreaElement;
	private root: HTMLElement;
	private box: HTMLElement;
	private button: HTMLButtonElement;
	private attachButton: HTMLButtonElement;
	private sessionMenuBtn: HTMLButtonElement;
	private editorBtn: HTMLButtonElement;
	/** The OS recognizer's one handle in the box (mic + listening row). */
	private dictate!: DictationControl;
	private searchBtn: HTMLButtonElement;
	private actions: TabActions | null = null;
	private attachmentsRow: HTMLElement;
	/** The "@" picker and "/" menu for this box (shared with the startup card). */
	private completion: Completion;
	private attachments: string[] = [];
	/** Folder-ness is only known when picked from the @-menu (drives 📁 chips). */
	private folderPaths = new Set<string>();
	/** TUI-builtin parity: "/compact" and "/export" are intercepted at submit
	 *  and never reach session.prompt(), so they are merged into the menu
	 *  client-side (the SDK only lists the commands prompt() can execute). */
	private static readonly BUILTIN_SLASH: CommandDTO[] = [
		{ name: "compact", description: t("comp.slash.compact"), source: "builtin" },
		{ name: "export", description: t("comp.slash.export"), source: "builtin" },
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
		this.textarea.placeholder = t("comp.placeholder");
		this.textarea.title = t("comp.placeholderHint");
		// Fixed 3-line box; overflow scrolls inside the textarea (no autosize).
		this.textarea.rows = 3;

		this.attachButton = document.createElement("button");
		this.attachButton.className = "composer-attach";
		this.attachButton.title = t("comp.attach");
		this.attachButton.append(paperclipSvg());

		this.sessionMenuBtn = document.createElement("button");
		this.sessionMenuBtn.className = "composer-attach composer-session-menu";
		this.sessionMenuBtn.textContent = "⋯";
		this.sessionMenuBtn.title = t("comp.sessionActions");
		this.sessionMenuBtn.addEventListener("click", () => this.openSessionMenu(this.sessionMenuBtn));

		this.editorBtn = document.createElement("button");
		this.editorBtn.className = "composer-attach composer-editor-btn";
		this.editorBtn.textContent = "✎";
		this.editorBtn.title = t("comp.editor");
		this.editorBtn.addEventListener("click", () => void this.editExternally());

		// Transcript search lives in the chat pane, but its trigger sits with the
		// rest of the strip chrome so the row reads as one button set.
		this.searchBtn = document.createElement("button");
		this.searchBtn.className = "composer-attach composer-search-btn";
		// Authored in glyph form only: tooltip.ts re-renders it as "Ctrl+F" on
		// Windows/Linux, so the PC spelling must not be written out here too.
		this.searchBtn.title = t("comp.search");
		this.searchBtn.append(searchSvg());
		this.searchBtn.addEventListener("click", () => {
			const tab = store.active;
			if (!tab) return;
			this.actions?.search(tab);
		});

		this.button = document.createElement("button");
		this.button.className = "composer-send";
		this.button.textContent = t("comp.send");

		// Agent work-block visibility: thinking blocks and all tool activity.
		// Hidden blocks are replaced by a "Running…" spinner while a turn streams.
		this.blocksBtn = document.createElement("button");
		this.blocksBtn.className = "composer-icon-btn blocks-btn";
		// The prototype's stacked-diamonds glyph: the work-block layer stack.
		// Same 16px optical size as the attach/pencil/search glyphs beside it.
		this.blocksBtn.append(icon("layers"));
		this.blocksBtn.title = t("comp.blocksTitle");
		this.blocksBtn.setAttribute("aria-label", t("comp.blocksAria"));
		this.blocksBtn.addEventListener("click", () => this.toggleBlocks());

		// Steer ⇄ Queue: the delivery mode for the NEXT message while a turn runs.
		// Idle turns have no choice to make, so the switch is hidden then and a
		// plain ⏎ just sends.
		this.deliverEl = document.createElement("div");
		this.deliverEl.className = "deliver";
		this.deliverEl.setAttribute("role", "radiogroup");
		this.deliverEl.setAttribute("aria-label", t("comp.deliverMode"));
		this.deliverEl.hidden = true;
		for (const mode of ["steer", "followUp"] as const) {
			const item = document.createElement("button");
			item.className = "deliver-item";
			item.dataset.mode = mode === "steer" ? "steer" : "queue";
			item.setAttribute("role", "radio");
			item.setAttribute("aria-checked", mode === "steer" ? "true" : "false");
			item.textContent = mode === "steer" ? t("comp.steer") : t("comp.queue");
			item.title =
				mode === "steer"
					? t("comp.steerHint")
					: t("comp.queueHint");
			item.addEventListener("click", () => this.setSendMode(mode));
			this.deliverButtons.push(item);
			this.deliverEl.append(item);
		}

		// Pending-message status: shows the mode for the next message and the
		// number still queued; the ✕ drops them. Lives in the queue row above the
		// box, not in either band — it reports the turn in flight, not the draft.
		this.queueChip = this.chipButton("⇢", t("comp.queueStatus"), () => {
			this.setSendMode(this.sendMode === "steer" ? "followUp" : "steer");
		});
		this.queueChip.hidden = true;
		this.queueClearBtn = this.chipButton("✕", t("comp.queueClear"), () => {
			// The queue lives in the host that runs the turn: a remote port has none
			// here, so it resolves null and nothing is sent.
			void tabPort(store.active)?.clearQueue().catch((err) => this.showError(err));
		});
		this.queueClearBtn.hidden = true;

		this.attachmentsRow = document.createElement("div");
		this.attachmentsRow.className = "composer-attachments";
		this.attachmentsRow.hidden = true;

		this.completion = new Completion({
			textarea: this.textarea,
			// The @-picker is cwd-rooted (the shell lists, main guards traversal);
			// listings/commands follow the active tab, so the closures read the store
			// at call time and the caches are dropped on every tab switch. Both come
			// from the tab's port: a folder on this disk, or the folder of the machine
			// that owns the session — the same shape either way.
			listDir: (dir, filter) =>
				tabPort(store.active)?.listDir(dir, filter) ?? Promise.resolve({ entries: [], truncated: false }),
			listCommands: (): Promise<CommandDTO[]> =>
				tabPort(store.active)?.listCommands() ?? Promise.resolve([] as CommandDTO[]),
			builtinSlash: Composer.BUILTIN_SLASH,
			// The picker already spliced `@relPath` into the box; the chip is the
			// local half, so only a port that can attach files adds it.
			onAttach: (entry) => {
				if (tabPort(store.active)?.canAttach) this.addAttachment(entry.absPath, entry.isDir);
			},
		});
		this.attachButton.addEventListener("click", () => void this.pickFiles());
		this.textarea.addEventListener("keydown", (e) => {
			if (e.isComposing) return;
			// A recording owns ⏎ and esc before the box's own meanings do: ⏎ ends the
			// recording (never sends), esc throws it away.
			if (this.dictate.handleKeydown(e)) return;
			if (this.completion.handleKeydown(e)) return;
			if (this.handleHistoryKeydown(e)) return;
			if (e.key === "Escape" && store.active?.streaming) {
				e.preventDefault();
				void tabPort(store.active)?.abort();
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
			this.completion.update();
		});
		// Caret moves (click / arrows) do not fire input; the token must follow it.
		this.textarea.addEventListener("click", () => {
			this.completion.update();
		});
		this.textarea.addEventListener("keyup", (e) => {
			if (e.key.startsWith("Arrow")) {
				this.completion.update();
			}
		});
		this.button.addEventListener("click", () => {
			if (store.active?.streaming) void tabPort(store.active)?.abort();
			else this.submit();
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
		// The mic sits with the draft's other verbs (attach · editor · search): it
		// edits the words you are about to send, not the session they go to.
		this.dictate = new DictationControl({ commit: (text) => this.commitDictation(text) });
		const actions = document.createElement("div");
		actions.className = "composer-actions";
		const actionSpacer = document.createElement("span");
		actionSpacer.className = "toolbar-spacer";
		actions.append(
			this.blocksBtn,
			this.attachButton,
			this.dictate.mic,
			this.editorBtn,
			this.searchBtn,
			this.sessionMenuBtn,
			actionSpacer,
			this.deliverEl,
			this.button,
		);
		const box = document.createElement("div");
		box.className = "composer-box";
		box.append(this.dictate.row, this.textarea, meta, actions);
		this.box = box;
		this.root = root;
		// Queue status sits ABOVE the box, not in either band: it reports pending
		// messages, which belong to the turn in flight rather than to the draft.
		this.queueRow = document.createElement("div");
		this.queueRow.className = "composer-queue-row";
		this.queueRow.hidden = true;
		this.queueRow.append(this.queueChip, this.queueClearBtn);
		root.append(this.attachmentsRow, this.completion.atMenu, this.completion.slashMenu, this.queueRow, box);
		this.wireDropAndPaste();
		window.addEventListener("keydown", (e) => {
			if (e.key !== "Tab" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
			// Reverse-tab stays functional inside the extension dialogs' modals.
			if (document.querySelector(".dialog-overlay") || !store.active) return;
			e.preventDefault();
			this.cyclePermissionMode();
		});
		// A live language switch re-labels the chrome in place. `sync()` already owns
		// every chip that carries state, so `relabel()` only redoes the labels set
		// once here and then hands off to it.
		onLocaleChange(() => this.relabel());
	}

	/**
	 * Re-apply the labels the constructor set once, then let `sync()` redo the
	 * stateful chips. Kept separate so nothing has to re-create the composer (and
	 * lose the draft) to change language.
	 */
	relabel(): void {
		this.textarea.title = t("comp.placeholderHint");
		this.attachButton.title = t("comp.attach");
		this.sessionMenuBtn.title = t("comp.sessionActions");
		this.editorBtn.title = t("comp.editor");
		this.searchBtn.title = t("comp.search");
		this.blocksBtn.title = t("comp.blocksTitle");
		this.blocksBtn.setAttribute("aria-label", t("comp.blocksAria"));
		this.deliverEl.setAttribute("aria-label", t("comp.deliverMode"));
		for (const item of this.deliverButtons) {
			const steer = item.dataset.mode === "steer";
			item.textContent = steer ? t("comp.steer") : t("comp.queue");
			item.title = steer ? t("comp.steerHint") : t("comp.queueHint");
		}
		this.queueChip.title = t("comp.queueStatus");
		this.queueClearBtn.title = t("comp.queueClear");
		this.modelBtn.title = t("comp.modelPick");
		this.thinkingBtn.title = t("comp.thinkingPick");
		this.skillsBtn.title = t("comp.skillsPick");
		this.compactBtn.title = t("comp.compactPick");
		this.profileBtn.title = t("comp.profilePick");
		this.dictate.relabel();
		this.sync();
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
		this.modelBtn = this.chipButton(t("comp.modelChip"), t("comp.modelPick"), () => void this.pickModel().catch((err) => this.showError(err)));
		this.thinkingBtn = this.chipButton(t("comp.thinkingChip"), t("comp.thinkingPick"), () => this.pickThinking());
		const sep = document.createElement("span");
		sep.className = "toolbar-sep";
		const spacer = document.createElement("span");
		spacer.className = "toolbar-spacer";
		this.skillsBtn = this.chipButton(t("comp.skillsChip"), t("comp.skillsPick"), () => this.toggleSkills());
		this.skillsBtn.classList.add("chip-skills");
		// Compact is a slash command (`/compact`); keeping a dedicated chip in the
		// quiet band would give a rare one-shot action the same weight as the model.
		this.compactBtn = this.chipButton(t("comp.compactChip"), t("comp.compactPick"), () => void this.onCompact().catch((err) => this.showError(err)));
		this.compactBtn.hidden = true;
		this.profileBtn = this.chipButton(t("comp.profileChip"), t("comp.profilePick"), () => this.pickProfile());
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
		const rows: HTMLElement[] = [this.chipHead(t("comp.profileHead"))];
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
		if (names.length === 0) rows.push(this.chipLabel(t("comp.noProfiles")));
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
		item(t("comp.menu.rename"), () => actions.rename(tab));
		item(t("comp.menu.clone"), () => actions.clone(tab), {
			disabled: !persisted,
			title: persisted ? t("comp.menu.cloneTip") : t("comp.menu.afterFirstReply"),
		});
		// A cowork tab has no folder to move to — the workspace it runs in is the
		// point of the kind — so the row is disabled with the reason, rather than
		// opening a Finder panel whose answer the host will refuse.
		item(t("comp.menu.cd"), () => actions.changeFolder(tab), {
			disabled: tab.kind === "cowork",
			title: tab.kind === "cowork" ? t("comp.menu.cdCowork") : undefined,
		});
		item(t("comp.menu.fork"), () => actions.forkMessage(tab));
		item(t("comp.menu.rewind"), () => actions.rewind(tab));
		item(t("comp.menu.export"), () => actions.exportSession(tab), {
			disabled: !persisted,
			title: persisted ? t("comp.menu.exportTip") : t("comp.menu.afterFirstReply"),
		});
		const sepRow = document.createElement("div");
		sepRow.className = "profile-menu-sep";
		menu.append(sepRow);
		item(t("comp.menu.init"), () => actions.createAgentsMd(tab));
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
			const ui = permissionUi(mode);
			const row = document.createElement("div");
			row.className = "profile-menu-item";
			row.textContent = ui.chip;
			row.title = t("comp.permMenuTip", {
				chip: ui.chip,
				hint: ui.hint,
				mode: mode === "acceptEdits" ? "accept-edits" : mode,
			});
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
		// The mode is a property of the session's own machine, which runs every turn
		// under it; the chip here only mirrors what that machine reports.
		if (this.refuseRemote()) return;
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
	 * A remote tab is prompt-only here: its model, permission mode, compaction and
	 * bash runs happen inside the session on the machine that owns it. Anything
	 * that would need a local session says so instead of firing an IPC call for a
	 * tab id main has never heard of. (Operations that have a remote
	 * implementation — files, skills, rename, clone, /cd, /export — go through
	 * TabPort and never reach this guard.)
	 */
	private refuseRemote(): boolean {
		const tab = store.active;
		if (!isRemoteTab(tab)) return false;
		this.dialogs.notify(t("remote.localOnly", { device: tab.remote.deviceName }), "info", 5000);
		return true;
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
		// Model and thinking level are read from the profile that lives over there;
		// switching them from here would silently be a no-op on the wrong machine.
		if (this.refuseRemote()) return;
		const menu = this.openChipMenu(this.modelBtn, 288);
		const loading = this.chipLabel(t("comp.modelsLoading"));
		menu.append(this.chipHead(t("model.available")), loading);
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
		const rows: HTMLElement[] = [this.chipHead(t("model.available"))];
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
		if (models.length === 0) rows.push(this.chipLabel(t("comp.noProfileModels")));
		rows.push(
			this.chipSeparator(),
			this.chipRow({ iconName: "bolt", label: t("comp.modelCycle"), run: () => void this.chooseModel(tab, "") }),
			this.chipRow({ iconName: "gear", label: t("comp.manageModels"), run: () => void window.pi.openSubWindow("settings") }),
		);
		menu.replaceChildren(...rows);
	}

	private async chooseModel(tab: TabState, ref: string): Promise<void> {
		this.closeChipMenu();
		if (this.refuseRemote()) return;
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
			this.dialogs.notify(t("comp.noThinking"), "info");
			return;
		}
		const current = tab.meta?.thinkingLevel;
		const menu = this.openChipMenu(this.thinkingBtn, 262);
		const rows: HTMLElement[] = [this.chipHead(t("comp.thinkingLevel"))];
		for (const level of levels) {
			rows.push(
				this.chipRow({
					iconName: level === "off" ? "dot" : level === "high" ? "layers" : "bot",
					label: level,
					hint: thinkingHint(level),
					checked: level === current,
					run: () => void this.chooseThinking(tab, level),
				}),
			);
		}
		rows.push(
			this.chipSeparator(),
			this.chipRow({ iconName: "info", label: t("comp.thinkingFolded"), hint: t("comp.thinkingFoldedSub"), disabled: true }),
		);
		menu.replaceChildren(...rows);
	}

	private async chooseThinking(tab: TabState, level: string): Promise<void> {
		this.closeChipMenu();
		if (this.refuseRemote()) return;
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
		popover.textContent = t("comp.skillsLoading");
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
		// Skills are the session machine's own files: the port answers with what
		// that machine would show in its own composer.
		void (tabPort(tab)?.listSkills() ?? Promise.resolve([] as SkillDTO[]))
			.then((skills) => {
				if (!this.skillsPopover || store.activeTabId !== requestTab) return;
				this.renderSkills(skills, popover);
			})
			.catch((err) => this.showError(err));
	}

	private renderSkills(skills: SkillDTO[], popover: HTMLElement): void {
		if (skills.length === 0) {
			popover.replaceChildren(this.skillRow(t("comp.noSkills"), "", () => {}));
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
		this.completion.noteMention(inline);
		// Otherwise the menu reopens on the inserted text and swallows the next key.
		this.completion.suppressNext();
		const value = this.textarea.value;
		const caret = this.textarea.selectionStart ?? value.length;
		// A reference glued to a word would read as part of it.
		const gap = caret > 0 && !/\s/.test(value.slice(caret - 1, caret)) ? " " : "";
		this.textarea.value = value.slice(0, caret) + gap + inline + value.slice(this.textarea.selectionEnd ?? caret);
		const next = caret + gap.length + inline.length;
		this.textarea.setSelectionRange(next, next);
		// Only a port that can attach files adds a chip; on a remote tab the mention
		// alone tells the agent there which file is meant.
		if (tabPort(store.active)?.canAttach) this.addAttachment(entry.absPath, entry.isDir);
		this.textarea.focus();
	}

	/**
	 * A finished dictation joins the draft **at the caret**, the way typing would:
	 * space-padded so it never glues itself to a word on either side, and left with
	 * the caret just after it so typing continues from the words it added.
	 */
	private commitDictation(text: string): void {
		commitAtCaret(this.textarea, text);
		this.completion.update();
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
			t("comp.compactPick"),
			"",
			t("comp.compactFocus"),
		);
		if (instructions === undefined) return;
		await this.runCompact(instructions || undefined);
	}

	/** Compact now with optional focus instructions, or abort a running
	 *  compaction. Shared by the toolbar chip and the typed "/compact". */
	private async runCompact(instructions?: string): Promise<void> {
		const tab = store.active;
		if (!tab) return;
		// Compaction happens inside the owning session and is triggered there.
		if (this.refuseRemote()) return;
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
		const modeLabel = this.sendMode === "steer" ? t("comp.steerLabel") : t("comp.followUpLabel");
		this.queueChip.textContent = `⇢ ${t("comp.queuedChip", { count: queued })}`;
		const lines: string[] = [];
		for (const text of steering) lines.push(`${t("comp.steerLine")}: ${text}`);
		for (const text of followUp) lines.push(`${t("comp.followUpLine")}: ${text}`);
		// Honest about *when* the next send runs: steering waits for a turn
		// boundary (far away behind long tool loops), follow-up waits for the
		// agent to stop (may never come during an endless tool loop).
		const when =
			this.sendMode === "steer"
				? t("comp.steerSub")
				: t("comp.queueSub");
		this.queueChip.title = `${t("comp.queueTip", { count: queued, mode: modeLabel, when })}${lines.length ? `\n\n${lines.join("\n")}` : ""}`;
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
				this.dialogs.notify(t("comp.attachNoTab"), "info");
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
				this.dialogs.notify(t("comp.attachNoTab"), "info");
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
			this.dialogs.notify(
				t("comp.tooLarge", { name: file.name, max: Math.round(MAX_DND_SAVE_BYTES / (1024 * 1024)) }),
				"error",
			);
			return;
		}
		try {
			const dataUrl = await fileToDataUrl(file);
			this.addAttachment(await window.pi.saveAttachment(file.name, dataUrl));
		} catch (err) {
			this.dialogs.notify(`${t("comp.attachFailed", { name: file.name })}: ${String((err as Error).message ?? err)}`, "error");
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
		renderAttachChips(this.attachmentsRow, this.attachments, {
			folders: this.folderPaths,
			onRemove: (path) => this.removeAttachment(path),
		});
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
			this.completion.close();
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
			// Same gate as the ⋯ row: there is no transcript file to dump yet. (The
			// write itself belongs to the tab's port, so a remote tab exports on the
			// machine that holds the session.)
			if (tab && tab.meta?.persisted !== true) {
				this.dialogs.notify(t("comp.exportNeedsTranscript"), "info");
				return;
			}
			this.textarea.value = "";
			this.endHistoryWalk();
			this.completion.close();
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
					this.dialogs.notify(t("comp.bashHasAttachments"), "error");
					return;
				}
				if (store.hasRunningBash(store.activeTabId)) {
					this.dialogs.notify(t("comp.bashRunning"), "error");
					return;
				}
				this.textarea.value = "";
				this.endHistoryWalk();
				this.completion.close();
				void this.runBash(store.activeTabId, command, excludeFromContext);
				return;
			}
		}
		// Attachments are files on the local disk, so only a port that can attach
		// accepts them; a remote prompt arrives on the target as text only.
		const canAttach = tabPort(store.active)?.canAttach !== false;
		if (!canAttach && (this.attachments.length > 0 || this.folderPaths.size > 0)) {
			this.dialogs.notify(t("remote.attachmentsOff"), "info", 5000);
			return;
		}
		const attachments = canAttach ? this.attachments : [];
		const mode = canAttach && store.active?.streaming ? this.sendMode : undefined;
		this.textarea.value = "";
		this.endHistoryWalk();
		this.attachments = [];
		this.folderPaths.clear();
		this.completion.close();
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
		if (isRemoteTab(store.tabs.get(tabId))) {
			this.refuseRemote();
			return;
		}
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
			this.button.title = t("comp.stopTip");
			this.button.classList.add("composer-stop");
		} else {
			this.button.textContent = "↑";
			this.button.title = t("comp.sendTip");
			this.button.classList.remove("composer-stop");
		}
		if (active) {
			// A cowork tab has no CWD to name — its workspace is a scratch folder
			// Roam made, not the user's choice, so the prompt names the kind instead.
			this.textarea.placeholder =
				active.kind === "cowork"
					? t("comp.placeholderCowork")
					: t("comp.placeholderProject", { cwd: active.cwd });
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
			this.completion.reset();
			this.closeSkills();
			this.endHistoryWalk();
			this.history = [];
			this.historyKey = "";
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
		this.profileBtn.textContent = `● ${active?.profileName ?? t("comp.profileFallback")} ▾`;
		this.profileBtn.title = active?.profileName
			? `Session profile: ${active.profileName} — click to switch this tab's profile`
			: t("comp.profileHead");
		this.profileBtn.disabled = !active;
		this.permissionBtn.hidden = !active;
		const mode = active?.permissionMode ?? "bypass";
		const perm = permissionUi(mode);
		this.permissionBtn.textContent = `${perm.chip} ▾`;
		this.permissionBtn.title = t("comp.permChipTip", { chip: perm.chip, hint: perm.hint });
		this.permissionBtn.classList.toggle("permission-acceptEdits", mode === "acceptEdits");
		this.permissionBtn.classList.toggle("permission-auto", mode === "auto");
		this.permissionBtn.classList.toggle("permission-plan", mode === "plan");
		const model = active?.meta?.model;
		this.modelBtn.textContent = `◈ ${model ? shortModel(model) : t("comp.modelFallback")}`;
		this.modelBtn.title = model ? t("comp.modelTip", { model }) : t("comp.modelPick");
		this.modelBtn.disabled = !active;
		this.thinkingBtn.textContent = active?.meta ? `✦ ${active.meta.thinkingLevel}` : t("comp.thinkingChip");
		this.thinkingBtn.disabled = !active;
		this.skillsBtn.disabled = !active;
		// A browsed file on this disk cannot ride a remote prompt (only text crosses
		// the wire), so a port that cannot attach leaves the picker off; @ mentions
		// and the Files panel still reach that machine's files by name.
		this.attachButton.disabled = !active || !tabPort(active)?.canAttach;
		if (active?.compacting) {
			this.compactBtn.textContent = t("comp.abortCompact");
			this.compactBtn.classList.add("composer-chip-danger");
		} else {
			this.compactBtn.textContent = t("comp.compactChip");
			this.compactBtn.classList.remove("composer-chip-danger");
		}
		this.compactBtn.disabled = !active;
		const blocksHidden = active ? !active.showBlocks : false;
		this.blocksBtn.classList.toggle("on", !blocksHidden);
		this.blocksBtn.classList.toggle("blocks-off", blocksHidden);
		this.blocksBtn.setAttribute("aria-pressed", blocksHidden ? "false" : "true");
		this.blocksBtn.title = blocksHidden
			? t("comp.blocksHidden")
			: t("comp.blocksShown");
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
			this.ctxChip.title = t("comp.ctxUnknown");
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
