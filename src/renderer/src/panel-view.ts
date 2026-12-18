/**
 * Inline panel cards — renderer side.
 *
 * A command's TUI panel arrives as a `panel` chat item (the main process parsed
 * it out of a notice or a `ui.select`); this paints it in the transcript. One
 * view serves every shape:
 *
 *   form  a settings block → labelled fields, Reset/Save, write-back main-side
 *   list  a command's inventory (tasks, servers) → `label` + `detail` + state
 *         chip rows, with optional per-row and footer buttons
 *   list + selectable
 *         a `ui.select` picker → the same rows as radio choices; clicking one
 *         answers the waiting command (the card stays as the record of it)
 *
 * The card owns no state of its own: drafts live on the store item, so a
 * rebuild (every render pass) paints exactly what the user has typed or picked,
 * and every reply replaces the item with the card main rebuilt.
 */

import type {
	PanelActionDTO,
	PanelApplyRequestDTO,
	PanelCardDTO,
	PanelFieldDTO,
	PanelFormCardDTO,
	PanelListCardDTO,
	PanelRowDTO,
	PanelValues,
} from "../../shared/panels.ts";
import { enhanceCodeBlocks, renderMarkdownToHtml } from "./markdown.ts";
import { store } from "./store.ts";
import { t, tn } from "../../shared/i18n/index.ts";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text !== undefined) node.textContent = text;
	return node;
}

function button(cls: string, label: string): HTMLButtonElement {
	const node = el("button", cls, label);
	node.type = "button";
	return node;
}

function collect(panel: PanelFormCardDTO): PanelValues {
	const values: PanelValues = {};
	for (const field of panel.fields) values[field.key] = field.value;
	return values;
}

function isDirty(panel: PanelFormCardDTO, saved: PanelValues): boolean {
	for (const field of panel.fields) {
		if (field.locked) continue;
		if (saved[field.key] !== field.value) return true;
	}
	return false;
}

