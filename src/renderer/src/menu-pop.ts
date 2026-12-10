/**
 * Floating menu popover — the prototype's HTML menu: a head caption, icon rows
 * with an optional hint and a ✓ on the current row, separators, and a danger row
 * for destructive verbs.
 *
 * It reuses the composer chip-menu classes (`.chip-pop` / `.cp-*`) so a menu
 * looks the same wherever it is opened, and keeps exactly one instance alive:
 * opening a second menu closes the first, and an outside mousedown or Escape
 * dismisses it.
 *
 * Callers append their own rows with `popRow`, then the menu is what the anchor
 * opened — position is `up` (above the anchor, the composer strip) or `down`
 * (below it, list rows).
 */
import { icon } from "./icons.ts";

export interface PopRowOptions {
	iconName?: string;
	label: string;
	/** Right-hand mono note — a shortcut, a count, a caveat. */
	hint?: string;
	checked?: boolean;
	/** Red label + red glyph: deletes or discards something. */
	danger?: boolean;
	disabled?: boolean;
	title?: string;
	run?: () => void;
}

let current: HTMLElement | null = null;
let teardown: (() => void) | null = null;

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

export function closePopover(): void {
	teardown?.();
	teardown = null;
	current?.remove();
	current = null;
}

/** Opens an empty menu anchored to `anchor`; fill it with popRow/popSep. */
export function openPopover(opts: {
	anchor: HTMLElement;
	side?: "up" | "down";
	width?: number;
	/** Line the menu's right edge up with the anchor's (list rows near an edge). */
	align?: "left" | "right";
}): HTMLElement {
	closePopover();
	const menu = el("div", "chip-pop");
	menu.setAttribute("role", "menu");
	if (opts.width) menu.style.width = `${opts.width}px`;
	document.body.append(menu);

	const place = (): void => {
		const rect = opts.anchor.getBoundingClientRect();
		const width = menu.offsetWidth || opts.width || 220;
		const wanted = opts.align === "right" ? rect.right - width : rect.left;
		const left = Math.max(8, Math.min(wanted, window.innerWidth - width - 8));
		menu.style.left = `${left}px`;
		if (opts.side === "down") {
			menu.style.top = `${rect.bottom + 6}px`;
			menu.style.bottom = "auto";
		} else {
			menu.style.top = "auto";
			menu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
		}
	};
	place();

	const onDown = (event: MouseEvent): void => {
		if (!menu.contains(event.target as Node) && !opts.anchor.contains(event.target as Node)) closePopover();
	};
	const onKey = (event: KeyboardEvent): void => {
		if (event.key === "Escape") {
			event.stopPropagation();
			closePopover();
		}
	};
	document.addEventListener("mousedown", onDown, true);
	document.addEventListener("keydown", onKey, true);
	teardown = () => {
		document.removeEventListener("mousedown", onDown, true);
		document.removeEventListener("keydown", onKey, true);
	};
	current = menu;
	return menu;
}

export function popHead(text: string): HTMLElement {
	return el("div", "cp-head", text);
}

export function popLabel(text: string): HTMLElement {
	return el("div", "cp-label", text);
}

export function popSep(): HTMLElement {
	return el("div", "cp-sep");
}

export function popRow(opts: PopRowOptions): HTMLElement {
	const row = el("button", "cp-row") as HTMLButtonElement;
	row.type = "button";
	row.setAttribute("role", "menuitem");
	if (opts.checked) {
		row.classList.add("cp-row-on");
		row.setAttribute("aria-checked", "true");
	}
	if (opts.danger) row.classList.add("cp-row-danger");
	if (opts.disabled) row.disabled = true;
	if (opts.title) row.title = opts.title;
	if (opts.iconName) row.append(icon(opts.iconName, "sm"));
	const name = el("span", "cp-name", opts.label);
	row.append(name);
	if (opts.hint) row.append(el("span", "cp-hint", opts.hint));
	if (opts.checked) row.append(icon("check", "sm", "cp-check"));
	row.addEventListener("click", () => {
		if (row.disabled) return;
		closePopover();
		opts.run?.();
	});
	return row;
}