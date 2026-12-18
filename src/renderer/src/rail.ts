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

import { onLocaleChange, t } from "../../shared/i18n/index.ts";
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
}

/**
 * The hint a button carries right now. A *function*, never a table: the label is
 * read at the moment it is painted, so a locale switch reaches the rail through
 * the same rebuild as every other control instead of needing its own patch.
 */
function tipFor(kind: RailKind): string {
	switch (kind) {
		case "files":
			return t("rail.files");
		case "packages":
			return t("rail.packages");
		case "settings":
			return t("rail.settings");
		case "about":
			return t("rail.about");
		case "theme":
			return themeTip("system");
	}
}

/** Above the spacer, top to bottom. */
const TOP_ITEMS: RailItem[] = [
	{ kind: "files", icon: "i-folder" },
	{ kind: "packages", icon: "i-cube" },
];

/**
 * The theme button shows the mode you are IN, not what a click gives you: a
 * pinned override is otherwise invisible (the app used to look like it followed
 * macOS while `desktopTheme` held an explicit light/dark). Monitor = System.
 */
const THEME_ICONS: Record<ThemeMode, string> = { system: "i-monitor", light: "i-sun", dark: "i-moon" };
function themeTip(mode: ThemeMode): string {
	if (mode === "light") return t("rail.themeLight");
	if (mode === "dark") return t("rail.themeDark");
	return t("rail.themeSystem");
}

/** Below the spacer, top to bottom. */
const BOTTOM_ITEMS: RailItem[] = [
	{ kind: "theme", icon: THEME_ICONS.system },
	{ kind: "settings", icon: "i-gear" },
	{ kind: "about", icon: "i-info" },
];

export class Rail {
	private readonly buttons = new Map<RailKind, HTMLButtonElement>();
	private themeUse: SVGUseElement | null = null;
	private themeBtn: HTMLButtonElement | null = null;
	private mode: ThemeMode = "system";
	private filesEnabled = true;
	private filesActive = false;

	constructor(
		private readonly root: HTMLElement,
		handlers: RailHandlers,
	) {
		const brand = document.createElement("div");
		brand.className = "brand";
		brand.textContent = "R";
		brand.title = t("rail.brand");
		this.root.append(brand);

		for (const item of TOP_ITEMS) this.root.append(this.button(item, handlers[item.kind]));

		const spacer = document.createElement("div");
		spacer.className = "rail-spacer";
		this.root.append(spacer);

		for (const item of BOTTOM_ITEMS) this.root.append(this.button(item, handlers[item.kind]));

		// The rail is pure chrome with no state of its own beyond what it is told,
		// so a language switch is: recompute every hint from the state we hold.
		onLocaleChange(() => {
			brand.title = t("rail.brand");
			for (const item of TOP_ITEMS.concat(BOTTOM_ITEMS)) this.hint(item.kind);
			this.setFilesEnabled(this.filesEnabled);
			this.setFilesActive(this.filesActive);
			this.setThemeMode(this.mode);
		});
	}

	/** Re-apply one button's hint from its kind and the current state. */
	private hint(kind: RailKind): void {
		const btn = this.buttons.get(kind);
		if (!btn || kind === "files" || kind === "theme") return;
		this.label(btn, tipFor(kind));
	}

	/** Files reads as active while the context panel (file tree) is open. */
	setFilesActive(active: boolean): void {
		this.filesActive = active;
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
		this.filesEnabled = enabled;
		const btn = this.buttons.get("files");
		if (!btn) return;
		btn.disabled = !enabled;
		btn.classList.toggle("rail-btn-off", !enabled);
		this.label(btn, enabled ? t("rail.files") : t("rail.filesOff"));
	}

	/** The rail is icon-only: `title` feeds the hover bubble, `aria-label` the
	 *  accessible name (a changed `title` alone stays stale in the AX tree). */
	private label(btn: HTMLButtonElement, tip: string): void {
		btn.title = tip;
		btn.setAttribute("aria-label", tip);
	}

	/** Glyph + hint for the persisted mode (System / Daylight / Midnight). */
	setThemeMode(mode: ThemeMode): void {
		this.mode = mode;
		this.themeUse?.setAttribute("href", `#${THEME_ICONS[mode]}`);
		if (this.themeBtn) this.label(this.themeBtn, themeTip(mode));
	}

	private button(item: RailItem, run: () => void): HTMLButtonElement {
		const btn = document.createElement("button");
		btn.className = "rail-btn";
		btn.type = "button";
		// `title` (not data-tip): tooltip.ts owns the hover bubble and rewrites
		// the chord glyphs per platform, so the rail gets the same hint notation
		// as every other control. `aria-label` mirrors it because Chromium does not
		// re-read a changed `title` for the accessibility name.
		this.label(btn, item.kind === "theme" ? themeTip("system") : tipFor(item.kind));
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