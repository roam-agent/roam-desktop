/**
 * Blank launch state — the prototype's startup pane. A centered orb + wordmark,
 * one prompt card (textarea, tool row, primary button), and three context
 * cards that say what the session will start with: folder, profile · model,
 * permission mode. All three are live pickers, so nothing has to be fixed up
 * after the session opens.
 *
 * The textarea completes like the composer's: "@" browses the chosen folder and
 * "/" lists the prompt templates + skills a session there would offer (scanned
 * main-side, since no session exists yet to list commands from). There are no
 * insert-a-character buttons — typing the trigger is the only gesture.
 *
 * The box answers the composer's keys, not just its Enter: Shift+Tab cycles the
 * permission card, ↑/↓ recall prompts sent so far (there is no transcript here
 * yet, so the host's recent-prompt list stands in for it), and ⌘⌥E round-trips
 * the draft through the external editor.
 *
 * This pane never opens a native picker on its own — the folder card does that
 * on click. Starting a new chat while other sessions are open keeps the legacy
 * behaviour (⌘N picks a folder first) and lives in main.ts.
 */

import { onLocaleChange, t } from "../../shared/i18n/index.ts";
import type { TabKind } from "../../shared/ipc-types.ts";
import { MAX_ATTACHMENTS } from "../../shared/attachments.ts";
import { renderAttachChips } from "./attachment-chips.ts";
import { Completion } from "./completion.ts";
import { notify } from "./dialogs.ts";
import { commitAtCaret, DictationControl } from "./dictation.ts";

export interface NewChatContext {
	/** Absolute working directory the tab will open in. */
	cwd: string;
	/** Profile name the directory resolves to, or null. */
	profile: string | null;
	/** Model that profile will run (display only — Settings owns it). */
	model: string | null;
	/** Permission mode the next session starts in. */
	permission: string;
}

export interface NewChatFormOptions {
	/** Folder / profile / model / permission, resolved by the host. */
	getContext: () => NewChatContext;
	/** Native folder picker; resolves the chosen cwd, or null on cancel. */
	pickFolder: () => Promise<string | null>;
	/** Profiles offered in the profile card's menu. */
	profiles: () => Promise<{ name: string; model: string | null }[]>;
	/** Permission modes offered in the permissions card's menu. */
	permissions: () => { mode: string; label: string; hint: string }[];
	/** Starts the session with the pane's current choices. Attachments travel as
	 *  paths, exactly like a composer send — the host composes the prompt text. */
	start: (opts: {
		prompt: string;
		attachments: string[];
		/** Ignored for a cowork tab: the host mints its own workspace folder. */
		cwd: string;
		kind: TabKind;
		profile: string | null;
		permission: string;
	}) => void;
	/** The pane changed the permission itself (Shift+Tab, card menu) — the host
	 *  keeps it, so a later refresh does not snap the card back to the default. */
	onPermission?: (mode: string) => void;
	/** The pane switched kind. Kind decides the profile (a cowork tab has no folder
	 *  to remember one for), so the host re-resolves it and refreshes the card. */
	onKind?: (kind: TabKind) => void;
}

export class NewChatForm {
	private readonly root: HTMLElement;
	private readonly opts: NewChatFormOptions;
	private readonly textarea: HTMLTextAreaElement;
	private readonly folderValue: HTMLElement;
	private readonly folderCard: HTMLElement;
	private readonly kindSwitch: HTMLElement;
	private readonly primary: HTMLButtonElement;
	/** The mic beside the tools (the card is the blank pane's composer). */
	private dictate!: DictationControl;
	private readonly sub: HTMLElement;
	private readonly hint: HTMLElement;
	/** The tool-row buttons and the three context captions: set once, re-labelled
	 * in place on a live language switch. */
	private readonly attachBtn: HTMLButtonElement;
	private readonly editorBtn: HTMLButtonElement;
	private readonly ctxLabels: HTMLElement[] = [];
	private readonly profileValue: HTMLElement;
	private readonly permissionValue: HTMLElement;
	/** Pending attachments — the composer's chip row, above the box. */
	private readonly attachmentsRow: HTMLElement;
	private readonly card: HTMLElement;
	/** The "@" picker and "/" menu — the composer's, driven by this card's folder. */
	private readonly completion: Completion;
	private cwd: string;
	private profile: string | null;
	/** The picked profile's own model — `getContext().model` describes the pre-pick one. */
	private model: string | null;
	private permission: string;
	/** Project or cowork — chosen *before* any folder, on this pane. */
	private kind: TabKind = "project";
	private attachments: string[] = [];
	private menu: HTMLElement | null = null;
	/** Home directory, once known — the folder card shows `~/…`, not a basename. */
	private home: string | null = null;
	// Prompt-history recall (↑/↓, caret at the top of an empty box). The list is
	// what was sent from any tab — recorded main-side, since this pane has no
	// transcript of its own yet.
	private history: string[] = [];
	private historyLoaded = false;
	/** Index into `history` while walking, or `history.length` = the live draft. */
	private historyIndex: number | null = null;
	/** Draft parked when a walk started, restored past the newest entry. */
	private historyStash = "";

