/**
 * The "@" file picker and the "/" slash-command menu, shared by the session
 * composer and the startup card. Both boxes are chat boxes, so the token
 * finders, the pickers and their key handling live here once; a host supplies
 * where the listings come from (a tab's cwd, the startup folder) and what
 * happens when a file or folder is attached.
 */

import { t } from "../../shared/i18n/index.ts";
import type { CommandDTO, DirEntryDTO, ListDirResultDTO } from "../../shared/ipc-types.ts";

const MAX_AT_TOKEN = 256;

/** The "@" mention under the caret, if any. */
export function findAtToken(value: string, caret: number): { atStart: number; raw: string } | null {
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
export function findSlashToken(value: string, caret: number): { slashStart: number; raw: string } | null {
	let i = caret;
	while (i > 0 && !/\s/.test(value[i - 1] ?? "")) i--;
	const token = value.slice(i, caret);
	return token.startsWith("/") ? { slashStart: i, raw: token } : null;
}

/** Slash commands whose argument is a filesystem path, completed by the same
 *  picker as "@" (cwd-rooted, "~/" for home, "../" traversal — plus absolute
 *  paths, which mention mode rejects). `dirsOnly` narrows "/cd" to
 *  directories: a file can never be its argument. */
export const SLASH_PATH_ARG: Record<string, { dirsOnly: boolean }> = {
	export: { dirsOnly: false },
	cd: { dirsOnly: true },
};

/** Detect a path-argument token: the (trimmed) draft starts with a
 *  path-taking slash command followed by a space, and the caret sits in the
 *  argument after it. The argument may contain spaces (spaced paths), like
 *  the "@" token. */
export function findSlashPathArg(
	value: string,
	caret: number,
): { argStart: number; raw: string; dirsOnly: boolean } | null {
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

/** The paperclip used by the attach affordance on a folder row. */
export function paperclipSvg(): SVGSVGElement {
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

interface AtState {
	atStart: number;
	mode: "mention" | "pathArg";
	dirsOnly: boolean;
	dir: string;
	filter: string;
	entries: DirEntryDTO[];
	truncated: boolean;
	loading: boolean;
	active: number;
}

interface SlashState {
	slashStart: number;
	filter: string;
	entries: CommandDTO[];
	active: number;
}

export interface CompletionOptions {
	/** The box the tokens are typed into. */
	textarea: HTMLTextAreaElement;
	/** Directory listing for the picker; `dir`/`filter` are relative to the host's root. */
	listDir: (dir: string, filter: string) => Promise<ListDirResultDTO>;
	/** Command source for "/" — omit it (or pass null) to keep the slash menu off. */
	listCommands?: (() => Promise<CommandDTO[]>) | null;
	/** Commands the host intercepts itself, merged by name and never duplicated. */
	builtinSlash?: CommandDTO[];
	/** A file or folder was attached from the picker (chip, draft attachment …). */
	onAttach?: (entry: DirEntryDTO) => void;
	/** The picker spliced text into the box (hosts that keep a draft or resize). */
	onInsert?: () => void;
}

export class Completion {
	readonly atMenu: HTMLElement;
	readonly slashMenu: HTMLElement;

	private at: AtState | null = null;
	private slash: SlashState | null = null;
	/** Listings keyed by `<dir>:<filter>`; the filter runs in main, before its cap. */
	private readonly atCache = new Map<string, ListDirResultDTO>();
	private commandsCache: CommandDTO[] | null = null;
	private atRequest = 0;
	private slashRequest = 0;
	private suppressAtNext = false;
	private completedAt: string[] = [];
	private readonly textarea: HTMLTextAreaElement;
	private readonly opts: CompletionOptions;

	constructor(opts: CompletionOptions) {
		this.opts = opts;
		this.textarea = opts.textarea;
		this.atMenu = document.createElement("div");
		this.atMenu.className = "at-menu";
		this.atMenu.hidden = true;
		// Keep the caret in the box while a row is being clicked.
		this.atMenu.addEventListener("mousedown", (e) => e.preventDefault());
		this.slashMenu = document.createElement("div");
		this.slashMenu.className = "at-menu slash-menu";
		this.slashMenu.hidden = true;
		this.slashMenu.addEventListener("mousedown", (e) => e.preventDefault());
	}

	get atOpen(): boolean {
		return this.at !== null && !this.atMenu.hidden;
	}

	get slashOpen(): boolean {
		return this.slash !== null && !this.slashMenu.hidden;
	}

	/** Re-evaluate both menus for the current text and caret (input, click, keyup). */
	update(): void {
		this.updateAtMenu();
		this.updateSlashMenu();
	}

	/** True when a menu consumed the key (arrows, Enter/Tab, Escape). */
	handleKeydown(e: KeyboardEvent): boolean {
		return this.handleSlashKeydown(e) || this.handleAtKeydown(e);
	}

	close(): void {
		this.closeAtMenu();
		this.closeSlashMenu();
	}

	/** Record a mention the host inserted itself so the picker never reopens on it. */
	noteMention(inline: string): void {
		if (!this.completedAt.includes(inline)) {
			this.completedAt.push(inline);
			if (this.completedAt.length > 50) this.completedAt.shift();
		}
	}

	/** Suppress exactly one re-evaluation (after a programmatic insert). */
	suppressNext(): void {
		this.suppressAtNext = true;
	}

	/** Drop every cached listing and close both menus (cwd or tab changed). */
	reset(): void {
		this.atCache.clear();
		this.commandsCache = null;
		this.completedAt = [];
		this.close();
	}

	/** Also forget cached slash commands without dropping listings. */
	clearCommands(): void {
		this.commandsCache = null;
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
		// A leading "/" browses the filesystem root ("@/Users/…", spliced back as
		// an absolute path); "../" and "~" still cross the cwd tree.
		if (!tok) {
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
		// The listing never rejects for fs errors, but keep the box honest about an
		// IPC failure instead of spinning forever.
		void this.opts
			.listDir(dir, filter)
			.then(settle)
			.catch(() => settle({ entries: [], truncated: false }));
	}

	private applyListing(res: ListDirResultDTO): void {
		const at = this.at;
		if (!at) return;
		at.loading = false;
		// The listing already applies the prefix filter; "/cd" narrows to
		// directories — a file can never be its argument.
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
				attach.title = t("comp.attachFolder", { name: entry.name });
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
		else if (at.entries.length === 0) rows.push(this.atEmptyRow(t("comp.noMatches")));
		else if (at.truncated) rows.push(this.atEmptyRow(t("comp.moreItems")));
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
		this.opts.onInsert?.();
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
		this.noteMention(inline);
		this.suppressAtNext = true;
		this.replaceAtToken(inline);
		this.opts.onAttach?.(entry);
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
		if (!this.opts.listCommands) {
			this.closeSlashMenu();
			return;
		}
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
		const listCommands = this.opts.listCommands;
		if (!slash || !listCommands) return;
		const filter = slash.filter;
		const request = ++this.slashRequest;
		const apply = (commands: CommandDTO[]): void => {
			if (request !== this.slashRequest || !this.slash || this.slash.filter !== filter) return;
			const lower = filter.toLowerCase();
			// Merge per name: an SDK build that already reports a builtin must not
			// duplicate it, and one it reports must not shadow the other builtin.
			const builtins = this.opts.builtinSlash ?? [];
			const missing = builtins.filter((b) => !commands.some((c) => c.name === b.name));
			const merged = [...missing, ...commands];
			this.slash.entries = merged.filter(
				(c) => !lower || c.name.toLowerCase().includes(lower) || (c.description ?? "").toLowerCase().includes(lower),
			);
			this.slash.active = 0;
			this.renderSlashMenu();
		};
		const cached = this.commandsCache;
		if (cached) {
			apply(cached);
			return;
		}
		void listCommands()
			.then((commands) => {
				this.commandsCache = commands;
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
			empty.textContent = t("comp.noCommands");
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
		this.opts.onInsert?.();
	}

	private closeSlashMenu(): void {
		this.slash = null;
		this.slashRequest++; // drop any in-flight fetch
		this.slashMenu.hidden = true;
		this.slashMenu.replaceChildren();
	}
}