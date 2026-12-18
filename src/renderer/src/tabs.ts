/**
 * Tab bar: one pill per tab — a status dot (pulses while the tab runs: a turn
 * streaming or the context compacting), the
 * label, and a close button that appears on hover or when the tab is active.
 * The session's profile lives in the composer strip now, where it reads as part
 * of what you are about to send rather than as chrome on the tab.
 */

import { t } from "../../shared/i18n/index.ts";
import { icon } from "./icons.ts";
import { store, tabIsRunning, type TabState } from "./store.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

export class TabsBar {
	private root: HTMLElement;

	constructor(root: HTMLElement) {
		this.root = root;
	}

	render(): void {
		this.root.replaceChildren();
		for (const tabId of store.order) {
			const tab = store.tabs.get(tabId);
			if (tab) this.root.append(this.renderTab(tab));
		}
		// Trailing "+": the strip is where you look to start the next session, so
		// it keeps the one entry point (⌘N does the same thing). Sprite glyph, not
		// a text "+": a character renders at a different weight in every tab row.
		const add = el("button", "tab-add");
		add.title = t("tabs.newChat");
		const addIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		addIcon.setAttribute("class", "ic ic-sm");
		const addUse = document.createElementNS("http://www.w3.org/2000/svg", "use");
		addUse.setAttribute("href", "#i-plus");
		addIcon.append(addUse);
		add.append(addIcon);
		add.addEventListener("click", () => window.dispatchEvent(new CustomEvent("pi:new-tab")));
		this.root.append(add);
	}

	private renderTab(tab: TabState): HTMLElement {
		const node = el("div", "tab");
		node.dataset.tabId = tab.tabId;
		if (tab.tabId === store.activeTabId) node.classList.add("tab-active");
		node.title = tab.kind === "cowork" ? `${t("tabs.coworkTitle")}\n${tab.model || ""}` : `${tab.cwd}\n${tab.model || ""}`;

		// Status dot: pulsing green while the tab runs (streaming or compacting),
		// plain otherwise. One dot carries the state the old spinner did without
		// adding a spinner ring to every resting tab.
		const dot = el("span", "tab-dot");
		if (tabIsRunning(tab)) dot.classList.add("tab-dot-live");
		node.append(dot);

		// A cowork tab has no folder in its tooltip or label to say what it is, and
		// its label is the plain session title, so the strip carries one small
		// sparkle chip instead — the same mark the startup pane's switch uses.
		if (tab.kind === "cowork") {
			const kind = el("span", "tab-kind");
			kind.append(icon("sparkle", "sm"));
			kind.title = t("tabs.coworkKindTip");
			node.append(kind);
		}

		const label = el("span", "tab-label", store.tabLabel(tab));
		// Rename on double-click: the same dialog the ⋯ menu opens, without
		// making the user find the menu first.
		label.title = t("tabs.renameTip");
		label.addEventListener("dblclick", (e) => {
			e.stopPropagation();
			window.dispatchEvent(new CustomEvent("pi:rename-tab", { detail: { tabId: tab.tabId } }));
		});
		node.append(label);

		const close = el("button", "tab-close");
		close.append(icon("x", "sm"));
		close.title = t("tabs.closeTip");
		close.addEventListener("click", (e) => {
			e.stopPropagation();
			window.dispatchEvent(new CustomEvent("pi:close-tab", { detail: { tabId: tab.tabId } }));
		});
		node.append(close);

		node.addEventListener("click", () => {
			store.setActive(tab.tabId);
		});
		return node;
	}
}
