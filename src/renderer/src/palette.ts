/**
 * Command palette (⌘K) — the prototype's `.palette` overlay: a centred sheet
 * over a dim scrim, one search field, grouped rows, ↑/↓ to walk, ↵ to run.
 *
 * Rows are built fresh on every open, because half of them describe live state
 * (open tabs, the active session's capabilities) and the other half are plain
 * commands. The palette never owns an action: it is handed `run` closures by
 * main.ts, so every command here is exactly the one the menu or a button fires.
 */

import { t } from "../../shared/i18n/index.ts";

export interface PaletteRow {
	group: string;
	/** Sprite id without the `i-` prefix. */
	icon: string;
	label: string;
	/** Right-hand chord hint, e.g. "⌘N". */
	kbd?: string;
	/** Optional dim second line. */
	sub?: string;
	run: () => void;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svg(glyph: string): SVGSVGElement {
	const node = document.createElementNS(SVG_NS, "svg");
	node.setAttribute("class", "ic ic-sm");
	node.setAttribute("aria-hidden", "true");
	const use = document.createElementNS(SVG_NS, "use");
	use.setAttribute("href", `#i-${glyph}`);
	node.append(use);
	return node;
}

export class Palette {
	private readonly root: HTMLElement;
	private readonly getRows: () => PaletteRow[];
	private overlay: HTMLElement | null = null;
	private input: HTMLInputElement | null = null;
	private list: HTMLElement | null = null;
	private rows: PaletteRow[] = [];
	private visible: PaletteRow[] = [];
	private index = 0;
	private readonly isMac = navigator.platform.toLowerCase().includes("mac");

	constructor(root: HTMLElement, getRows: () => PaletteRow[]) {
		this.root = root;
		this.getRows = getRows;
	}

	open(): void {
		if (this.overlay) return;
		const overlay = document.createElement("div");
		overlay.className = "palette-overlay";
		overlay.addEventListener("mousedown", (event) => {
			if (event.target === overlay) this.close();
		});

		const sheet = document.createElement("div");
		sheet.className = "palette";
		sheet.setAttribute("role", "dialog");
		sheet.setAttribute("aria-label", t("palette.aria"));

		const head = document.createElement("div");
		head.className = "palette-head";
		const input = document.createElement("input");
		input.className = "palette-input";
		input.type = "text";
		input.placeholder = t("palette.placeholder");
		input.setAttribute("aria-label", t("palette.searchAria"));
		input.addEventListener("input", () => this.filter(input.value));
		input.addEventListener("keydown", (event) => this.onKey(event));
		head.append(svg("search"), input);
		const esc = document.createElement("span");
		esc.className = "palette-esc";
		esc.textContent = "esc";
		head.append(esc);

		const list = document.createElement("div");
		list.className = "palette-list";
		sheet.append(head, list);
		overlay.append(sheet);
		this.root.append(overlay);
		this.overlay = overlay;
		this.input = input;
		this.list = list;

		// The pill and ⌘K both mean "run something"; show everything first, with
		// the session list below the commands.
		this.rows = this.getRows();
		this.filter("");
		input.focus();
	}

	close(): void {
		this.overlay?.remove();
		this.overlay = null;
		this.input = null;
		this.list = null;
	}

	get isOpen(): boolean {
		return this.overlay !== null;
	}

	toggle(): void {
		if (this.isOpen) this.close();
		else this.open();
	}

	// -- internals -----------------------------------------------------------

	private filter(query: string): void {
		const needle = query.trim().toLowerCase();
		this.visible = needle
			? this.rows.filter((row) =>
					`${row.label} ${row.group} ${row.sub ?? ""}`.toLowerCase().includes(needle)
				)
			: this.rows;
		this.index = 0;
		this.paint();
	}

	private paint(): void {
		const list = this.list;
		if (!list) return;
		list.replaceChildren();
		if (this.visible.length === 0) {
			const empty = document.createElement("div");
			empty.className = "palette-empty";
			empty.textContent = t("palette.empty");
			list.append(empty);
			return;
		}
		let group = "";
		this.visible.forEach((row, i) => {
			if (row.group !== group) {
				group = row.group;
				const head = document.createElement("div");
				head.className = "palette-group";
				head.textContent = group;
				list.append(head);
			}
			const item = document.createElement("button");
			item.className = i === this.index ? "palette-item palette-item-active" : "palette-item";
			item.type = "button";
			item.append(svg(row.icon));
			const main = document.createElement("span");
			main.className = "palette-main";
			main.append(document.createTextNode(row.label));
			if (row.sub) {
				const sub = document.createElement("span");
				sub.className = "palette-sub";
				sub.textContent = row.sub;
				main.append(sub);
			}
			item.append(main);
			if (row.kbd) {
				const kbd = document.createElement("span");
				kbd.className = "palette-kbd";
				kbd.textContent = row.kbd;
				item.append(kbd);
			}
			item.addEventListener("mousemove", () => {
				if (this.index === i) return;
				this.index = i;
				this.paint();
			});
			item.addEventListener("click", () => this.run(i));
			list.append(item);
		});
		// Keep the highlighted row inside the scroll viewport.
		const active = list.querySelector(".palette-item-active");
		active?.scrollIntoView({ block: "nearest" });
	}

	private onKey(event: KeyboardEvent): void {
		if (event.key === "Escape") {
			event.preventDefault();
			this.close();
			return;
		}
		if (event.key === "ArrowDown" || (event.key === "n" && event.ctrlKey)) {
			event.preventDefault();
			this.index = (this.index + 1) % Math.max(this.visible.length, 1);
			this.paint();
			return;
		}
		if (event.key === "ArrowUp" || (event.key === "p" && event.ctrlKey)) {
			event.preventDefault();
			this.index = (this.index - 1 + this.visible.length) % Math.max(this.visible.length, 1);
			this.paint();
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			this.run(this.index);
		}
	}

	private run(index: number): void {
		const row = this.visible[index];
		if (!row) return;
		this.close();
		row.run();
	}

	get mac(): boolean {
		return this.isMac;
	}
}