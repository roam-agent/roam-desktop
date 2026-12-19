/**
 * FileTree: the right-hand panel showing the active tab's CWD as a lazy,
 * expandable file tree — the mirror of the left-hand history sidebar.
 * One directory level is fetched at a time through the same listing the
 * composer's @-menu uses (it clamps listings to the tab's cwd, resolves
 * symlinked dirs, and caps huge listings), so no new main-process surface is
 * needed. The header keeps one control (» collapse); the row context menu owns
 * "Reveal in Finder", and the tree re-lists itself when the agent touches
 * files. ⌘/Ctrl+⌥/Alt+B (View → Toggle File Tree) collapses the panel to a
 * floating chip, like the history sidebar's ⌘B. The tree re-syncs when the active tab or its cwd
 * changes (tab switch, /cd, resume) and debounce-refreshes on chat activity
 * so files the agent creates/edited show up. A remote tab browses the folder on
 * the machine that owns the session — same panel, same shapes; the port decides
 * where the listing comes from and whether a Finder hand-off exists at all
 * (that path names a file on another computer).
 */

import { onLocaleChange, t } from "../../shared/i18n/index.ts";
import type { DirEntryDTO } from "../../shared/ipc-types.ts";
import { notify } from "./dialogs.ts";
import { isRtl } from "./i18n-boot.ts";
import { icon } from "./icons.ts";
import { openPopupMenu } from "./model-picker.ts";
import { store } from "./store.ts";
import { tabPort } from "./tab-port.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

const FILETREE_MIN = 180;
const FILETREE_MAX = 520;
const FILETREE_DEFAULT = 240;

/** Last path segment; tolerates a trailing slash and Windows separators. */
function baseName(path: string): string {
	const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
	return parts[parts.length - 1] || path;
}

/** Source files get the code-marked glyph; everything else the plain sheet. */
const CODE_EXT = new Set([
	"ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
	"css", "scss", "html", "json", "sh", "bash", "zsh",
	"py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cc", "cpp",
	"yml", "yaml", "toml", "sql",
]);
function codeFile(name: string): boolean {
	const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
	return CODE_EXT.has(ext);
}

/** Shared with main.ts, which clamps the persisted width before first paint. */export function clampFiletreeWidth(px: number): number {
	return Math.min(FILETREE_MAX, Math.max(FILETREE_MIN, Number.isFinite(px) ? px : FILETREE_DEFAULT));
}

export class FileTree {
	private root: HTMLElement;
	private resizer: HTMLElement;
	/**
	 * True while no tab is open: the panel is fully hidden (no chip either).
	 * Starts hidden because launches always do (main.ts calls sync() once),
	 * which also keeps an early remembered-fold replay from flashing a chip
	 * for a tab that does not exist yet.
	 */
	private hidden = true;
	/**
	 * User preference: keep the panel folded to the floating chip. Remembered
	 * in settings.json (main.ts replays it at startup) and honoured by sync(),
	 * so opening a new tab does not unfold a panel the user folded on purpose.
	 */
	private collapsed = false;
	/** Set once the user folds/unfolds by hand; blocks a late startup replay. */
	private touched = false;
	/** tabId + cwd of what is currently displayed; change triggers a reload. */
	private lastKey = "";
	/** cwd-relative paths of expanded directories ("" = the cwd root). */
	private expanded = new Set<string>();
	/** Loaded children per directory relPath; "" holds the root listing. */
	private children = new Map<string, DirEntryDTO[]>();
	/** Per-directory "listing was capped" flags. */
	private truncated = new Set<string>();
	/**
	 * relPath of the highlighted row, or null for none. Selection is the panel's
	 * own breadcrumb ("this is the file the agent is working in"): files only, as
	 * in the prototype — a folder click is an expand, never a selection.
	 */
	private selected: string | null = null;

	private loading = false;
	/**
	 * The panel may not be shown at all: the active tab is a cowork one, whose cwd
	 * is a workspace the app minted (`~/.roam-desktop/cowork/…`) rather than a
	 * folder the user picked, so browsing it would offer attachments out of a
	 * directory nobody chose. The panel folds itself away and the rail button goes
	 * flat; `hidden` still means "no tab", and the difference is what
	 * `isBlocked()` reports.
	 */
	private blocked = false;
	/** Bumped on every refresh; renders from a stale pass are dropped. */
	private loadSeq = 0;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	/** Fired after every render so the rail can mirror this panel's visibility. */
	private stateListener: (() => void) | null = null;
	/** Set by the host: hand a row's path to the composer as an attachment. */
	onAttach: ((entry: DirEntryDTO) => void) | null = null;

