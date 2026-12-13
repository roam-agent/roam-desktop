/**
 * Blank launch state — the prototype's startup pane. A centered orb + wordmark,
 * one prompt card (textarea, tool row, primary "New chat"), and three context
 * cards that say what the session will start with: folder, profile · model,
 * permission mode. All three are live pickers, so nothing has to be fixed up
 * after the session opens.
 *
 * The textarea completes like the composer's: "@" browses the chosen folder and
 * "/" lists the prompt templates + skills a session there would offer (scanned
 * main-side, since no session exists yet to list commands from). There are no
 * insert-a-character buttons — typing the trigger is the only gesture.
 *
 * This pane never opens a native picker on its own — the folder card does that
 * on click. Starting a new chat while other sessions are open keeps the legacy
 * behaviour (⌘N picks a folder first) and lives in main.ts.
 */

import { Completion } from "./completion.ts";
import { notify } from "./dialogs.ts";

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
	/** Starts the session with the pane's current choices. */
	start: (opts: { prompt: string; cwd: string; profile: string | null; permission: string }) => void;
}

const basename = (path: string): string => {
	const parts = path.split(/[\\/]/).filter(Boolean);
	return parts.length === 0 ? path : (parts[parts.length - 1] ?? path);
};

export class NewChatForm {
	private readonly root: HTMLElement;
	private readonly opts: NewChatFormOptions;
	private readonly textarea: HTMLTextAreaElement;
	private readonly folderValue: HTMLElement;
	private readonly profileValue: HTMLElement;
	private readonly permissionValue: HTMLElement;
	private readonly attachmentChip: HTMLElement;
	private readonly card: HTMLElement;
	/** The "@" picker and "/" menu — the composer's, driven by this card's folder. */
	private readonly completion: Completion;
	private cwd: string;
	private profile: string | null;
	/** The picked profile's own model — `getContext().model` describes the pre-pick one. */
	private model: string | null;
	private permission: string;
	private attachments: string[] = [];
	private menu: HTMLElement | null = null;
	/** Home directory, once known — the folder card shows `~/…`, not a basename. */
	private home: string | null = null;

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
		head.append(
			orb,
			el("div", "nc-title", "Roam"),
			el(
				"div",
				"nc-sub",
				"A tab is a conversation with a working directory. Pick a folder or accept the one below."
			)
		);

		const card = el("div", "nc-card");
		this.card = card;
		this.textarea = document.createElement("textarea");
		this.textarea.className = "nc-input";
		this.textarea.placeholder = "What should we work on?";
		this.textarea.rows = 3;
		this.textarea.setAttribute("aria-label", "First prompt");

		// Tool row: what a session-less card can still do — attach, and the primary
		// action. Completion comes from typing "@"/"/" in the box (wired below):
		// there are no insert-a-character buttons here.
		const tools = el("div", "nc-tools");
		this.attachmentChip = el("span", "nc-attach");
		this.attachmentChip.hidden = true;
		const attach = this.tool("clip", "Attach a file", () => void this.attach());
		const primary = el("button", "nc-btn") as HTMLButtonElement;
		primary.type = "button";
		primary.append("New chat", svg("arrow-up", "sm"));
		primary.addEventListener("click", () => this.submit());
		tools.append(attach, this.attachmentChip, el("span", "nc-spacer"), primary);

		// "@" lists files in the folder the chat will start in; "/" lists the prompt
		// templates and skills that folder/profile resolves — the commands the live
		// session will accept a moment later.
		this.completion = new Completion({
			textarea: this.textarea,
			listDir: (dir, filter) => window.pi.listDirAt(this.cwd, dir, filter),
			listCommands: () => window.pi.startupCommands(this.cwd, this.profile),
			onAttach: (entry) => {
				this.attachments = [...this.attachments, entry.absPath];
				this.render();
			},
		});

		card.append(this.textarea, this.completion.atMenu, this.completion.slashMenu, tools);

