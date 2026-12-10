/**
 * The icon rail down the far left: brand, files, packages, then the app-chrome
 * cluster (theme, settings, about) pinned to the bottom.
 *
 * It carries ONLY the surfaces that are app-wide. Everything session-scoped
 * lives in the sidebar and the tab strip, so the rail never grows: adding a
 * session action here would make the left edge compete with the tab strip for
 * the same job. Each button dispatches into the main process (sub windows) or
 * toggles an existing renderer surface (files), never duplicating state.
 *
 * The glyphs are line icons out of the document's `#i-*` sprite (stroke =
 * currentColor), not font characters: the rail is the one place where the
 * icons sit at 19px over a gradient brand, and text glyphs drift per platform.
 */

export type RailKind = "files" | "packages" | "theme" | "settings" | "about";

export interface RailHandlers {
	files: () => void;
	packages: () => void;
	theme: () => void;
	settings: () => void;
	about: () => void;
}

interface RailItem {
	kind: RailKind;
	/** Sprite symbol id, without the leading `#`. */
	icon: string;
	tip: string;
}

/** Above the spacer, top to bottom. */
const TOP_ITEMS: RailItem[] = [
	{ kind: "files", icon: "i-folder", tip: "Toggle context panel  ⌘⌥B" },
	{ kind: "packages", icon: "i-cube", tip: "Packages" },
];

/** Below the spacer, top to bottom. */
const BOTTOM_ITEMS: RailItem[] = [
	{ kind: "theme", icon: "i-sun", tip: "Theme  ⌘⇧L" },
	{ kind: "settings", icon: "i-gear", tip: "Settings  ⌘," },
	{ kind: "about", icon: "i-info", tip: "About Roam" },
];

export class Rail {
	private readonly buttons = new Map<RailKind, HTMLButtonElement>();
	private themeUse: SVGUseElement | null = null;

	constructor(
		private readonly root: HTMLElement,
		handlers: RailHandlers,
	) {
		const brand = document.createElement("div");
		brand.className = "brand";
		brand.textContent = "R";
		brand.title = "Roam workspace";
		this.root.append(brand);

		for (const item of TOP_ITEMS) this.root.append(this.button(item, handlers[item.kind]));

		const spacer = document.createElement("div");
		spacer.className = "rail-spacer";
		this.root.append(spacer);

		for (const item of BOTTOM_ITEMS) this.root.append(this.button(item, handlers[item.kind]));
	}

	/** Files reads as active while the context panel (file tree) is open. */
	setFilesActive(active: boolean): void {
		this.buttons.get("files")?.classList.toggle("active", active);
	}

	/** Light theme shows the moon (click to go dark); dark shows the sun — the
	 *  button shows what a click will give you, not what you are in. */
	setLightTheme(light: boolean): void {
		if (this.themeUse) this.themeUse.setAttribute("href", light ? "#i-moon" : "#i-sun");
	}

	private button(item: RailItem, run: () => void): HTMLButtonElement {
		const btn = document.createElement("button");
		btn.className = "rail-btn";
		btn.type = "button";
		// `title` (not data-tip): tooltip.ts owns the hover bubble and rewrites
		// the chord glyphs per platform, so the rail gets the same hint notation
		// as every other control.
		btn.title = item.tip;
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("class", "ic ic-lg");
		const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
		use.setAttribute("href", `#${item.icon}`);
		svg.append(use);
		if (item.kind === "theme") this.themeUse = use;
		btn.append(svg);
		btn.addEventListener("click", run);
		this.buttons.set(item.kind, btn);
		return btn;
	}
}