	constructor(root: HTMLElement) {
		this.root = root;
		this.resizer = this.createResizer();
		// Paint the resting state immediately: launches always start with no tab,
		// and sync() early-returns while already hidden — without this the grid
		// track would keep its full width and show an empty gutter.
		this.render();
		// Rows are rebuilt from `render()`, so a language switch is one call; the
		// drag handle is built once and is the only piece render() does not own.
		onLocaleChange(() => {
			this.resizer.title = t("filetree.resizerTip");
			this.render();
		});
	}

	/** Drag handle on the panel's left edge (the boundary with the chat);
	 *  live-adjusts #app's grid column via the --filetree-w var and persists
	 *  the width on release. */
	private createResizer(): HTMLElement {
		const handle = el("div", "filetree-resizer");
		handle.title = t("filetree.resizerTip");
		handle.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			const startX = e.clientX;
			const startWidth = this.root.getBoundingClientRect().width;
			handle.setPointerCapture(e.pointerId);
			handle.classList.add("filetree-resizer-active");
			// The handle sits on the panel's inline start edge, so dragging toward the
			// rail grows it — -x in LTR, +x in a mirrored document.
			const sign = isRtl() ? 1 : -1;
			const move = (ev: PointerEvent): void => {
				document.documentElement.style.setProperty("--filetree-w", `${clampFiletreeWidth(startWidth + sign * (ev.clientX - startX))}px`);
			};
			const up = (): void => {
				handle.removeEventListener("pointermove", move);
				handle.removeEventListener("pointerup", up);
				handle.classList.remove("filetree-resizer-active");
				const width = this.root.getBoundingClientRect().width;
				void window.pi.setFiletreeWidth(width).catch((err) => console.warn("[filetree] save width failed", err));
			};
			handle.addEventListener("pointermove", move);
			handle.addEventListener("pointerup", up);
		});
		handle.addEventListener("dblclick", () => {
			document.documentElement.style.setProperty("--filetree-w", `${FILETREE_DEFAULT}px`);
			void window.pi.setFiletreeWidth(FILETREE_DEFAULT).catch((err) => console.warn("[filetree] save width failed", err));
		});
		return handle;
	}

	toggle(): void {
		if (this.hidden || this.blocked) return; // no open tab / nothing browsable
		this.setCollapsed(!this.collapsed, true);
	}

	/** True while the active tab has no folder to browse here (cowork) —
	 *  the panel is unavailable, not just folded, so the rail disables its button
	 *  instead of un-lighting it. */
	isBlocked(): boolean {
		return this.blocked;
	}

	/**
	 * Fold/unfold the panel. `persist` remembers the choice across launches;
	 * startup replay (applyCollapsed) passes false so the stored value is not
	 * rewritten on every launch.
	 */
	setCollapsed(collapsed: boolean, persist: boolean): void {
		if (collapsed === this.collapsed) return;
		this.collapsed = collapsed;
		if (persist) {
			this.touched = true;
			void window.pi.setFiletreeCollapsed(collapsed).catch((err) => console.warn("[filetree] save fold state failed", err));
		}
		if (!collapsed) {
			// Un-collapsed: sync() reloads only when the tab/cwd changed, so an
			// unchanged tree still needs an explicit re-render here — otherwise
			// the panel keeps the collapsed chip's DOM and looks empty.
			this.sync();
			this.render();
		} else {
			this.render();
		}
	}

	/** Apply the remembered fold state at startup (never writes back). */
	applyCollapsed(collapsed: boolean): void {
		if (this.touched) return; // the user already decided this session
		this.setCollapsed(collapsed, false);
	}

	/** Reload when the active tab (or its cwd) changed; no-op otherwise.
	 *  With no tab open the panel hides entirely (not the folded chip). */
	sync(): void {
		const tab = store.active;
		// A cowork workspace is one the app minted, not a folder the user picked.
		const blocked = tab?.kind === "cowork";
		if (!tab || blocked) {
			if (!this.hidden || this.blocked !== blocked) {
				this.hidden = true;
				this.blocked = blocked;
				this.lastKey = "";
				this.expanded.clear();
				this.children.clear();
				this.truncated.clear();
				this.selected = null;
				// render() derives the classes: filetree-collapsed reuses the
				// existing :has() grid rules (0-width track) and filetree-hidden
				// additionally suppresses the expand chip.
				this.render();
			}
			return;
		}
		this.hidden = false; // a tab exists: the chip may come back, per `collapsed`
		this.blocked = false;
		// A remote tab's folder lives in `remote.cwd` and /cd over there re-pushes
		// the row — which is exactly this key changing. The port answers for both.
		const key = `${tab.tabId}\n${tabPort(tab)?.cwd ?? ""}`;
		if (key === this.lastKey) return;
		this.lastKey = key;
		// relPaths are only valid within one cwd — drop all cached listings.
		this.expanded.clear();
		this.children.clear();
		this.truncated.clear();
		this.selected = null;
		void this.refresh();
	}

	/** Debounced refresh for chat activity (agent edits create/delete files). */
	scheduleRefresh(): void {
		if (this.refreshTimer) return;
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			void this.refresh();
		}, 800);
	}

	async refresh(): Promise<void> {
		if (this.hidden) return;
		const tab = store.active;
		const port = tabPort(tab);
		if (!tab || !port) {
			this.children.clear();
			this.truncated.clear();
			this.render();
			return;
		}
		const seq = ++this.loadSeq;
		this.loading = true;
		this.render();
		// Re-list the root plus every expanded directory in one pass. The port is
		// the only place that knows whether that listing is a folder on this disk or
		// one the machine that owns the session answered for.
		const dirs = ["", ...this.expanded];
		const results = await Promise.all(
			dirs.map((rel) =>
				port
					.listDir(rel)
					.then((r) => ({ rel, entries: r.entries, truncated: r.truncated }))
					.catch(() => ({ rel, entries: [] as DirEntryDTO[], truncated: false })),
			),
		);
		if (seq !== this.loadSeq) return; // a newer pass superseded this one
		this.loading = false;
		this.children.clear();
		this.truncated.clear();
		for (const { rel, entries, truncated } of results) {
			this.children.set(rel, entries);
			if (truncated) this.truncated.add(rel);
		}
		// The agent can delete/rename the highlighted file out from under the
		// selection; a stale target would reveal nothing, so drop it instead.
		if (this.selected !== null && !this.isListed(this.selected)) this.selected = null;
		this.render();
	}

	/** True while relPath appears in any currently loaded listing. */
	private isListed(rel: string): boolean {
		for (const entries of this.children.values()) {
			if (entries.some((e) => e.relPath === rel)) return true;
		}
		return false;
	}

	private expandDir(rel: string): void {
		this.expanded.add(rel);
		if (this.children.has(rel)) {
			this.render();
			return;
		}
		void this.refresh();
	}

	private collapseDir(rel: string): void {
		this.expanded.delete(rel);
		// Collapsing drops the subtree's cached listings so a stale child dir
		// (deleted/renamed while hidden) cannot resurrect on re-expand.
		for (const key of [...this.children.keys()]) {
			if (key !== "" && (key === rel || key.startsWith(`${rel}/`))) this.children.delete(key);
		}
		for (const key of [...this.truncated]) {
			if (key === rel || key.startsWith(`${rel}/`)) this.truncated.delete(key);
		}
		this.render();
	}

	/** Is the tree actually on screen (a tab is open and it is not folded)? */
	isOpen(): boolean {
		return !this.hidden && !this.collapsed;
	}

	/** Rail mirror: called after each render, once the panel's state is settled. */
	onStateChange(listener: () => void): void {
		this.stateListener = listener;
	}

	render(): void {
		// render() rebuilds the list node from scratch on every state change
		// (selection, expand/collapse, refresh), so carry the scroll offset over
		// to the new node — otherwise picking a file deep in the tree snaps the
		// panel back to the top. Clamped automatically if the list shrank.
		const prevScroll = this.root.querySelector<HTMLElement>(".filetree-list")?.scrollTop ?? 0;
		this.root.replaceChildren();
		// Both flags drive the CSS: the track collapses whenever the panel shows
		// nothing (folded by choice, or hidden for want of a tab). Neither state
		// paints anything over the chat — ⌘⌥B / the rail's Files toggle unfold it.
		this.root.classList.toggle("filetree-hidden", this.hidden);
		this.root.classList.toggle("filetree-collapsed", this.hidden || this.collapsed);

		// Rail mirror: the left edge shows whether the tree is really on screen.
		this.stateListener?.();
		// Hidden (no open tab) or folded: render nothing at all.
		if (this.hidden) return;

		// Collapsed: the track is 0-wide and nothing is painted over the chat — the
		// unfold chip was removed, so ⌘⌥B (or the rail's Files toggle) is the only
		// way back.
		if (this.collapsed) return;

		const tab = store.active;
		// Header: a folder glyph beside a small, semibold title — the prototype's
		// context-panel head. Deliberately no control in it: the panel's own fold
		// button was removed, so folding is the ⌘⌥B chord (and the unfold chip that
		// state shows) only.
		const header = el("div", "filetree-head");
		const title = el("div", "filetree-title");
		title.append(icon("folder", "sm"), el("span", "filetree-title-text", t("filetree.title")));
		header.append(title);
		this.root.append(header, this.resizer);

		// The cwd line names the folder, not the path: the path is long enough to
		// push the panel's right edge out, and it already lives in the tab tooltip
		// and this row's title. Display only, like the prototype's `.ctx-cwd`.
		const cowork = tab?.kind === "cowork";
		// The folder line names the folder the *port* speaks of: this machine's cwd
		// for a local tab, the target's for a remote one — the same path its
		// listing, its @ menu and its /cd all use.
		const folder = tabPort(tab)?.cwd ?? "";
		const cwdLabel = el("div", "filetree-cwd");
		cwdLabel.append(icon(cowork ? "sparkle" : "folder-open", "sm"));
		cwdLabel.append(el("span", "filetree-cwd-name", tab ? (cowork ? t("filetree.coworkWorkspace") : baseName(folder) || folder) : ""));
		// The tooltip carries the path for a project tab. A cowork tab's workspace
		// name is a timestamp (`20261216-143355-k3f9`) — showing it is noise on top
		// of noise, so the row states what the folder is instead of where it is.
		cwdLabel.title = tab ? (cowork ? t("filetree.coworkTip") : folder) : "";
		if (cowork) cwdLabel.classList.add("cowork");
		this.root.append(cwdLabel);

		if (!tab) {
			this.root.append(el("div", "sidebar-empty", t("filetree.noSession")));
			return;
		}

		const list = el("div", "sidebar-list filetree-list");
		if (this.loading && this.children.size === 0) {
			list.append(el("div", "sidebar-empty", t("filetree.loading")));
		} else {
			const rootEntries = this.children.get("");
			if (rootEntries && rootEntries.length === 0 && !this.loading) {
				list.append(el("div", "sidebar-empty", t("filetree.emptyFolder")));
			} else if (rootEntries) {
				for (const entry of rootEntries) list.append(this.renderEntry(entry));
				if (this.truncated.has("")) list.append(this.renderTruncated());
			} else if (!this.loading) {
				list.append(el("div", "sidebar-empty", t("filetree.loading")));
			}
		}
		this.root.append(list);
		list.scrollTop = prevScroll;
		// Foot: the two gestures that are not obvious from a row's shape. The
		// panel is too narrow for a hint row per state, so this one line holds.
		// A remote port reveals nothing — the folder is on the other machine — so
		// its foot names that machine instead of promising a Finder hand-off.
		const port = tabPort(tab);
		const foot = port?.localFiles
			? t("filetree.foot")
			: t("filetree.footRemote", { device: port?.deviceName ?? "" });
		this.root.append(el("div", "filetree-foot", foot));
		this.stateListener?.();
	}

	private renderEntry(entry: DirEntryDTO): HTMLElement {
		const isOpen = this.expanded.has(entry.relPath);
		// A <button> so the row is focusable and Enter reveals it; the styling is
		// the same either way.
		const row = el("button", "filetree-row") as HTMLButtonElement;
		row.type = "button";
		row.dataset.rel = entry.relPath;
		if (this.selected === entry.relPath) row.classList.add("filetree-selected");

		// Caret slot is reserved on files too, so names line up down the column.
		// Only directories get a glyph: a file row's slot stays empty.
		const caret = el("span", "filetree-caret");
		if (entry.isDir) {
			caret.classList.toggle("open", isOpen);
			caret.append(icon("chev-right", "filetree-chev"));
		}
		row.append(caret);
		if (entry.isDir) row.append(icon("folder", "filetree-folder"));
		else row.append(icon(codeFile(entry.name) ? "file-code" : "file", "filetree-file"));
		row.append(el("span", "filetree-name", entry.name));
		row.title = entry.relPath;

		// Right-click row menu (the prototype's): hand the row to the prompt,
		// reveal it, or copy its path — files and folders alike. A port that cannot
		// reach this disk by path (a remote tab) leaves the Reveal row out: the
		// other two still make sense over the wire (the mention travels with the
		// prompt, the path is copied verbatim).
		const port = tabPort(store.active);
		row.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			this.markSelected(entry.relPath);
			openPopupMenu(
				event.clientX,
				event.clientY,
				[
					{
						icon: "at",
						label: entry.isDir ? t("filetree.attachFolder") : t("filetree.attachFile"),
						hint: "@",
						onSelect: () => {
							this.onAttach?.(entry);
							notify(t("filetree.addedTitle"), entry.name);
						},
					},
					...(port?.localFiles
						? [
								{
									icon: "folder",
									label: t("filetree.reveal"),
									onSelect: () => void port.reveal(entry.absPath),
								},
							]
						: []),
					{ separator: true },
					{
						icon: "copy",
						label: t("filetree.copyPath"),
						onSelect: () => {
							void navigator.clipboard.writeText(entry.absPath);
							notify(t("filetree.copiedTitle"), entry.relPath);
						},
					},
				],
				{ width: 232 },
			);
		});

		if (entry.isDir) {
			row.classList.add("filetree-row-dir");
			// A folder click is an expand, never a selection (the prototype keeps
			// the highlight for files: it marks what the agent is touching).
			row.addEventListener("click", () => {
				if (isOpen) this.collapseDir(entry.relPath);
				else this.expandDir(entry.relPath);
			});
			// Folders already reveal by expanding on double-click, so the finder
			// hand-off is reserved for files (a double-click never toggles twice).
			if (isOpen) {
				const children = this.children.get(entry.relPath);
				// The row and its subtree are siblings in the layout: the wrapper is
				// `display:contents`, so only the children carry the indent rule.
				const node = el("div", "filetree-node");
				const wrap = el("div", "filetree-children");
				node.append(row);
				if (children) {
					if (children.length === 0) wrap.append(this.renderPlaceholder(t("filetree.emptyFolder")));
					for (const child of children) wrap.append(this.renderEntry(child));
					if (this.truncated.has(entry.relPath)) wrap.append(this.renderTruncated());
				} else {
					wrap.append(this.renderPlaceholder(t("filetree.loading")));
				}
				node.append(wrap);
				return node;
			}
			return row;
		}

		// Files: click highlights, and the highlight stays until another row takes
		// it (the prototype's single-select). A double-click hands the file to the
		// Finder — the panel's foot says so.
		row.addEventListener("click", () => {
			this.selected = entry.relPath;
			this.render();
		});
		// The finder hand-off is the one gesture a port without local files cannot
		// answer: the click still selects, and the panel's foot says so.
		if (port?.localFiles) row.addEventListener("dblclick", () => void port.reveal(entry.absPath));
		return row;
	}

	/**
	 * Move the highlight without a re-render: used by the context menu, where a
	 * full rebuild would drop the row the pointer is still on.
	 */
	private markSelected(rel: string): void {
		this.selected = rel;
		for (const row of this.root.querySelectorAll<HTMLElement>(".filetree-row")) {
			row.classList.toggle("filetree-selected", row.dataset.rel === rel);
		}
	}

	private renderPlaceholder(text: string): HTMLElement {
		return el("div", "filetree-row filetree-placeholder", text);
	}

	private renderTruncated(): HTMLElement {
		return this.renderPlaceholder(t("filetree.truncated"));
	}
}