		this.folderValue = el("div", "nc-ctx-value");
		const folderCard = this.ctxCard("Folder", "folder", this.folderValue, () => void this.chooseFolder());
		this.profileValue = el("div", "nc-ctx-value");
		const profileCard = this.ctxCard("Profile", "bot", this.profileValue, () => void this.openProfileMenu());
		this.permissionValue = el("div", "nc-ctx-value");
		const permissionCard = this.ctxCard("Permissions", "shield", this.permissionValue, () =>
			this.openPermissionMenu()
		);
		const ctxRow = el("div", "nc-ctx");
		ctxRow.append(folderCard, profileCard, permissionCard);

		root.append(
			head,
			card,
			el("div", "nc-hint", "Enter to start a chat · Shift+Enter for newline"),
			ctxRow
		);
		this.textarea.addEventListener("keydown", (event) => {
			// The menus take arrows, Enter/Tab and Escape first: a picked row must win
			// over "start the chat".
			if (this.completion.handleKeydown(event)) {
				event.preventDefault();
				return;
			}
			if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				this.submit();
			}
		});
		this.textarea.addEventListener("input", () => this.completion.update());
		this.textarea.addEventListener("click", () => this.completion.update());
		this.textarea.addEventListener("keyup", (event) => {
			if (event.key.startsWith("Arrow")) this.completion.update();
		});
		this.wireDrop();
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
		main.append(el("div", "nc-ctx-label", label), value);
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

	private render(): void {
		const ctx = this.opts.getContext();
		this.folderValue.textContent = this.shortPath(this.cwd);
		this.folderValue.title = this.cwd;
		const profile = this.profile ?? ctx.profile;
		const model = profile ? (this.profile ? this.model : ctx.model) : null;
		this.profileValue.textContent = profile ? (model ? `${profile} · ${model}` : profile) : "No profile";
		const mode = this.opts.permissions().find((p) => p.mode === this.permission);
		this.permissionValue.textContent = mode?.label ?? this.permission;
		this.permissionValue.title = mode?.hint ?? "";
		this.attachmentChip.hidden = this.attachments.length === 0;
		this.attachmentChip.textContent =
			this.attachments.length === 1 ? basename(this.attachments[0] ?? "") : `${this.attachments.length} files`;
	}

	/** `~/Documents/x/pi-plus-desktop` — the prototype's folder value. */
	private shortPath(path: string): string {
		if (!path) return "No folder";
		const home = this.home;
		if (home && (path === home || path.startsWith(`${home}/`))) {
			return `~${path.slice(home.length)}` || "~";
		}
		return path;
	}

	private insert(text: string): void {
		const start = this.textarea.selectionStart ?? this.textarea.value.length;
		const end = this.textarea.selectionEnd ?? start;
		this.textarea.setRangeText(text, start, end, "end");
		this.textarea.focus();
	}

	private async attach(): Promise<void> {
		const picked = await window.pi.pickFiles();
		if (!picked || picked.length === 0) return;
		this.attachments = [...this.attachments, ...picked];
		this.insert(picked.map((path) => `@${path} `).join(""));
		this.render();
	}

	/**
	 * Drag a file onto the new-session card: same result as the paperclip. The
	 * startup pane owns no session, so a payload without a real path (a browser
	 * image, a clipboard copy) is persisted to the media inbox first — exactly
	 * what the composer's drop path does once a tab exists.
	 */
	private wireDrop(): void {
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
				notify(`"${file.name}" is too large to attach (max 25 MB).`, "error");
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
				notify(`Could not attach "${file.name}": ${(e as Error)?.message ?? e}`, "error");
				return;
			}
		}
		if (!path) return;
		this.attachments = [...this.attachments, path];
		this.insert(`@${path} `);
		this.render();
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
				pick: () => {
					this.permission = entry.mode;
					this.render();
				},
			}))
		);
	}

	private submit(): void {
		this.opts.start({
			prompt: this.textarea.value.trim(),
			cwd: this.cwd,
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
		if (!visible) {
			this.closeMenu();
			this.completion.close();
		}
		this.root.classList.toggle("newchat-visible", visible);
		if (visible) this.render();
	}

	focus(): void {
		this.textarea.focus();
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