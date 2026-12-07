/**
 * Sidebar: session history from the SDK (SessionManager.listAll / search),
 * flat and ordered by last activity, newest first. Live sessions show a
 * working (streaming) dot; the active tab's session row is highlighted.
 * The search box runs the SDK's content search (titles + transcript text).
 * Header buttons: ⟳ reload (⌘/Ctrl+R via the menu) and ⟨/⟩ collapse
 * (⌘/Ctrl+B); the right edge drags to resize. Click resumes (or activates the
 * open tab); each row carries a hover-revealed ✕ that asks the host to delete
 * the transcript (confirmed + live-tab-guarded in main.ts).
 */

import type { SessionListItemDTO } from "../../shared/ipc-types.ts";
import { store } from "./store.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function relativeTime(iso: string): string {
	const then = new Date(iso).getTime();
	const delta = Date.now() - then;
	const minutes = Math.floor(delta / 60000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${days}d ago`;
	return new Date(iso).toLocaleDateString();
}

const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 520;
const SIDEBAR_DEFAULT = 260;

/** Shared with main.ts, which clamps the persisted width before first paint. */
export function clampSidebarWidth(px: number): number {
	return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Number.isFinite(px) ? px : SIDEBAR_DEFAULT));
}

export class Sidebar {
	private root: HTMLElement;
	private searchWrap: HTMLElement;
	private searchInput: HTMLInputElement;
	private searchClear: HTMLButtonElement;
	private resizer: HTMLElement;
	private header: HTMLElement;
	private rail: HTMLElement;
	private content: HTMLElement;
	private query = "";
	private searchTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private onResume: (item: SessionListItemDTO) => void;
	private onDelete: ((item: SessionListItemDTO) => void) | undefined;
	private onLoad: (() => void) | undefined;

	constructor(
		root: HTMLElement,
		onResume: (item: SessionListItemDTO) => void,
		onDelete?: (item: SessionListItemDTO) => void,
		/** History banner's Load button: restore a session dump as a tab. */
		onLoad?: () => void,
	) {
		this.root = root;
		this.onResume = onResume;
		this.onDelete = onDelete;
		this.onLoad = onLoad;
		// type="text", not "search": Chromium clears a search field on Esc and
		// draws its own clear affordance — here Esc must NEVER wipe the query
		// (clearing is the ✕ button's job, and the keydown guard below keeps it
		// that way even if the type ever flips back).
		this.searchInput = el("input", "sidebar-search") as HTMLInputElement;
		this.searchInput.type = "text";
		this.searchInput.placeholder = "Search titles & content…";
		this.searchInput.title = "Search history (⌘⇧F)";
		this.searchInput.addEventListener("input", () => {
			this.query = this.searchInput.value;
			this.syncClearButton();
			this.scheduleSearch();
		});
		this.searchInput.addEventListener("keydown", (e) => {
			if (e.key === "Escape") e.preventDefault();
		});
		this.searchClear = el("button", "sidebar-search-clear", "✕") as HTMLButtonElement;
		this.searchClear.title = "Clear search";
		this.searchClear.addEventListener("click", () => this.clearSearch());
		this.searchWrap = el("div", "sidebar-search-wrap");
		this.searchWrap.append(this.searchInput, this.searchClear);
		this.syncClearButton();
		this.resizer = this.createResizer();
		// The chrome (header / search / resizer) is built once and only ever
		// re-attached after a collapse/expand cycle — render() must NOT rebuild
		// it, because detaching the focused search input kills its focus (the
		// debounced search re-renders after every typing pause).
		this.header = this.createHeader();
		this.rail = this.createRail();
		this.content = el("div", "sidebar-content");
	}

	private createHeader(): HTMLElement {
		const header = el("div", "sidebar-header");
		header.append(el("span", "sidebar-header-title", "History"));
		// Load sits left of ⟳: it restores a session markdown dump (the TUI's
		// /import) as a new tab, which is a history-panel concern, not a
		// per-tab action.
		const loadBtn = el("button", "sidebar-refresh sidebar-load", "⤓");
		loadBtn.title = "Load session from a markdown dump (import)";
		loadBtn.addEventListener("click", () => this.onLoad?.());
		const refreshBtn = el("button", "sidebar-refresh", "⟳");
		refreshBtn.title = "Reload history (⌘R)";
		refreshBtn.addEventListener("click", () => void this.refresh());
		const collapseBtn = el("button", "sidebar-refresh", "«");
		collapseBtn.title = "Hide history (⌘B)";
		collapseBtn.addEventListener("click", () => this.toggle());
		header.append(loadBtn, refreshBtn, collapseBtn);
		return header;
	}

	private createRail(): HTMLElement {
		const expand = el("button", "sidebar-expand", "»");
		expand.title = "Show history (⌘B)";
		expand.addEventListener("click", () => this.toggle());
		return expand;
	}

	/** Drag handle on the panel's right edge; live-adjusts #app's grid column
	 *  via the --sidebar-w var and persists the width on release. */
	private createResizer(): HTMLElement {
		const handle = el("div", "sidebar-resizer");
		handle.title = "Drag to resize · double-click for the default width";
		handle.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			const startX = e.clientX;
			const startWidth = this.root.getBoundingClientRect().width;
			handle.setPointerCapture(e.pointerId);
			handle.classList.add("sidebar-resizer-active");
			const move = (ev: PointerEvent): void => {
				document.documentElement.style.setProperty("--sidebar-w", `${clampSidebarWidth(startWidth + ev.clientX - startX)}px`);
			};
			const up = (): void => {
				handle.removeEventListener("pointermove", move);
				handle.removeEventListener("pointerup", up);
				handle.classList.remove("sidebar-resizer-active");
				const width = this.root.getBoundingClientRect().width;
				void window.pi.setSidebarWidth(width).catch((err) => console.warn("[sidebar] save width failed", err));
			};
			handle.addEventListener("pointermove", move);
			handle.addEventListener("pointerup", up);
		});
		handle.addEventListener("dblclick", () => {
			document.documentElement.style.setProperty("--sidebar-w", `${SIDEBAR_DEFAULT}px`);
			void window.pi.setSidebarWidth(SIDEBAR_DEFAULT).catch((err) => console.warn("[sidebar] save width failed", err));
		});
		return handle;
	}

	/** Debounced refresh triggered by session events. */
	scheduleRefresh(): void {
		if (this.refreshTimer) return;
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			void this.refresh();
		}, 800);
	}

	/** Snappier debounce for typing in the search box. */
	private scheduleSearch(): void {
		if (this.searchTimer) clearTimeout(this.searchTimer);
		this.searchTimer = setTimeout(() => {
			this.searchTimer = null;
			void this.refresh();
		}, 250);
	}

	/** Set once the user folds/unfolds by hand; blocks a late startup replay. */
	private touched = false;

	toggle(): void {
		this.setCollapsed(!this.collapsed, true);
	}

	/** True while folded to the thin rail (the collapsed class is the source of truth). */
	private get collapsed(): boolean {
		return this.root.classList.contains("sidebar-collapsed");
	}

	/**
	 * Fold/unfold the panel. `persist` writes the flag to settings.json so the
	 * next launch comes back in the same state (main.ts replays it at startup
	 * via applyCollapsed without persisting).
	 */
	setCollapsed(collapsed: boolean, persist: boolean): void {
		if (collapsed === this.collapsed) return;
		this.root.classList.toggle("sidebar-collapsed", collapsed);
		if (persist) {
			this.touched = true;
			void window.pi.setSidebarCollapsed(collapsed).catch((err) => console.warn("[sidebar] save fold state failed", err));
		}
		// Collapsed state swaps the whole DOM (rail vs full panel) via render().
		this.render();
	}

	/** Apply the remembered fold state at startup (never writes back). */
	applyCollapsed(collapsed: boolean): void {
		if (this.touched) return; // the user already decided this session
		this.setCollapsed(collapsed, false);
	}

	/**
	 * Unfold the rail if needed and put the caret in the search box (with the
	 * current query selected, so typing replaces it). ⌘⇧F → menu action
	 * "search-history".
	 */
	focusSearch(): void {
		if (this.collapsed) this.setCollapsed(false, true);
		this.searchInput.focus();
		this.searchInput.select();
	}

	/** ✕ in the search box: wipe the query and reload the unfiltered list. */
	private clearSearch(): void {
		if (this.searchTimer) {
			clearTimeout(this.searchTimer);
			this.searchTimer = null;
		}
		this.query = "";
		this.searchInput.value = "";
		this.syncClearButton();
		this.searchInput.focus();
		void this.refresh();
	}

	/** The ✕ only shows while there is something to clear. */
	private syncClearButton(): void {
		this.searchClear.classList.toggle("sidebar-search-clear-off", this.searchInput.value === "");
	}

	/** Test-only visibility into the live query (scripts/test-panel-fold.mjs). */
	searchQueryForTest(): string {
		return this.query;
	}

	/** Test-only typing into the box without firing an input event. */
	setSearchTextForTest(value: string): void {
		this.query = value;
		this.searchInput.value = value;
		this.syncClearButton();
	}

	async refresh(): Promise<void> {
		try {
			// Content search runs in the SDK (listAll has no transcript text in the DTO).
			store.history = this.query.trim() ? await window.pi.searchSessions(this.query) : await window.pi.listSessions();
		} catch (err) {
			console.warn("[sidebar] failed to list sessions", err);
			return;
		}
		this.render();
	}

	render(): void {
		// Collapsed: a thin rail with just the expand affordance. Idempotent so
		// session-event refreshes never churn the DOM (or the focus) while folded.
		if (this.root.classList.contains("sidebar-collapsed")) {
			if (this.root.firstElementChild !== this.rail) this.root.replaceChildren(this.rail);
			return;
		}

		// Re-attach the static chrome only when it is missing (first paint or
		// coming back from the collapsed rail) — never while it is already live.
		if (this.searchWrap.parentElement !== this.root) {
			this.root.replaceChildren(this.header, this.searchWrap, this.resizer, this.content);
		}

		// Only the dynamic region below the chrome is rebuilt; the list's
		// scroll position survives a refresh.
		const previousList = this.content.firstElementChild;
		const scrollTop = previousList?.classList.contains("sidebar-list") ? previousList.scrollTop : 0;
		if (store.history.length === 0) {
			this.content.replaceChildren(el("div", "sidebar-empty", this.query.trim() ? "No matches" : "No sessions yet"));
			return;
		}
		const list = el("div", "sidebar-list");
		for (const item of store.history) list.append(this.renderItem(item));
		this.content.replaceChildren(list);
		list.scrollTop = scrollTop;
	}

	private renderItem(item: SessionListItemDTO): HTMLElement {
		const row = el("div", "sidebar-item");
		const liveTabId = store.liveSessions.get(item.id);
		if (liveTabId === store.activeTabId) row.classList.add("sidebar-item-active");
		if (liveTabId) {
			const tab = store.tabs.get(liveTabId);
			const dot = el("span", tab?.streaming ? "sidebar-dot sidebar-dot-working" : "sidebar-dot");
			dot.title = tab?.streaming ? "Working…" : "Open in a tab";
			row.append(dot);
		}

		const body = el("div", "sidebar-item-body");
		const title = item.name || item.firstMessage || "(empty session)";
		body.append(el("div", "sidebar-item-title", title.replace(/\s+/g, " ").trim()));
		const meta = el(
			"div",
			"sidebar-item-meta",
			`${relativeTime(item.modified)} · ${item.messageCount} msg`,
		);
		const cwdSpan = el("span", "sidebar-item-cwd", item.cwd.split(/[/\\]/).filter(Boolean).pop() || item.cwd);
		cwdSpan.title = item.cwd;
		meta.append(" · ", cwdSpan);
		body.append(meta);
		row.append(body);

		// Delete affordance: hover-revealed ✕ (CSS), must never reach the row's
		// resume click. The confirm + live-tab refusal live in the onDelete host.
		const del = el("button", "sidebar-delete", "✕");
		del.title = "Delete session";
		del.addEventListener("click", (e) => {
			e.stopPropagation();
			this.onDelete?.(item);
		});
		row.append(del);

		row.title = `${item.cwd}\n${new Date(item.modified).toLocaleString()}`;
		row.addEventListener("click", () => this.onResume(item));
		return row;
	}
}
