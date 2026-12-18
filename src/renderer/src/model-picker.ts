/**
 * Model drop list for the profile editors (profile form + Settings profile
 * cards).
 *
 * The list is a suggestion, never a constraint: a profile may name a model that
 * no catalogue lists (a custom endpoint in models.json, or an id newer than the
 * SDK's snapshot), so every control here is a plain text input plus a popup that
 * is filtered by what has been typed. Options come from main's
 * `listProfileModels` (SDK listAvailableModels — the `roam --as <name>
 * --list-models` data), loaded lazily the first time the popup opens.
 *
 * Also hosts the right-click row menu ("Set as default") used by both editors,
 * reusing the `.profile-menu` popup styling.
 */

import { t } from "../../shared/i18n/index.ts";
import type { ProfileModelOptionDTO } from "../../shared/ipc-types.ts";
import { icon } from "./icons.ts";

type ModelOption = ProfileModelOptionDTO;

interface PickerState {
	input: HTMLInputElement;
	toggle: HTMLButtonElement;
	load: () => Promise<ModelOption[]>;
	/** Fires after a suggestion is applied (so callers can re-sync badges). */
	onPicked?: (id: string) => void;
}

let openPopup: HTMLElement | null = null;
let openMenu: HTMLElement | null = null;

/** Remove any open suggestion popup / row menu (settings re-renders). */
export function closeModelPickers(): void {
	openPopup?.remove();
	openPopup = null;
	openMenu?.remove();
	openMenu = null;
}

export interface PopupMenuItem {
	label?: string;
	checked?: boolean;
	disabled?: boolean;
	title?: string;
	/** Sprite symbol name (`"at"` → `#i-at`) drawn left of the label. */
	icon?: string;
	/** Right-aligned key hint, e.g. the `@` that also inserts a mention. */
	hint?: string;
	/** Draw a hairline separator instead of a row. */
	separator?: boolean;
	onSelect?: () => void;
}

/** Same look and dismiss rules as the composer's `.profile-menu` popups, but
 *  anchored at the pointer for a row's context menu. */
export function openPopupMenu(
	x: number,
	y: number,
	items: PopupMenuItem[],
	opts: { width?: number } = {},
): void {
	openMenu?.remove();
	const menu = document.createElement("div");
	menu.className = "profile-menu";
	menu.style.position = "fixed";
	if (opts.width) menu.style.width = `${opts.width}px`;
	for (const entry of items) {
		if (entry.separator) {
			const sep = document.createElement("div");
			sep.className = "profile-menu-sep";
			menu.append(sep);
			continue;
		}
		const row = document.createElement("div");
		row.className = "profile-menu-item";
		if (entry.icon) row.classList.add("profile-menu-with-icon");
		if (entry.checked) row.classList.add("profile-menu-checked");
		if (entry.disabled) row.classList.add("profile-menu-disabled");
		if (entry.icon) row.append(icon(entry.icon, "menu-ic"));
		const label = document.createElement("span");
		label.className = "profile-menu-label";
		label.textContent = entry.label ?? "";
		row.append(label);
		if (entry.hint) {
			const hint = document.createElement("span");
			hint.className = "profile-menu-hint";
			hint.textContent = entry.hint;
			row.append(hint);
		}
		if (entry.title) row.title = entry.title;
		if (!entry.disabled) {
			row.addEventListener("click", () => {
				menu.remove();
				if (openMenu === menu) openMenu = null;
				entry.onSelect?.();
			});
		}
		menu.append(row);
	}
	menu.style.left = "0px";
	menu.style.top = "0px";
	document.body.append(menu);
	// Clamp into the window after layout (menu size is content-dependent).
	const rect = menu.getBoundingClientRect();
	menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
	menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
	openMenu = menu;
	const dismiss = (e: MouseEvent) => {
		if (!menu.contains(e.target as Node)) {
			menu.remove();
			if (openMenu === menu) openMenu = null;
			document.removeEventListener("mousedown", dismiss);
			document.removeEventListener("keydown", onKey, true);
		}
	};
	const onKey = (e: KeyboardEvent) => {
		if (e.key === "Escape") dismiss(new MouseEvent("mousedown"));
	};
	document.addEventListener("mousedown", dismiss);
	document.addEventListener("keydown", onKey, true);
}

