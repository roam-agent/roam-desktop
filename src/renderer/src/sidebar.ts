/**
 * Sidebar: session history from the SDK (SessionManager.listAll / search),
 * flat and ordered by last activity, newest first. Live sessions show a
 * working (streaming or compacting) dot; the active tab's session row is
 * highlighted.
 * The search box runs the SDK's content search (titles + transcript text).
 * The head carries two controls: the Load pill (import a `.roam` archive) and
 * a hide button that folds the panel (⌘/Ctrl+B); the right edge drags to
 * resize. Click resumes (or activates the open tab); each row carries a
 * hover-revealed ✕ that asks the host to delete the transcript (confirmed +
 * live-tab-guarded in main.ts).
 */

import { onLocaleChange, t, tn } from "../../shared/i18n/index.ts";
import type {
	RemoteKnownDeviceDTO,
	RemoteStateDTO,
	RemoteTabDTO,
	SessionListItemDTO,
} from "../../shared/ipc-types.ts";
import { isRtl } from "./i18n-boot.ts";
import { icon } from "./icons.ts";
import { openPopover, popHead, popRow, popSep } from "./menu-pop.ts";
import { store, tabIsRunning } from "./store.ts";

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
	if (minutes < 1) return t("sidebar.justNow");
	if (minutes < 60) return t("sidebar.minutesAgo", { count: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return t("sidebar.hoursAgo", { count: hours });
	const days = Math.floor(hours / 24);
	if (days < 30) return t("sidebar.daysAgo", { count: days });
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
	/** Built with the header (see `createHeader`), relabelled on a locale switch. */
	private brandSub!: HTMLElement;
	private resizer: HTMLElement;
	private header: HTMLElement;
	private rail: HTMLElement;
	private content: HTMLElement;
	private query = "";
	/** Signature of the last streamed search push, so identical pushes skip a render. */
	private searchPushSig = "";
	private searchTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private onResume: (item: SessionListItemDTO) => void;
	private onDelete: ((item: SessionListItemDTO) => void) | undefined;
	/** Pin/unpin a session; the host persists the id list and re-renders. */
	onTogglePin: ((item: SessionListItemDTO) => void) | undefined;
	/** Per-row verbs that need a live tab (they call SDK capabilities). */
	onRename: ((item: SessionListItemDTO) => void) | undefined;
	onExport: ((item: SessionListItemDTO) => void) | undefined;
	private pinned = new Set<string>();
	/** Pin order (oldest pin first) — the Pinned group keeps it. */
	private pinOrder: string[] = [];
	private onLoad: (() => void) | undefined;
	/** ⌘K pill: opens the command palette. */
	onPalette: (() => void) | undefined;
	/** Rows in visual order (pinned group first) — the keyboard walk's list. */
	private rows: { el: HTMLElement; item: SessionListItemDTO }[] = [];
	/** Keyboard-highlighted row index; -1 means the search box owns ↑/↓. */
	private activeRow = -1;
	/** Remote groups the user unfolded. Held outside the render so a re-render
	 *  (every beacon, every tab event) does not fold a group under the pointer. */
	private remoteOpen = new Set<string>();
	/** Open a session that lives on another machine: main.ts owns the tab. */
	onOpenRemote: ((device: RemoteKnownDeviceDTO, tab: RemoteTabDTO) => void) | undefined;
	/** "Send a prompt…" on a device — `roam -p` semantics on the other machine. */
	onPromptDevice: ((device: RemoteKnownDeviceDTO) => void) | undefined;
	/** Outgoing pairing, started here because that machine is not ours. */
	onPair: ((deviceId: string) => void) | undefined;

	/** Pinned session ids: the Pinned group's contents, oldest pin first. */
	setPinned(ids: string[]): void {
		this.pinOrder = [...ids];
		this.pinned = new Set(ids);
		this.render();
	}

	constructor(
		root: HTMLElement,
		onResume: (item: SessionListItemDTO) => void,
		onDelete?: (item: SessionListItemDTO) => void,
		/** History banner's Load button: restore a `.roam` archive as a tab. */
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
		this.searchInput.placeholder = t("sidebar.searchPlaceholder");
		this.searchInput.classList.add("sidebar-search-input");
		this.searchInput.title = t("sidebar.searchTitle");
		this.searchInput.addEventListener("input", () => {
			this.query = this.searchInput.value;
			this.syncClearButton();
			// The rows under the highlight are about to be replaced by a new
			// set, so a stale index would point at a stranger's session.
			this.setActiveRow(-1, false);
			this.scheduleSearch();
		});
		this.searchInput.addEventListener("keydown", (e) => {
			if (e.key === "Escape") {
				e.preventDefault();
				// Esc releases the keyboard highlight; the query itself stays (the
				// ✕ button is the only thing that clears it).
				this.setActiveRow(-1, false);
			} else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				if (this.rows.length === 0) return;
				e.preventDefault();
				this.moveActiveRow(e.key === "ArrowDown" ? 1 : -1);
			} else if (e.key === "Enter" && this.activeRow >= 0) {
				e.preventDefault();
				const row = this.rows[this.activeRow];
				this.setActiveRow(-1, false);
				if (row) this.onResume(row.item);
			}
		});
		this.searchClear = el("button", "sidebar-search-clear", "✕") as HTMLButtonElement;
		this.searchClear.title = t("sidebar.clearSearch");
		this.searchClear.addEventListener("click", () => this.clearSearch());
		this.searchWrap = el("div", "sidebar-search-wrap");
		this.searchWrap.append(icon("search", "sm"), this.searchInput, this.searchClear);
		// Chrome, not content: the search box and the header are built once, so a
		// language switch has to revisit them explicitly (see `relabelChrome`).
		onLocaleChange(() => this.relabelChrome());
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
		// The prototype's head: a wordmark block on the left (the app's name is
		// the panel's title — "History" said nothing the rows did not), then the
		// two things you can do to the panel itself.
		const header = el("div", "sidebar-header");
		const brand = el("div", "sidebar-brand");
		const brandRow = el("div", "sidebar-brand-row");
		brandRow.append(el("span", "sidebar-wordmark", "Roam"), el("span", "sidebar-alpha", "ALPHA"));
		this.brandSub = el("div", "sidebar-brand-sub", t("sidebar.brandSub"));
		brand.append(brandRow, this.brandSub);
		header.append(brand);
		// Command palette: the prototype's ⌘K pill. Icon + chord, no label —
		// the chord is the discoverability step and the title spells it out.
		const paletteBtn = el("button", "sidebar-palette");
		paletteBtn.title = t("sidebar.paletteTip");
		paletteBtn.setAttribute("aria-label", t("sidebar.paletteAria"));
		paletteBtn.append(icon("command", "sm"), el("span", "sidebar-palette-kbd", "⌘K"));
		paletteBtn.addEventListener("click", () => this.onPalette?.());
		header.append(paletteBtn);
		// Load is the one head action kept: it restores a `.roam` archive (the
		// TUI's /import) as a new tab, which is a history-panel concern rather
		// than a per-tab one. Reload (⌘R) and collapse (⌘B) are keyboard-only:
		// a quiet head is the point, and both are one keystroke away.
		const loadBtn = el("button", "sidebar-load");
		loadBtn.title = t("sidebar.loadTip");
		loadBtn.setAttribute("aria-label", t("sidebar.loadAria"));
		// Icon-only: the head holds three controls, and the label was the widest
		// thing in it — the tooltip says what the glyph means.
		loadBtn.append(icon("import", "sm"));
		loadBtn.addEventListener("click", () => this.onLoad?.());
		// Hide is a real control, not a keyboard secret: the panel head is the
		// only place the eye lands when you want the transcript to be wider.
		const hideBtn = el("button", "panel-hide");
		hideBtn.title = t("sidebar.hideTip");
		hideBtn.setAttribute("aria-label", t("sidebar.hideAria"));
		hideBtn.append(icon("panel"));
		hideBtn.addEventListener("click", () => this.toggle());
		header.append(loadBtn, hideBtn);
		return header;
	}

	private createRail(): HTMLElement {
		const expand = el("button", "sidebar-expand");
		expand.title = t("sidebar.showTip");
		expand.setAttribute("aria-label", t("sidebar.showAria"));
		expand.append(icon("panel", "flip"));
		expand.addEventListener("click", () => this.toggle());
		return expand;
	}

	/** Drag handle on the panel's right edge; live-adjusts #app's grid column
	 *  via the --sidebar-w var and persists the width on release. */
	private createResizer(): HTMLElement {
		const handle = el("div", "sidebar-resizer");
		handle.title = t("sidebar.resizeTip");
		handle.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			const startX = e.clientX;
			const startWidth = this.root.getBoundingClientRect().width;
			handle.setPointerCapture(e.pointerId);
			handle.classList.add("sidebar-resizer-active");
			// The handle sits on the panel's inline end, so dragging *away from* the
			// rail grows it — which is +x in LTR and -x in a mirrored document.
			const sign = isRtl() ? -1 : 1;
			const move = (ev: PointerEvent): void => {
				document.documentElement.style.setProperty("--sidebar-w", `${clampSidebarWidth(startWidth + sign * (ev.clientX - startX))}px`);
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
		this.setActiveRow(-1, false);
		this.searchInput.focus();
		void this.refresh();
	}

	/**
	 * Walk the result rows from the search box: ↓ enters the list at the first
	 * row, ↑ at the last, and both step from there. Focus stays in the input —
	 * the walk is a highlight, not a focus move — so typing keeps filtering and
	 * Enter opens the row under it. Clamped, never wrapped: running off the end
	 * of the list is easier to feel than a jump back to the top.
	 */
	private moveActiveRow(delta: number): void {
		if (this.rows.length === 0) return;
		const next = this.activeRow < 0 ? (delta > 0 ? 0 : this.rows.length - 1) : this.activeRow + delta;
		this.setActiveRow(Math.min(this.rows.length - 1, Math.max(0, next)), true);
	}

	private setActiveRow(index: number, scroll: boolean): void {
		this.activeRow = index;
		this.paintActiveRow(scroll);
	}

	/** Re-apply the highlight after a rebuild: render() re-creates every row. */
	private paintActiveRow(scroll: boolean): void {
		if (this.activeRow >= this.rows.length) this.activeRow = this.rows.length - 1;
		this.rows.forEach((row, index) => row.el.classList.toggle("sidebar-item-kbd", index === this.activeRow));
		if (scroll && this.activeRow >= 0) this.rows[this.activeRow]?.el.scrollIntoView({ block: "nearest" });
	}

	/** Test-only view of the keyboard walk (scripts/test-sidebar-search.mjs). */
	activeRowForTest(): number {
		return this.activeRow;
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
		// Typing releases the keyboard highlight (a stale index would point at a
		// row the new query is about to replace).
		this.setActiveRow(-1, false);
	}

	async refresh(): Promise<void> {
		// Both listing paths take seconds on a big store, so the box can move on
		// while one runs. A late answer for a query the user already typed past is
		// dropped — including the empty answer the host gives a superseded search,
		// which must never land in `store.history` (the newer refresh owns the list).
		const query = this.query;
		let rows: SessionListItemDTO[];
		try {
			// Content search runs in the SDK (listAll has no transcript text in the DTO).
			rows = query.trim() ? await window.pi.searchSessions(query) : await window.pi.listSessions();
		} catch (err) {
			console.warn("[sidebar] failed to list sessions", err);
			return;
		}
		if (query !== this.query) return;
		store.history = rows;
		this.render();
	}

	/**
	 * Matches the host streamed while a search sweep ran (session-list.ts): the
	 * hits found so far, then the settled set. Anything for a query the box has
	 * since moved past is dropped — the newer refresh owns the list.
	 */
	applyPushedSearch(query: string, rows: SessionListItemDTO[]): void {
		const text = query.trim();
		if (this.query.trim() !== text) return;
		// The host streams on a cadence, so a sweep whose matches stopped growing
		// would otherwise rebuild every row for the same set.
		const sig = `${text}|${rows.length}|${rows[0]?.id ?? ""}|${rows.at(-1)?.id ?? ""}`;
		if (sig === this.searchPushSig) return;
		this.searchPushSig = sig;
		store.history = rows;
		this.render();
	}

	/**
	 * Rows pushed by the host (session-list.ts): the cached or partial listing
	 * while a store sweep runs, then the settled list. Search owns the list
	 * while a query is live — its matches are not the unfiltered rows.
	 */
	applyPushedRows(rows: SessionListItemDTO[]): void {
		if (this.query.trim()) return;
		store.history = rows;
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
			this.rows = [];
			this.activeRow = -1;
			// A machine with no local history still has remote peers to show: the
			// empty hint goes under them, never instead of them.
			const remoteOnly = this.renderRemote();
			const list = el("div", "sidebar-list");
			if (remoteOnly) list.append(remoteOnly);
			list.append(
				el("div", "sidebar-empty", this.query.trim() ? t("sidebar.noMatches") : t("sidebar.empty")),
			);
			this.content.replaceChildren(list);
			list.scrollTop = scrollTop;
			return;
		}
		const list = el("div", "sidebar-list");
		// The Remote group comes before the history: a session on another machine
		// is the thing the user just opened a window for (index.html's order).
		const remote = this.renderRemote();
		if (remote) list.append(remote);
		// Visual order is also the keyboard walk's order (pinned group first).
		const rows: { el: HTMLElement; item: SessionListItemDTO }[] = [];
		const addRow = (item: SessionListItemDTO, pinned: boolean): void => {
			const row = this.renderItem(item);
			if (pinned) row.classList.add("sidebar-item-pinned");
			list.append(row);
			rows.push({ el: row, item });
		};
		// Pinned rows come first under their own group; the time buckets skip
		// them so no session ever shows up twice.
		const pinnedItems = this.pinnedOrder(store.history);
		const rest = store.history.filter((item) => !this.pinned.has(item.id));
		if (pinnedItems.length > 0) {
			list.append(el("div", "sidebar-group", t("sidebar.pinned")));
			for (const item of pinnedItems) addRow(item, true);
		}
		let bucket = "";
		for (const item of rest) {
			const group = groupFor(Date.parse(item.modified));
			if (group !== bucket) {
				bucket = group;
				list.append(el("div", "sidebar-group", group));
			}
			addRow(item, false);
		}
		this.content.replaceChildren(list);
		list.scrollTop = scrollTop;
		this.rows = rows;
		this.paintActiveRow(false);
	}

	/**
	 * The Remote group: one foldable row per device this machine holds a token
	 * for, that device's open sessions hanging under it, a "Send a prompt…" row
	 * (the `roam -p` path), and — for devices that are *not* ours — a blocked row
	 * and the pairing entry point. Discovery itself lives in Settings › Remote;
	 * this group only lists what is already reachable.
	 */
	private renderRemote(): HTMLElement | null {
		const state = store.remoteState;
		if (!state) return null;
		const blocked = state.peers.filter((peer) => peer.state === "blocked");
		// A peer this machine already controls is drawn as a device row above, and
		// the machine it lives on can never pair with itself.
		const unpaired = state.peers.filter((peer) => peer.state === "discovered" && !peer.controlling);
		if (state.devices.length === 0 && blocked.length === 0 && unpaired.length === 0) return null;

		const box = el("div", "sidebar-remote");
		const head = el("div", "sidebar-group sidebar-group-remote");
		head.append(el("span", undefined, t("remote.group")));
		// The count is the honest one: devices actually controlled, not beacons seen.
		if (state.devices.length > 0) head.append(el("span", "sidebar-group-count", String(state.devices.length)));
		// One control for the whole group: a beacon the subnet sweep missed and a
		// session opened over there since the last push are the same question —
		// "is this list current?" — and both are answered by asking again.
		const rescan = el("button", "sidebar-group-btn") as HTMLButtonElement;
		rescan.title = t("remote.refreshAll");
		rescan.setAttribute("aria-label", t("remote.refreshAll"));
		rescan.append(icon("refresh", "sm"));
		rescan.addEventListener("click", () => void this.refreshRemote(rescan));
		head.append(rescan);
		box.append(head);

		for (const device of state.devices) box.append(this.renderDevice(device));
		for (const peer of blocked) box.append(this.renderBlockedPeer(peer.deviceId, peer.name));
		if (unpaired.length > 0) box.append(this.renderPairRow(unpaired));
		return box;
	}

	/**
	 * Refresh the group: sweep the LAN for beacons (the devices themselves) and
	 * then re-pull each known device's open sessions, since a beacon only says
	 * the machine is there — not what it has open. The glyph turns while it runs;
	 * the button is disabled so a second click cannot stack a sweep on a sweep.
	 */
	private async refreshRemote(button: HTMLButtonElement): Promise<void> {
		if (button.disabled) return;
		button.disabled = true;
		button.classList.add("sidebar-group-btn-busy");
		try {
			store.applyRemoteState(await window.pi.remoteRescan());
			const devices = store.remoteState?.devices ?? [];
			// Each device answer repaints the group through the usual push, so only
			// the failures need saying — and a device that went away is not one.
			await Promise.all(
				devices.map((device) =>
					window.pi.remoteRefreshTabs(device.deviceId).catch((err) => {
						console.warn("[sidebar] refresh tabs failed", device.deviceId, err);
						return null;
					}),
				),
			);
		} catch (err) {
			console.warn("[sidebar] remote refresh failed", err);
		} finally {
			if (button.isConnected) {
				button.disabled = false;
				button.classList.remove("sidebar-group-btn-busy");
			}
		}
	}

	/** One controlled device: its row, and its open sessions when unfolded. */
	private renderDevice(device: RemoteKnownDeviceDTO): HTMLElement {
		const open = this.remoteOpen.has(device.deviceId);
		const running = device.tabs.filter((tab) => tab.running).length;
		const row = el("div", "sidebar-item sidebar-peer");
		if (!device.online) row.classList.add("sidebar-peer-offline");

		const glyph = el("span", "sidebar-item-glyph");
		glyph.append(icon("monitor", "sm"));
		row.append(glyph);

		const body = el("div", "sidebar-item-body");
		const title = el("div", "sidebar-item-title", device.name);
		if (device.online) title.append(el("span", "sidebar-peer-live"));
		body.append(title);
		const sub = device.error
			? device.error
			: device.tabs.length === 0
				? t("remote.peerNoTabs")
				: t("remote.peerSub", { host: device.host, count: running });
		body.append(el("div", "sidebar-item-meta", sub));
		row.append(body);

		const tools = el("div", "sidebar-item-tools");
		const menuBtn = el("button", "sidebar-tool") as HTMLButtonElement;
		menuBtn.type = "button";
		menuBtn.title = t("remote.deviceActions");
		menuBtn.setAttribute("aria-label", t("remote.deviceActions"));
		menuBtn.append(icon("dots", "sm"));
		menuBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			this.openDeviceMenu(device, menuBtn);
		});
		tools.append(menuBtn);
		row.append(tools);
		row.append(icon(open ? "chevron-down" : "chev-right", "sm", "sidebar-peer-chev"));

		row.title = device.address ? `${device.name} · ${device.address}:${device.port}` : device.name;
		row.addEventListener("click", () => {
			if (open) this.remoteOpen.delete(device.deviceId);
			else this.remoteOpen.add(device.deviceId);
			this.render();
		});

		const wrap = el("div", "sidebar-peer-group");
		wrap.append(row);
		if (!open) return wrap;

		const kids = el("div", "sidebar-kids");
		for (const tab of device.tabs) kids.append(this.renderRemoteTab(device, tab));
		// `roam -p` on that machine: a prompt with no tab named. The target opens
		// (or reuses) a cowork tab of its own and answers there.
		const add = el("div", "sidebar-item sidebar-kid sidebar-kid-add");
		const addGlyph = el("span", "sidebar-item-glyph");
		addGlyph.append(icon("sparkle", "sm"));
		add.append(addGlyph);
		const addBody = el("div", "sidebar-item-body");
		addBody.append(el("div", "sidebar-item-title", t("remote.sendPrompt")));
		addBody.append(el("div", "sidebar-item-meta", t("remote.sendPromptSub", { device: device.name })));
		add.append(addBody);
		add.addEventListener("click", () => this.onPromptDevice?.(device));
		kids.append(add);
		wrap.append(kids);
		return wrap;
	}

	/** One session running on that device; clicking it opens a tab here. */
	private renderRemoteTab(device: RemoteKnownDeviceDTO, tab: RemoteTabDTO): HTMLElement {
		const row = el("div", "sidebar-item sidebar-kid");
		const localTab = store.remoteTabFor(device.deviceId, tab.remoteTabId);
		if (localTab?.tabId === store.activeTabId) row.classList.add("sidebar-item-active");

		const glyph = el("span", "sidebar-item-glyph");
		if (tab.running) {
			const dot = el("span", "sidebar-dot sidebar-dot-working");
			dot.title = t("sidebar.workingTip");
			glyph.append(dot);
		} else if (localTab) {
			const dot = el("span", "sidebar-dot");
			dot.title = t("sidebar.openTip");
			glyph.append(dot);
		} else {
			// A session on that machine, not the machine: the monitor one level up is
			// the device, so this row carries the remote-session mark instead — the
			// same bubble a local history row has, with its arrow pointing away.
			glyph.append(icon("remote", "sm"));
		}
		row.append(glyph);

		const body = el("div", "sidebar-item-body");
		body.append(el("div", "sidebar-item-title", tab.title || t("sidebar.emptySession")));
		const where = tab.kind === "cowork" ? "cowork" : tab.cwd.split(/[/\\]/).filter(Boolean).pop() || tab.cwd;
		body.append(
			el("div", "sidebar-item-meta", `${tab.running ? t("remote.running") : t("remote.idle")} · ${where}`),
		);
		row.append(body);
		row.title = tab.kind === "cowork" ? device.name : `${device.name} · ${tab.cwd}`;
		row.addEventListener("click", () => {
			// Already open here: just bring its tab forward (the row's active class
			// follows in the next render).
			if (localTab) store.setActive(localTab.tabId);
			else this.onOpenRemote?.(device, tab);
		});
		return row;
	}

	/** A device that refused this machine: it is listed so the block is visible
	 *  where the user looks, with the one verb that can lift it. */
	private renderBlockedPeer(deviceId: string, name: string): HTMLElement {
		const row = el("div", "sidebar-item sidebar-peer sidebar-peer-blocked");
		const glyph = el("span", "sidebar-item-glyph");
		glyph.append(icon("shield", "sm"));
		row.append(glyph);
		const body = el("div", "sidebar-item-body");
		body.append(el("div", "sidebar-item-title", name));
		body.append(el("div", "sidebar-item-meta", t("remote.blockedOnThis")));
		row.append(body);
		const tools = el("div", "sidebar-item-tools");
		const menuBtn = el("button", "sidebar-tool") as HTMLButtonElement;
		menuBtn.type = "button";
		menuBtn.title = t("remote.deviceActions");
		menuBtn.setAttribute("aria-label", t("remote.deviceActions"));
		menuBtn.append(icon("dots", "sm"));
		menuBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			const menu = openPopover({ anchor: menuBtn, side: "down", width: 210, align: "right" });
			menu.append(
				popHead(name),
				popRow({
					iconName: "shield",
					label: t("remote.unblock"),
					run: () => void window.pi.remoteUnblock(deviceId).then((next) => store.applyRemoteState(next)),
				}),
			);
		});
		tools.append(menuBtn);
		row.append(tools);
		return row;
	}

	/** Connecting always starts on the machine that wants control, so this row —
	 *  and only this row — names the devices seen on the network but not ours. */
	private renderPairRow(peers: RemoteStateDTO["peers"]): HTMLElement {
		const row = el("div", "sidebar-item sidebar-peer sidebar-peer-pair");
		const glyph = el("span", "sidebar-item-glyph");
		glyph.append(icon("plug", "sm"));
		row.append(glyph);
		const body = el("div", "sidebar-item-body");
		body.append(el("div", "sidebar-item-title", t("remote.pairButton")));
		const count = peers.length;
		body.append(el("div", "sidebar-item-meta", tn("plural.peers", count)));
		row.append(body);
		row.addEventListener("click", () => {
			const menu = openPopover({ anchor: row, side: "down", width: 268, align: "left" });
			menu.append(popHead(t("remote.nearby")));
			for (const peer of peers) {
				menu.append(
					popRow({
						iconName: "monitor",
						label: peer.name,
						hint: peer.address,
						run: () => this.onPair?.(peer.deviceId),
					}),
				);
			}
		});
		return row;
	}

	private openDeviceMenu(device: RemoteKnownDeviceDTO, anchor: HTMLElement): void {
		const menu = openPopover({ anchor, side: "down", width: 232, align: "right" });
		menu.append(
			popHead(device.name),
			popRow({ iconName: "sparkle", label: t("remote.sendPrompt"), run: () => this.onPromptDevice?.(device) }),
			popRow({
				iconName: "refresh",
				label: t("remote.refresh"),
				run: () => {
					// Main re-polls that device; the pushed state carries the new rows.
					void window.pi.remoteRefreshTabs(device.deviceId);
				},
			}),
			popSep(),
			popRow({
				iconName: "trash",
				label: t("remote.forget"),
				danger: true,
				run: () => {
					void window.pi.remoteForgetDevice(device.deviceId).then((next) => store.applyRemoteState(next));
				},
			}),
		);
	}

	private renderItem(item: SessionListItemDTO): HTMLElement {
		const row = el("div", "sidebar-item");
		const liveTabId = store.liveSessions.get(item.id);
		if (liveTabId === store.activeTabId) row.classList.add("sidebar-item-active");
		// Fixed 16px glyph column (the prototype's rhythm): every row carries a
		// mark, so titles line up whether or not a session is open in a tab.
		const glyph = el("span", "sidebar-item-glyph");
		const liveTab = liveTabId ? store.tabs.get(liveTabId) : undefined;
		const running = tabIsRunning(liveTab);
		if (running) {
			// Work in flight outranks the kind: the dot is the same signal the tab
			// strip carries, and a working session must not look idle.
			const dot = el("span", "sidebar-dot sidebar-dot-working");
			dot.title = t("sidebar.workingTip");
			glyph.append(dot);
		} else if (item.kind === "cowork") {
			// A cowork session gets the kind's own mark: it has no folder to be
			// filed under, so the ordinary session glyph would say "a conversation
			// somewhere in a project" about one that is not in a project at all.
			// Open-in-a-tab is the dot's *other* meaning and the row is already
			// lit as the active tab, so the mark loses nothing here.
			const mark = icon("sparkle", "sm");
			mark.classList.add("sidebar-item-cowork");
			mark.setAttribute("aria-label", t("sidebar.coworkAria"));
			glyph.append(mark);
		} else if (liveTabId) {
			const dot = el("span", "sidebar-dot");
			dot.title = t("sidebar.openTip");
			glyph.append(dot);
		} else {
			glyph.append(icon("message", "sm"));
		}
		row.append(glyph);

		const body = el("div", "sidebar-item-body");
		const title = item.name || item.firstMessage || t("sidebar.emptySession");
		body.append(el("div", "sidebar-item-title", title.replace(/\s+/g, " ").trim()));
		const meta = el(
			"div",
			"sidebar-item-meta",
			t("sidebar.meta", { time: relativeTime(item.modified), count: item.messageCount }),
		);
		// A pinned row says so at rest — the group header only explains the list
		// while every pinned row still reads as an ordinary session.
		if (this.pinned.has(item.id)) {
			const pin = el("span", "sidebar-item-pin");
			pin.title = t("sidebar.pinnedTip");
			pin.append(icon("pin", "sm"));
			meta.prepend(pin, " ");
		}
		// A cowork row stops at the title's own facts: its cwd is a minted scratch
		// workspace (`~/.roam-desktop/cowork/<stamp>-<id>`), not a place the user
		// chose, so naming it (or showing it in the tooltip) tells them nothing.
		if (item.kind !== "cowork") {
			const cwdSpan = el("span", "sidebar-item-cwd", item.cwd.split(/[/\\]/).filter(Boolean).pop() || item.cwd);
			cwdSpan.title = item.cwd;
			meta.append(" · ", cwdSpan);
		}
		body.append(meta);
		row.append(body);

		// Row tools (hover-revealed, like the prototype): ⋯ for the session verbs
		// and a trash for the one destructive verb. Both swallow the click so a
		// tool never doubles as "open this session"; confirm + the running-tab
		// refusal stay in the host.
		const tools = el("div", "sidebar-item-tools");
		const menuBtn = el("button", "sidebar-tool") as HTMLButtonElement;
		menuBtn.type = "button";
		menuBtn.title = t("sidebar.actionsTip");
		menuBtn.setAttribute("aria-label", t("sidebar.actionsTip"));
		menuBtn.append(icon("dots", "sm"));
		menuBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			this.openRowMenu(item, menuBtn);
		});
		const del = el("button", "sidebar-tool sidebar-tool-danger") as HTMLButtonElement;
		del.type = "button";
		del.title = t("sidebar.deleteTip");
		del.setAttribute("aria-label", t("sidebar.deleteTip"));
		del.append(icon("trash", "sm"));
		del.addEventListener("click", (e) => {
			e.stopPropagation();
			this.onDelete?.(item);
		});
		tools.append(menuBtn, del);
		row.append(tools);

		row.title = item.kind === "cowork" ? new Date(item.modified).toLocaleString() : `${item.cwd}\n${new Date(item.modified).toLocaleString()}`;
		row.addEventListener("click", () => this.onResume(item));
		return row;
	}

	/**
	 * Re-apply the panel's static chrome after a language switch. The header,
	 * the search box and the resize handle are built once at construction, so
	 * `applyI18n(document)` cannot reach them: they carry no `data-i18n`
	 * (they are not markup), and each holds a different attribute (a
	 * placeholder, two titles, an aria-label). The list itself re-renders.
	 */
	private relabelChrome(): void {
		this.searchInput.placeholder = t("sidebar.searchPlaceholder");
		this.searchInput.title = t("sidebar.searchTitle");
		this.searchClear.title = t("sidebar.clearSearch");
		this.brandSub.textContent = t("sidebar.brandSub");
		this.resizer.title = t("sidebar.resizeTip");
		const tip = (selector: string, text: string): void => {
			const node = this.root.querySelector<HTMLElement>(selector);
			if (!node) return;
			node.title = text;
			node.setAttribute("aria-label", text.split("  ")[0] ?? text);
		};
		tip(".sidebar-palette", t("sidebar.paletteTip"));
		tip(".sidebar-load", t("sidebar.loadAria"));
		tip(".panel-hide", t("sidebar.hideAria"));
		tip(".sidebar-expand", t("sidebar.showAria"));
		this.render();
	}

	/** Pinned ids in the order they were pinned; unknown ids are ignored. */
	private pinnedOrder(items: SessionListItemDTO[]): SessionListItemDTO[] {
		const byId = new Map(items.map((item) => [item.id, item]));
		const out: SessionListItemDTO[] = [];
		for (const id of this.pinOrder) {
			const item = byId.get(id);
			if (item) out.push(item);
		}
		// Pins made in an earlier run (or filtered out of `items`) still show
		// while their transcript exists — order them after the known ones.
		for (const item of items) {
			if (this.pinned.has(item.id) && !this.pinOrder.includes(item.id)) out.push(item);
		}
		return out;
	}

	/**
	 * The row's ⋯ menu: the prototype's session verbs with the glyphs it used.
	 * Rename / export drive a live session (they call SDK capabilities on
	 * a tab), so for a transcript that is not open they are disabled and say
	 * how to get there — clicking the row is what opens it.
	 */
	private openRowMenu(item: SessionListItemDTO, anchor: HTMLElement): void {
		const live = Boolean(store.liveSessions.get(item.id));
		const isPinned = this.pinned.has(item.id);
		const why = live ? undefined : t("sidebar.openFirst");
		const menu = openPopover({ anchor, side: "down", width: 236, align: "right" });
		menu.append(
			popHead(t("sidebar.menuHead")),
			popRow({ iconName: "message", label: t("sidebar.open"), run: () => this.onResume(item) }),
			popRow({ iconName: "pencil", label: t("sidebar.rename"), disabled: !live, title: why, run: () => this.onRename?.(item) }),
			popRow({
				iconName: "pin",
				label: isPinned ? t("sidebar.unpin") : t("sidebar.pin"),
				checked: isPinned,
				run: () => this.onTogglePin?.(item),
			}),
			popRow({ iconName: "export", label: t("sidebar.exportRow"), disabled: !live, title: why, run: () => this.onExport?.(item) }),
			popSep(),
			popRow({ iconName: "trash", label: t("sidebar.deleteRow"), danger: true, run: () => this.onDelete?.(item) }),
		);
	}
}

/** History groups, newest bucket first: Today / Yesterday / Earlier. */
function groupFor(timestamp: number): string {
	const now = new Date();
	const then = new Date(timestamp);
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (then.getTime() >= startOfToday) return t("sidebar.today");
	if (then.getTime() >= startOfToday - 86_400_000) return t("sidebar.yesterday");
	return t("sidebar.earlier");
}