/** Fire one main-process call, painting the busy/done state on the card. */
async function send(tabId: string, panelId: string, request: Omit<PanelApplyRequestDTO, "panelId">): Promise<void> {
	store.setPanelBusy(tabId, panelId, true);
	try {
		const result = await window.pi.applyPanel(tabId, { ...request, panelId });
		store.applyPanelResult(tabId, panelId, result);
	} catch (err) {
		store.applyPanelResult(tabId, panelId, {
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

// ─── form ───────────────────────────────────────────────────────────────────

function renderField(tabId: string, panel: PanelFormCardDTO, field: PanelFieldDTO): HTMLElement {
	const row = el("label", "panel-field");
	if (field.locked) row.classList.add("panel-field-locked");

	const head = el("div", "panel-field-head");
	const label = el("span", "panel-field-label", field.label);
	head.append(label);
	if (field.locked) {
		const lock = el("span", "panel-lock", field.lockReason ? t("panel.lockedReason", { reason: field.lockReason }) : t("panel.locked"));
		head.append(lock);
	}
	row.append(head);

	if (field.kind === "toggle") {
		const wrap = el("span", "panel-switch");
		const input = el("input", "panel-toggle") as HTMLInputElement;
		input.type = "checkbox";
		input.checked = field.value === true;
		input.disabled = !!field.locked;
		input.addEventListener("change", () => {
			store.setPanelField(tabId, panel.panelId, field.key, input.checked);
		});
		wrap.append(input);
		wrap.append(el("span", "panel-switch-track"));
		row.append(wrap);
	} else if (field.kind === "select") {
		const select = el("select", "panel-select") as HTMLSelectElement;
		const options = field.options ?? [];
		for (const option of options) {
			const opt = el("option", undefined, option) as HTMLOptionElement;
			opt.value = option;
			opt.selected = option === String(field.value);
			select.append(opt);
		}
		select.disabled = !!field.locked || options.length === 0;
		select.addEventListener("change", () => {
			store.setPanelField(tabId, panel.panelId, field.key, select.value);
		});
		row.append(select);
	} else {
		const input = el("input", "panel-text") as HTMLInputElement;
		input.type = "text";
		input.value = String(field.value ?? "");
		input.disabled = !!field.locked;
		input.addEventListener("change", () => {
			store.setPanelField(tabId, panel.panelId, field.key, input.value.trim());
		});
		row.append(input);
	}

	if (field.hint) row.append(el("div", "panel-hint", field.hint));
	return row;
}

function renderForm(
	tabId: string,
	item: Extract<import("./store.ts").ChatItem, { kind: "panel" }>,
	panel: PanelFormCardDTO,
	card: HTMLElement,
): void {
	const grid = el("div", "panel-fields");
	for (const field of panel.fields) grid.append(renderField(tabId, panel, field));
	card.append(grid);

	const dirty = isDirty(panel, item.saved);
	const footer = el("div", "panel-footer");
	const path = button("panel-path", panel.targetPath);
	path.title = `Reveal ${panel.targetPath}`;
	path.addEventListener("click", () => {
		void window.pi.revealPath(panel.targetPath);
	});

	const actions = el("div", "panel-actions");
	const reset = button("panel-btn", "Reset");
	reset.disabled = !dirty || item.busy === true;
	reset.addEventListener("click", () => store.resetPanel(tabId, panel.panelId));

	const save = button("panel-btn panel-save", item.busy ? t("panel.saving") : t("panel.save"));
	save.disabled = !dirty || item.busy === true;
	save.addEventListener("click", () => void send(tabId, panel.panelId, { values: collect(panel) }));

	actions.append(reset, save);
	footer.append(path, actions);
	card.append(footer);
}

// ─── list ───────────────────────────────────────────────────────────────────

function renderRow(tabId: string, panel: PanelListCardDTO, row: PanelRowDTO, busy: boolean): HTMLElement {
	const answered = panel.picked !== undefined;
	const selectable = panel.selectable === true && !answered;
	const node = selectable ? (el("button", "panel-row panel-row-selectable") as HTMLElement) : el("div", "panel-row");
	if (selectable) (node as HTMLButtonElement).type = "button";
	if (row.id === panel.picked) node.classList.add("panel-row-picked");
	if (row.disabled) {
		node.classList.add("panel-row-disabled");
		if (selectable) (node as HTMLButtonElement).disabled = true;
	}

	const main = el("div", "panel-row-main");
	const title = el("div", "panel-row-label", row.label);
	main.append(title);
	if (row.detail) main.append(el("div", "panel-row-detail", row.detail));
	node.append(main);

	if (row.state) {
		const chip = el("span", "panel-row-state", row.state);
		chip.classList.add(`panel-state-${row.stateKind ?? "muted"}`);
		node.append(chip);
	}
	// A picked row shows a check where a per-row action would sit.
	if (panel.picked !== undefined && row.id === panel.picked) node.append(el("span", "panel-row-check", "✓"));
	else if (row.action) {
		const action = button("panel-row-action", "›");
		action.title = "Run";
		action.disabled = busy;
		action.addEventListener("click", (event) => {
			event.stopPropagation();
			void send(tabId, panel.panelId, { action: row.action, row: row.id });
		});
		node.append(action);
	}

	if (selectable && row.id !== panel.picked) {
		node.addEventListener("click", () => void send(tabId, panel.panelId, { choice: row.id }));
	}
	return node;
}

function renderFooterActions(
	tabId: string,
	panel: PanelListCardDTO,
	actions: readonly PanelActionDTO[],
	busy: boolean,
): HTMLElement {
	const row = el("div", "panel-actions");
	for (const action of actions) {
		const node = button(action.primary ? "panel-btn panel-save" : "panel-btn", action.label);
		if (action.hint) node.title = action.hint;
		node.disabled = busy;
		node.addEventListener("click", () => void send(tabId, panel.panelId, { action: action.id }));
		row.append(node);
	}
	return row;
}

function renderList(tabId: string, panel: PanelListCardDTO, item: { busy?: boolean; status?: string; error?: string }, card: HTMLElement): void {
	const busy = item.busy === true;
	const rows = el("div", "panel-rows");
	for (const row of panel.rows) rows.append(renderRow(tabId, panel, row, busy));
	// An empty inventory says so in place of the rows (`No tasks.`) — the command
	// still answers with a card, just with nothing to pick from. A card whose
	// content IS the body (a plan under review) has no rows section at all.
	if (!panel.rows.length && (!panel.body || panel.empty)) {
		rows.append(el("div", "panel-empty", panel.empty ?? t("panel.empty")));
	}
	if (rows.childElementCount) card.append(rows);

	const footer = el("div", "panel-footer");
	if (panel.rows.length) footer.append(el("span", "panel-count", tn("panel.itemCount", panel.rows.length)));
	// An answered picker is a record, not a control: its buttons go away.
	if (panel.picked === undefined && !panel.answered && panel.actions?.length) {
		footer.append(renderFooterActions(tabId, panel, panel.actions, busy));
	}
	if (footer.childElementCount) card.append(footer);
}

// ─── entry ──────────────────────────────────────────────────────────────────

/**
 * Render one panel item. `item.panel` is the freshest card (live draft values),
 * `saved` the file snapshot used for the dirty check.
 */
export function renderPanelCard(
	tabId: string,
	item: Extract<import("./store.ts").ChatItem, { kind: "panel" }>,
): HTMLElement {
	const panel = item.panel;
	const card = el("div", "msg msg-panel");
	card.dataset.panelId = panel.panelId;
	if (panel.kind === "list") card.classList.add("msg-panel-list");

	const header = el("div", "panel-header");
	header.append(el("span", "panel-icon", panel.kind === "form" ? "⚙" : panel.selectable ? "?" : "☰"));
	header.append(el("span", "panel-title", panel.title));
	card.append(header);
	if (panel.description) card.append(el("div", "panel-description", panel.description));

	// A markdown body (the plan under review) renders like any other sanitized
	// markdown container, code blocks and copy buttons included.
	if (panel.body) {
		const body = el("div", "panel-body md");
		body.innerHTML = renderMarkdownToHtml(panel.body);
		enhanceCodeBlocks(body);
		card.append(body);
	}

	if (panel.kind === "form") renderForm(tabId, item, panel, card);
	else renderList(tabId, panel, item, card);

	if (item.error) card.append(el("div", "panel-status panel-error", item.error));
	else if (item.status) card.append(el("div", "panel-status", item.status));

	for (const note of panel.notes) card.append(el("div", "panel-footnote", note));
	return card as HTMLElement;
}