	constructor(root: HTMLElement, opts: NewChatFormOptions) {
		this.root = root;
		this.opts = opts;
		const ctx = opts.getContext();
		this.cwd = ctx.cwd;
		this.profile = ctx.profile;
		this.model = ctx.model;
		this.permission = ctx.permission;

		const orb = el("div", "nc-orb", "R");
		const head = el("div", "nc-head");
		this.sub = el(
			"div",
			"nc-sub",
			t("nc.folderSub")
		);
		head.append(orb, el("div", "nc-title", "Roam"), this.sub);

		// Kind first, folder second: a cowork tab has no folder to choose at all, so
		// the choice cannot live behind the folder picker. Tab (and ←/→, Space)
		// switch it — the pane's other keys belong to the composer's contract, and
		// this one is the pane's own.
		this.kindSwitch = el("div", "nc-kind");
		this.kindSwitch.setAttribute("role", "radiogroup");
		this.kindSwitch.setAttribute("aria-label", t("nc.kind"));
		for (const kind of ["project", "cowork"] as const) {
			const opt = el("button", "nc-kind-opt") as HTMLButtonElement;
			opt.type = "button";
			opt.dataset.kind = kind;
			opt.setAttribute("role", "radio");
			opt.append(svg(kind === "cowork" ? "sparkle" : "folder", "sm"));
			opt.append(el("span", "nc-kind-label", kind === "cowork" ? "Cowork" : "Project"));
			if (kind === "cowork") opt.title = t("nc.coworkSub");
			opt.addEventListener("click", () => this.setKind(kind));
			this.kindSwitch.append(opt);
		}

		const card = el("div", "nc-card");
		this.card = card;
		this.textarea = document.createElement("textarea");
		this.textarea.className = "nc-input";
		this.textarea.placeholder = t("nc.question");
		this.textarea.rows = 3;
		this.textarea.setAttribute("aria-label", t("nc.promptAria"));

		// Tool row: what a session-less card can still do — attach, and the primary
		// action. Completion comes from typing "@"/"/" in the box (wired below):
		// there are no insert-a-character buttons here.
		const tools = el("div", "nc-tools");
		const attach = this.tool("clip", t("nc.attach"), () => void this.attach());
		this.attachBtn = attach;
		// The composer's ✎ sits beside its paperclip, and this card is the blank pane's
		// composer: a draft started here takes the same round trip through the external
		// editor (⌘⌥E is routed to this pane by main.ts, so the button and the chord
		// answer the same question — reachable before the chord is remembered).
		const editor = this.tool("pencil", t("comp.editor"), () => void this.editExternally());
		this.editorBtn = editor;
		// A first prompt is dictated as often as typed: the card is the blank pane,
		// so the mic has to be here before any session exists. Same contract as the
		// composer's — ⏎ stops and keeps the words, it never starts the chat.
		this.dictate = new DictationControl({
			label: () => t("nc.dictate"),
			commit: (text) => this.commitDictation(text),
		});
		const primary = el("button", "nc-btn") as HTMLButtonElement;
		this.primary = primary;
		primary.type = "button";
		primary.append(t("nc.title"), svg("arrow-up", "sm"));
		primary.addEventListener("click", () => this.submit());
		tools.append(attach, editor, this.dictate.mic, el("span", "nc-spacer"), primary);

		// Attachments are chips, not prompt text: the composer shows what was pasted
		// or dropped as a thumbnailed chip and leaves the box to the words, and a
		// first turn must look like that too — the card used to paste `@<path>` into
		// the box, which read nothing like the tab it was about to become.
		this.attachmentsRow = el("div", "composer-attachments");
		this.attachmentsRow.hidden = true;

		// "@" lists files in the folder the chat will start in; "/" lists the prompt
		// templates and skills that folder/profile resolves — the commands the live
		// session will accept a moment later.
		this.completion = new Completion({
			textarea: this.textarea,
			listDir: (dir, filter) => window.pi.listDirAt(this.cwd, dir, filter),
			listCommands: () => window.pi.startupCommands(this.cwd, this.profile),
			onAttach: (entry) => this.addAttachment(entry.absPath),
		});

		card.append(
			this.attachmentsRow,
			this.dictate.row,
			this.textarea,
			this.completion.atMenu,
			this.completion.slashMenu,
			tools
		);

		this.folderValue = el("div", "nc-ctx-value");
		const folderCard = this.ctxCard("Folder", "folder", this.folderValue, () => void this.chooseFolder());
		this.folderCard = folderCard;
		this.profileValue = el("div", "nc-ctx-value");
		const profileCard = this.ctxCard("Profile", "bot", this.profileValue, () => void this.openProfileMenu());
		this.permissionValue = el("div", "nc-ctx-value");
		const permissionCard = this.ctxCard("Permissions", "shield", this.permissionValue, () =>
			this.openPermissionMenu()
		);
		const ctxRow = el("div", "nc-ctx");
		ctxRow.append(folderCard, profileCard, permissionCard);

		this.hint = el("div", "nc-hint", t("nc.hint"));
		root.append(head, this.kindSwitch, card, this.hint, ctxRow);
		onLocaleChange(() => this.relabel());
		this.textarea.addEventListener("keydown", (event) => {
			// Dictation first: while words are being heard ⏎ ends the recording and
			// esc throws it away, so neither may fall through to "start the chat" or
			// to a completion row. ⌘⇧D toggles from anywhere in the box.
			if (this.dictate.handleKeydown(event)) return;
			// The menus take arrows, Enter/Tab and Escape first: a picked row must win
			// over "start the chat" and over recall.
			if (this.completion.handleKeydown(event)) {
				event.preventDefault();
				return;
			}
			if (this.handleHistoryKeydown(event)) return;
			if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				this.submit();
			}
		});
		// Reverse-tab is the composer's permission chord, so it has to work here too:
		// with no tab open the composer's own listener bails, and this pane is the
		// only thing on screen. Window-level for the same reason as there — the key
		// must not depend on where inside the card focus sits.
		window.addEventListener("keydown", (event) => {
			if (event.key !== "Tab" || event.metaKey || event.ctrlKey || event.altKey) return;
			if (event.isComposing || !this.isVisible() || document.querySelector(".dialog-overlay")) return;
			// A menu owns Tab while it is open (it answers "complete this row").
			if (this.completion.atOpen || this.completion.slashOpen) return;
			event.preventDefault();
			if (event.shiftKey) this.cyclePermission();
			else this.setKind(this.kind === "cowork" ? "project" : "cowork");
		});
		this.textarea.addEventListener("input", () => this.completion.update());
		this.textarea.addEventListener("click", () => this.completion.update());
		this.textarea.addEventListener("keyup", (event) => {
			if (event.key.startsWith("Arrow")) this.completion.update();
		});
		this.wireAttachGestures();
		void window.pi.homeDirectory().then((home) => {
			this.home = home;
			this.render();
		});
		this.render();
	}

	// -- pieces --------------------------------------------------------------

	private tool(glyph: string, tip: string, run: () => void): HTMLButtonElement {
		const btn = el("button", "nc-tool") as HTMLButtonElement;
		btn.type = "button";
		btn.title = tip;
		btn.append(svg(glyph));
		btn.addEventListener("click", run);
		return btn;
	}

	private ctxCard(label: string, glyph: string, value: HTMLElement, run: () => void): HTMLButtonElement {
		const card = el("button", "nc-ctx-card") as HTMLButtonElement;
		card.type = "button";
		const main = el("div", "nc-ctx-main");
		const caption = el("div", "nc-ctx-label", label);
		this.ctxLabels.push(caption);
		main.append(caption, value);
		const chevron = svg("chevron-down");
		chevron.classList.add("nc-ctx-chevron");
		card.append(svg(glyph), main, chevron);
		card.addEventListener("click", (event) => {
			// A picked row bubbles its click up through this card: the row already
			// closed the menu and applied its choice, so re-running the opener here is
			// exactly what left the picker on screen after a selection.
			if ((event.target as Element).closest(".profile-menu")) return;
			// A second click on the card that owns the open menu folds it shut.
			if (this.menu && card.contains(this.menu)) {
				this.closeMenu();
				return;
			}
			run();
		});
		return card;
	}

	/** Anchored menu: the composer's `.profile-menu` list, one row per choice. */
	private openMenu(anchor: HTMLElement, rows: { label: string; hint?: string; current?: boolean; pick: () => void }[]): void {
		this.closeMenu();
		const menu = el("div", "profile-menu nc-menu");
		for (const row of rows) {
			const item = el("div", currentClass(row.current), row.label);
			if (row.hint) item.title = row.hint;
			item.addEventListener("click", () => {
				this.closeMenu();
				row.pick();
			});
			menu.append(item);
		}
		anchor.append(menu);
		this.menu = menu;
		// A click anywhere else closes it; the listener lives only while open.
		const away = (event: MouseEvent): void => {
			const target = event.target as Node | null;
			if (target && menu.contains(target)) return;
			// Mousedown on the card that owns this menu leaves folding to the card's
			// click handler — closing here would let the click reopen it.
			if (target instanceof Element && target.closest(".nc-ctx-card")?.contains(menu)) return;
			this.closeMenu();
		};
		setTimeout(() => document.addEventListener("mousedown", away), 0);
		this.menuCleanup = () => document.removeEventListener("mousedown", away);
	}

	private menuCleanup: (() => void) | null = null;

	private closeMenu(): void {
		this.menu?.remove();
		this.menu = null;
		this.menuCleanup?.();
		this.menuCleanup = null;
	}

	// -- state ---------------------------------------------------------------

	/** Kind is the pane's first answer, so changing it repaints everything that
	 *  depends on it: the folder card, the sub-line, and the primary action. The
	 *  profile follows the kind too, so the card's own pick is dropped and the host
	 *  re-resolves it (cowork → the app default, project → the folder's memory). */
	/** The kind the pane currently has on screen. The host re-resolves the profile
	 *  when the pane appears again (the last tab closed), and the kind is what
	 *  decides which profile that is: cowork → the app default, project → the
	 *  folder's memory. Reading it back keeps the two from drifting. */
	get currentKind(): TabKind {
		return this.kind;
	}

	private setKind(kind: TabKind): void {
		if (kind === this.kind) return;
		this.kind = kind;
		this.profile = null;
		this.model = null;
		this.closeMenu();
		this.opts.onKind?.(kind);
		this.render();
	}

	private render(): void {
		const ctx = this.opts.getContext();
		const cowork = this.kind === "cowork";
		for (const opt of this.kindSwitch.querySelectorAll<HTMLButtonElement>(".nc-kind-opt")) {
			const on = opt.dataset.kind === this.kind;
			opt.classList.toggle("on", on);
			opt.setAttribute("aria-checked", on ? "true" : "false");
		}
		// No folder to show, and nothing it could mean: the card is not rendered
		// for a cowork tab at all (a hidden empty card still reads as a question).
		this.folderCard.hidden = cowork;
		this.sub.textContent = cowork
			? t("nc.coworkFolderSub")
			: t("nc.folderSub");
		this.primary.replaceChildren(cowork ? t("nc.startCowork") : t("nc.title"), svg("arrow-up", "sm"));
		this.hint.textContent = cowork
			? t("nc.hintCowork")
			: t("nc.hintProject");
		this.folderValue.textContent = this.shortPath(this.cwd);
		this.folderValue.title = this.cwd;
		const profile = this.profile ?? ctx.profile;
		const model = profile ? (this.profile ? this.model : ctx.model) : null;
		this.profileValue.textContent = profile
			? model
				? `${profile} · ${model}`
				: profile
			: t("nc.noProfile");
		const mode = this.opts.permissions().find((p) => p.mode === this.permission);
		this.permissionValue.textContent = mode?.label ?? this.permission;
		this.permissionValue.title = mode?.hint ?? "";
		this.renderAttachments();
	}

	/**
	 * Re-label every string this card set once and redraw what `render()` owns.
	 * The card carries its own draft, so a language switch must never rebuild it.
	 */
	relabel(): void {
		this.textarea.placeholder = t("nc.question");
		this.textarea.setAttribute("aria-label", t("nc.promptAria"));
		this.kindSwitch.setAttribute("aria-label", t("nc.kind"));
		const kindTip = this.kindSwitch.querySelector<HTMLElement>('[data-kind="cowork"]');
		if (kindTip) kindTip.title = t("nc.coworkSub");
		this.attachBtn.title = t("nc.attach");
		this.editorBtn.title = t("comp.editor");
		for (const [i, key] of (["nc.folder", "nc.profile", "nc.permissions"] as const).entries()) {
			const caption = this.ctxLabels[i];
			if (caption) caption.textContent = t(key);
		}
		this.dictate.relabel();
		this.render();
	}

	/** Same chips as the composer's — thumbnail, name, ✕ to take it back out. */
	private renderAttachments(): void {
		renderAttachChips(this.attachmentsRow, this.attachments, {
			onRemove: (path) => {
				this.attachments = this.attachments.filter((entry) => entry !== path);
				this.renderAttachments();
			},
		});
	}

	private addAttachment(path: string): void {
		if (!path || this.attachments.includes(path)) return;
		if (this.attachments.length >= MAX_ATTACHMENTS) {
			notify(`Too many attachments (max ${MAX_ATTACHMENTS}).`, "error");
			return;
		}
		this.attachments = [...this.attachments, path];
		this.renderAttachments();
	}

	/** `~/Documents/x/pi-plus-desktop` — the prototype's folder value. */
	private shortPath(path: string): string {
		if (!path) return t("nc.noFolder");
		const home = this.home;
		if (home && (path === home || path.startsWith(`${home}/`))) {
			return `~${path.slice(home.length)}` || "~";
		}
		return path;
	}

	private async attach(): Promise<void> {
		const picked = await window.pi.pickFiles();
		if (!picked || picked.length === 0) return;
		for (const path of picked) this.addAttachment(path);
	}

	/**
	 * Drag a file onto the new-session card, or paste one into it: same result as
	 * the paperclip, chips included. The startup pane owns no session, so a payload
	 * without a real path (a browser image, a clipboard copy) is persisted to the
	 * media inbox first — exactly what the composer's drop/paste path does once a
	 * tab exists.
	 */
	private wireAttachGestures(): void {
		// A screenshot lives only on the clipboard, so paste is the *only* way to
		// attach one here — there is no file to drag. Bound on the card rather than
		// the textarea so the usual target (and any focus inside the card) reaches
		// it; a plain-text paste has no files and flows through untouched.
		this.card.addEventListener("paste", (e) => {
			const files = [...(e.clipboardData?.files ?? [])];
			if (files.length === 0) return;
			e.preventDefault();
			for (const file of files) void this.attachFile(file);
		});

		let depth = 0;
		this.card.addEventListener("dragenter", (e) => {
			if (!e.dataTransfer?.types.includes("Files")) return;
			e.preventDefault();
			depth++;
			this.card.classList.add("composer-drop-active");
		});
		this.card.addEventListener("dragover", (e) => {
			if (!e.dataTransfer?.types.includes("Files")) return;
			e.preventDefault(); // required to allow the drop
			e.dataTransfer.dropEffect = "copy";
		});
		this.card.addEventListener("dragleave", (e) => {
			if (e.relatedTarget && this.card.contains(e.relatedTarget as Node)) return;
			if (--depth <= 0) {
				depth = 0;
				this.card.classList.remove("composer-drop-active");
			}
		});
		this.card.addEventListener("drop", (e) => {
			if (!e.dataTransfer?.types.includes("Files")) return;
			e.preventDefault();
			depth = 0;
			this.card.classList.remove("composer-drop-active");
			for (const file of [...e.dataTransfer.files]) void this.attachFile(file);
			this.textarea.focus();
		});
	}

	private async attachFile(file: File): Promise<void> {
		let path = "";
		try {
			path = window.pi.getPathForFile(file);
		} catch {
			path = "";
		}
		if (!path) {
			if (file.size > 25 * 1024 * 1024) {
				notify(t("nc.tooLarge", { name: file.name }), "error");
				return;
			}
			try {
				const dataUrl = await new Promise<string>((resolve, reject) => {
					const reader = new FileReader();
					reader.onload = () => resolve(String(reader.result));
					reader.onerror = () => reject(reader.error);
					reader.readAsDataURL(file);
				});
				path = await window.pi.saveAttachment(file.name, dataUrl);
			} catch (e) {
				notify(`${t("nc.attachFailed", { name: file.name })}: ${(e as Error)?.message ?? e}`, "error");
				return;
			}
		}
		if (!path) return;
		this.addAttachment(path);
	}

	private async chooseFolder(): Promise<void> {
		const dir = await this.opts.pickFolder();
		if (!dir) return;
		this.cwd = dir;
		// A folder change re-resolves the profile: profiles bind to directories.
		this.profile = this.opts.getContext().profile;
		this.model = this.opts.getContext().model;
		// Both menus are rooted at the old folder (files and the prompt/skill scan),
		// so anything they cached is stale now.
		this.completion.reset();
		this.completion.clearCommands();
		this.render();
	}

	private openProfileMenu(): void {
		void this.opts.profiles().then((profiles) => {
			if (profiles.length === 0) return;
			this.openMenu(
				this.profileValue.parentElement ?? this.root,
				profiles.map((entry) => ({
					label: entry.model ? `${entry.name} · ${entry.model}` : entry.name,
					current: entry.name === (this.profile ?? this.opts.getContext().profile),
					pick: () => {
						this.profile = entry.name;
						this.model = entry.model;
						// Prompt templates and skills live in the profile's agent dir, so the
						// "/" list is per-profile.
						this.completion.clearCommands();
						this.render();
					},
				}))
			);
		});
	}

	private openPermissionMenu(): void {
		this.openMenu(
			this.permissionValue.parentElement ?? this.root,
			this.opts.permissions().map((entry) => ({
				label: entry.label,
				hint: entry.hint,
				current: entry.mode === this.permission,
				pick: () => this.applyPermission(entry.mode),
			}))
		);
	}

	/**
	 * Shift+Tab walks the same list the card's menu shows, starting from whatever
	 * the card is set to — the composer's cycle, against this pane's own state
	 * (there is no tab to ask).
	 */
	private cyclePermission(): void {
		const modes = this.opts.permissions();
		if (modes.length === 0) return;
		const index = modes.findIndex((entry) => entry.mode === this.permission);
		const next = modes[(index + 1) % modes.length];
		if (next) this.applyPermission(next.mode);
	}

	private applyPermission(mode: string): void {
		this.permission = mode;
		this.render();
		this.opts.onPermission?.(mode);
	}

	/**
	 * Where a settled transcript lands: at the caret, space-padded, exactly like a
	 * composer send's text — the card's words become the first prompt.
	 */
	private commitDictation(text: string): void {
		commitAtCaret(this.textarea, text);
		this.completion.update();
	}

	private submit(): void {
		// Attachments alone are a prompt, like a composer send with an empty box.
		const prompt = this.textarea.value.trim();
		if (!prompt && this.attachments.length === 0) return;
		this.opts.start({
			prompt,
			attachments: [...this.attachments],
			cwd: this.cwd,
			kind: this.kind,
			profile: this.profile,
			permission: this.permission,
		});
	}

	/** Reset after a session starts (the pane may be shown again). */
	clear(): void {
		this.closeMenu();
		this.completion.close();
		this.completion.reset();
		this.textarea.value = "";
		this.attachments = [];
		this.endHistoryWalk();
		// A take still recording belongs to the draft that is being cleared: the
		// next appearance is a fresh box, so the words go with it.
		this.dictate.cancel();
		// The list grew by the prompt just sent, so drop the snapshot and re-read it
		// the next time the pane shows.
		this.historyLoaded = false;
		this.render();
	}

	/** Re-read folder/profile/permission after external changes. */
	refresh(): void {
		const ctx = this.opts.getContext();
		if (ctx.cwd !== this.cwd) {
			this.completion.reset();
			this.completion.clearCommands();
		}
		this.cwd = ctx.cwd;
		this.profile = ctx.profile;
		this.model = ctx.model;
		this.permission = ctx.permission;
		this.render();
	}

	setVisible(visible: boolean): void {
		const wasVisible = this.isVisible();
		if (!visible) {
			this.closeMenu();
			this.completion.close();
			this.endHistoryWalk();
			// A take that outlived its pane would commit into a box the user can no
			// longer see: closing the card discards the recording.
			this.dictate.cancel();
		}
		this.root.classList.toggle("newchat-visible", visible);
		if (visible) {
			this.render();
			// Each appearance re-reads the list — prompts were sent since the last
			// one. Re-syncing on every store event would be an IPC round trip per
			// tick for nothing.
			if (!wasVisible) {
				this.historyLoaded = false;
				void this.loadHistory();
			}
		}
	}

	isVisible(): boolean {
		return this.root.classList.contains("newchat-visible");
	}

	focus(): void {
		this.textarea.focus();
		// Land the caret at the end of the draft, like the composer's focus chord.
		this.textarea.setSelectionRange(this.textarea.value.length, this.textarea.value.length);
	}

	isFocused(): boolean {
		return document.activeElement === this.textarea;
	}

	/** Round-trip the draft through the external editor (⌘⌥E, routed by main.ts). */
	async editExternally(): Promise<void> {
		try {
			const edited = await window.pi.openInEditor(this.textarea.value);
			// undefined = editor produced an empty file — keep the draft as-is.
			if (edited !== undefined) this.textarea.value = edited;
			this.focus();
		} catch (err) {
			notify(`External editor failed: ${String((err as Error).message ?? err)}`, "error");
		}
	}

	// -- prompt history --------------------------------------------------------

	private async loadHistory(): Promise<void> {
		try {
			this.history = await window.pi.recentPrompts();
		} catch {
			this.history = [];
		}
		// Set only once the entries are here: an arrow pressed mid-fetch must not
		// think the list is simply empty.
		this.historyLoaded = true;
	}

	/**
	 * Readline-style recall, the composer's rule verbatim: a walk starts only on
	 * ↑ with the caret at the very beginning of the draft, ↑/↓ keep moving while
	 * the text is untouched, and ↓ past the newest entry puts the parked draft
	 * back. The entries are prompts sent in any tab, oldest first.
	 */
	private handleHistoryKeydown(e: KeyboardEvent): boolean {
		const down = e.key === "ArrowDown";
		if (!down && e.key !== "ArrowUp") return false;
		if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing) return false;
		if (!this.historyLoaded) {
			// First arrow after the pane opened: fetch, and let this press move the
			// caret — the next one walks.
			void this.loadHistory();
			return false;
		}
		const value = this.textarea.value;
		// An edited recall is no longer a prompt: drop the walk and let the arrow
		// move the caret (↑ from index 0 then starts a fresh walk).
		if (this.historyIndex !== null && value !== this.history[this.historyIndex]) this.endHistoryWalk();
		if (this.historyIndex === null) {
			if (down || this.textarea.selectionStart !== 0 || this.textarea.selectionEnd !== 0) return false;
		}
		const entries = this.history;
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

	private endHistoryWalk(): void {
		this.historyIndex = null;
		this.historyStash = "";
	}
}

// -- helpers ----------------------------------------------------------------

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function currentClass(current?: boolean): string {
	return current ? "profile-menu-item profile-menu-checked" : "profile-menu-item";
}

function svg(glyph: string, size?: string): SVGSVGElement {
	const node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	node.setAttribute("class", size ? `ic ic-${size}` : "ic");
	node.setAttribute("aria-hidden", "true");
	node.setAttribute("focusable", "false");
	const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
	use.setAttribute("href", `#i-${glyph}`);
	node.append(use);
	return node;
}