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

import type { ThemeMode } from "../../shared/ipc-types.ts";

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
const FILES_TIP = "Toggle context panel  ⌘⌥B";
/** Shown while a cowork tab is in front (see `setFilesEnabled`). */
const FILES_OFF_TIP = "Files — project tabs only";

const TOP_ITEMS: RailItem[] = [
	{ kind: "files", icon: "i-folder", tip: FILES_TIP },
	{ kind: "packages", icon: "i-cube", tip: "Packages" },
];

/**
 * The theme button shows the mode you are IN, not what a click gives you: a
 * pinned override is otherwise invisible (the app used to look like it followed
 * macOS while `desktopTheme` held an explicit light/dark). Monitor = System.
 */
const THEME_ICONS: Record<ThemeMode, string> = { system: "i-monitor", light: "i-sun", dark: "i-moon" };
const THEME_TIPS: Record<ThemeMode, string> = {
	system: "Theme: System (follows macOS)  ⌘⇧L",
	light: "Theme: Daylight  ⌘⇧L",
	dark: "Theme: Midnight  ⌘⇧L",
};

/** Below the spacer, top to bottom. */
const BOTTOM_ITEMS: RailItem[] = [
	{ kind: "theme", icon: THEME_ICONS.system, tip: THEME_TIPS.system },
	{ kind: "settings", icon: "i-gear", tip: "Settings  ⌘," },
	{ kind: "about", icon: "i-info", tip: "About Roam" },
];

export class Rail {
	private readonly buttons = new Map<RailKind, HTMLButtonElement>();
	private themeUse: SVGUseElement | null = null;
	private themeBtn: HTMLButtonElement | null = null;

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

	/**
	 * The context panel browses the tab's folder, and a cowork tab has none to
	 * browse (its workspace is a scratch dir the app minted), so the button goes
	 * flat there instead of opening a tree over a directory nobody chose. The
	 * hint changes too: a dimmed button still carrying "⌘⌥B" reads as a broken
	 * shortcut, while naming the tabs that do have files explains the state.
	 */
	setFilesEnabled(enabled: boolean): void {
		const btn = this.buttons.get("files");
		if (!btn) return;
		btn.disabled = !enabled;
		btn.classList.toggle("rail-btn-off", !enabled);
		this.label(btn, enabled ? FILES_TIP : FILES_OFF_TIP);
	}

	/** The rail is icon-only: `title` feeds the hover bubble, `aria-label` the
	 *  accessible name (a changed `title` alone stays stale in the AX tree). */
	private label(btn: HTMLButtonElement, tip: string): void {
		btn.title = tip;
		btn.setAttribute("aria-label", tip);
	}

	/** Glyph + hint for the persisted mode (System / Daylight / Midnight). */
	setThemeMode(mode: ThemeMode): void {
		this.themeUse?.setAttribute("href", `#${THEME_ICONS[mode]}`);
		if (this.themeBtn) this.label(this.themeBtn, THEME_TIPS[mode]);
	}

	private button(item: RailItem, run: () => void): HTMLButtonElement {
		const btn = document.createElement("button");
		btn.className = "rail-btn";
		btn.type = "button";
		// `title` (not data-tip): tooltip.ts owns the hover bubble and rewrites
		// the chord glyphs per platform, so the rail gets the same hint notation
		// as every other control. `aria-label` mirrors it because Chromium does not
		// re-read a changed `title` for the accessibility name.
		this.label(btn, item.tip);
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("class", "ic ic-lg");
		const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
		use.setAttribute("href", `#${item.icon}`);
		svg.append(use);
		if (item.kind === "theme") {
			this.themeUse = use;
			this.themeBtn = btn;
		}
		btn.append(svg);
		btn.addEventListener("click", run);
		this.buttons.set(item.kind, btn);
		return btn;
	}
}