function optionLabel(option: ModelOption): string {
	const name = option.name ?? option.label;
	return name && name !== option.id ? `${option.id} — ${name}` : option.id;
}

function matches(option: ModelOption, query: string): boolean {
	if (!query) return true;
	const haystack = `${option.provider} ${option.id} ${option.name ?? ""} ${option.label ?? ""}`.toLowerCase();
	// Space-separated terms all have to match, like the CLI's fuzzy filter at
	// its simplest: users type "kimi k2" and expect both words to count.
	return query
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.every((term) => haystack.includes(term));
}

/**
 * Wire a text input + toggle button to a suggestion popup. The input stays
 * free-form: picking an option writes its id and nothing validates the text.
 */
export function attachModelPicker(state: PickerState): { refresh: () => void } {
	let options: ModelOption[] | null = null;
	let loading = false;
	let popup: HTMLElement | null = null;
	/** Filter text of the open list. Not simply the field's value: opening the
	 *  drop on a filled field must list the whole catalogue (the point there is
	 *  switching away from the current id), while typing narrows it down. */
	let query = "";
	/** Programmatic value writes must not reopen the popup. */
	let settingValue = false;

	const close = (): void => {
		popup?.remove();
		if (popup && openPopup === popup) openPopup = null;
		popup = null;
		document.removeEventListener("mousedown", onOutside, true);
		document.removeEventListener("keydown", onKey, true);
	};

	const onOutside = (e: MouseEvent): void => {
		const target = e.target as Node;
		if (popup?.contains(target) || state.toggle.contains(target) || state.input.contains(target)) return;
		close();
	};
	const onKey = (e: KeyboardEvent): void => {
		if (e.key === "Escape") {
			close();
			return;
		}
		if (!popup) return;
		const rows = [...popup.querySelectorAll<HTMLElement>(".model-picker-item")];
		const active = rows.findIndex((row) => row.classList.contains("model-picker-active"));
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (rows.length === 0) return;
			const next = e.key === "ArrowDown" ? Math.min(rows.length - 1, active + 1) : Math.max(0, active <= 0 ? 0 : active - 1);
			rows.forEach((row, index) => row.classList.toggle("model-picker-active", index === next));
			rows[next]?.scrollIntoView({ block: "nearest" });
			return;
		}
		if (e.key === "Enter" && active >= 0) {
			e.preventDefault();
			rows[active]?.click();
		}
	};

	const render = (): void => {
		if (!popup) return;
		const list = popup.querySelector<HTMLElement>(".model-picker-list");
		if (!list) return;
		list.replaceChildren();
		const available = options ?? [];
		const shown = available.filter((option) => matches(option, query)).slice(0, 60);
		if (shown.length === 0) {
			const empty = document.createElement("div");
			empty.className = "model-picker-empty";
			empty.textContent =
				available.length === 0
					? t("model.noModels")
					: t("model.noMatch", { query });
			list.append(empty);
			return;
		}
		for (const option of shown) {
			const row = document.createElement("div");
			row.className = "model-picker-item";
			if (option.id === state.input.value.trim()) row.classList.add("model-picker-current");
			const name = document.createElement("span");
			name.className = "model-picker-name";
			name.textContent = optionLabel(option);
			const meta = document.createElement("span");
			meta.className = "model-picker-meta";
			meta.textContent = t("model.ctx", { provider: option.provider, tokens: formatTokens(option.contextWindow) });
			row.title = `${option.provider}/${option.id}`;
			row.append(name, meta);
			row.addEventListener("mousedown", (e) => {
				// mousedown (not click): the outside-dismiss handler runs on
				// mousedown too, and the row is inside the popup, but selecting
				// before the input blurs keeps the caret in place.
				e.preventDefault();
			});
			row.addEventListener("click", () => {
				settingValue = true;
				state.input.value = option.id;
				state.input.dispatchEvent(new Event("input", { bubbles: true }));
				settingValue = false;
				close();
				state.onPicked?.(option.id);
				state.input.focus();
			});
			list.append(row);
		}
	};

	const open = async (seed = ""): Promise<void> => {
		if (popup) return;
		query = seed;
		closeModelPickers();
		popup = document.createElement("div");
		popup.className = "model-picker-popup";
		const head = document.createElement("div");
		head.className = "model-picker-head";
		head.textContent = t("model.available");
		const list = document.createElement("div");
		list.className = "model-picker-list";
		popup.append(head, list);
		document.body.append(popup);
		openPopup = popup;
		const rect = state.input.getBoundingClientRect();
		popup.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - 340))}px`;
		popup.style.top = `${rect.bottom + 4}px`;
		// Flip above when the popup would run off the bottom.
		const popupRect = popup.getBoundingClientRect();
		if (rect.bottom + 4 + popupRect.height > window.innerHeight && rect.top - popupRect.height - 4 > 0) {
			popup.style.top = `${rect.top - popupRect.height - 4}px`;
		}
		document.addEventListener("mousedown", onOutside, true);
		document.addEventListener("keydown", onKey, true);
		render();
		if (options === null && !loading) {
			loading = true;
			const empty = list.querySelector(".model-picker-empty");
			if (empty) empty.textContent = t("model.loading");
			try {
				options = await state.load();
			} catch {
				options = [];
			} finally {
				loading = false;
			}
			if (popup === null) return;
			render();
		}
	};

	// A programmatic write (setting a default row, applying an option) fires
	// `input` too — only user edits open the list.
	state.input.addEventListener("input", () => {
		if (settingValue) return;
		query = state.input.value;
		if (popup) {
			render();
			return;
		}
		void open(state.input.value);
	});
	state.input.addEventListener("keydown", (e) => {
		if (e.key === "ArrowDown" && !popup) {
			e.preventDefault();
			void open();
		}
	});
	state.toggle.addEventListener("click", (e) => {
		e.preventDefault();
		if (popup) close();
		else void open();
	});
	state.toggle.tabIndex = -1;

	return {
		refresh: () => {
			options = null;
			if (popup) render();
		},
	};
}

/** A model input with its drop-list toggle, as one flex row. */
export function createModelField(placeholder: string, value = ""): {
	wrap: HTMLElement;
	input: HTMLInputElement;
	toggle: HTMLButtonElement;
} {
	const wrap = document.createElement("div");
	wrap.className = "model-field";
	const input = document.createElement("input");
	input.className = "form-input model-field-input";
	input.type = "text";
	input.placeholder = placeholder;
	input.value = value;
	input.spellcheck = false;
	input.autocomplete = "off";
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = "model-field-toggle";
	toggle.title = t("model.showAvailable");
	toggle.textContent = "▾";
	wrap.append(input, toggle);
	return { wrap, input, toggle };
}

/** Row context menu shared by the form and the Settings cards: "Set as
 *  default" (right-click, the requested gesture) plus removal when given. */
export function openModelRowMenu(
	event: MouseEvent,
	opts: { isDefault: boolean; canRemove?: boolean; onDefault?: () => void; onRemove?: () => void },
): void {
	event.preventDefault();
	event.stopPropagation();
	openPopupMenu(event.clientX, event.clientY, [
		{
			label: t("model.setDefault"),
			checked: opts.isDefault,
			disabled: opts.isDefault || !opts.onDefault,
			title: opts.isDefault ? t("model.alreadyDefault") : t("model.makeDefault"),
			onSelect: opts.onDefault,
		},
		...(opts.onRemove
			? [{ label: t("model.remove"), disabled: opts.canRemove === false, onSelect: opts.onRemove }]
			: []),
	]);
}

function formatTokens(count: number): string {
	if (count >= 1_000_000) {
		const millions = count / 1_000_000;
		return `${millions % 1 === 0 ? millions : millions.toFixed(1)}M`;
	}
	if (count >= 1_000) {
		const thousands = count / 1_000;
		return `${thousands % 1 === 0 ? thousands : thousands.toFixed(1)}K`;
	}
	return String(count);
}