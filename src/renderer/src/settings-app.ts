/**
 * Settings window (prototype `settings.html`): a grouped left nav and one
 * scrolling content column built from cards → rows.
 *
 * Everything here is presentation over the main-process settings API; the
 * panes render the same values the composer menus write, so a change made in
 * either place shows up in the other on the next refresh.
 */

import "../styles.css";
import { icon } from "./icons.ts";
import { bootLocale } from "./i18n-boot.ts";
import { getLocale, onLocaleChange, t } from "../../shared/i18n/index.ts";
import type { MessageKey } from "../../shared/i18n/en.ts";
import { LOCALE_INFO, LOCALES, isLocale, type AppLanguage } from "../../shared/i18n/locales.ts";
import { attachModelPicker, createModelField, openModelRowMenu } from "./model-picker.ts";
import { buildMcpPane } from "./mcp-pane.ts";
import { buildRemotePane } from "./remote-pane.ts";
import { buildPackagesPane } from "./packages-pane.ts";
import { ProfileForm } from "./profile-form.ts";
import { ensureSprite } from "./sprite.ts";
import { formatKeyHints } from "./keyhints.ts";
import type {
	AppSettingsDTO,
	CompactionSettingsDTO,
	EditorOptionDTO,
	PermissionMode,
	ProfileDTO,
	ProfilesDataDTO,
	ThemeMode,
} from "../../shared/ipc-types.ts";

function $(selector: string): HTMLElement {
	const node = document.querySelector<HTMLElement>(selector);
	if (!node) throw new Error(`missing ${selector}`);
	return node;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text !== undefined) node.textContent = text;
	return node;
}

function button(cls: string, text?: string): HTMLButtonElement {
	const node = el("button", cls, text);
	node.type = "button";
	return node;
}

interface Pane {
	/** Stable identity — never a translated string, since `dataset.pane`, the
	 * `#hash` anchor main opens the window on and the menu's "Packages" request
	 * all have to name the same pane in every language. */
	id: string;
	titleKey: MessageKey;
	subKey: MessageKey;
	groupKey: MessageKey;
	el: HTMLElement;
	badge?: string;
	/** Page-level actions drawn at the head's right (the Packages pane's Add/Update). */
	actions?: HTMLElement;
}

// Language/direction and the `data-i18n` labels of the static shell, first.
bootLocale();

// Keys, not strings: a module-level label table would freeze the language this
// module was first evaluated in.
const THEME_MODES: { mode: ThemeMode; labelKey: MessageKey; glyph: string }[] = [
	{ mode: "dark", labelKey: "set.theme.dark", glyph: "moon" },
	{ mode: "light", labelKey: "set.theme.light", glyph: "sun" },
	{ mode: "system", labelKey: "set.theme.system", glyph: "monitor" },
];

const PERMISSION_MODES: {
	mode: PermissionMode;
	labelKey: MessageKey;
	subKey: MessageKey;
	glyph: string;
	rec?: boolean;
}[] = [
	{
		mode: "plan",
		labelKey: "set.perm.plan",
		subKey: "set.perm.planSub",
		glyph: "shield",
	},
	{
		mode: "auto",
		labelKey: "set.perm.auto",
		subKey: "set.perm.autoSub",
		glyph: "lock",
		rec: true,
	},
	{
		mode: "acceptEdits",
		labelKey: "set.perm.acceptEdits",
		subKey: "set.perm.acceptEditsSub",
		glyph: "pencil",
	},
	{
		mode: "bypass",
		labelKey: "set.perm.bypass",
		subKey: "set.perm.bypassSub",
		glyph: "bolt",
	},
];

const FLOORS = [13000, 16384, 24576, 32768, 65536];
const CAPS: (number | null)[] = [null, 131072, 262144, 524288, 1048576];

function kb(n: number): string {
	if (n >= 1024 * 1024) return `${Math.round(n / (1024 * 1024))}M`;
	if (n >= 1024) return `${Math.round(n / 1024)}k`;
	return String(n);
}

/** `12500` → `12.5k`: the token counts share one compact notation. */
function toks(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k` : String(n);
}

/**
 * State that outlives one build, so a language switch lands in the same place.
 *
 * The window is one synchronous build over async-loaded state, and a switch
 * changes nearly every string in it (nav, heads, card titles, row labels, hints,
 * option lists), so re-running that build is both simpler and more complete than
 * a per-node relabel table. What must **not** be re-registered are the
 * main-process subscriptions: `handlers` is installed once at boot and every
 * rebuild re-points it at the nodes it just made.
 */
let currentPane = "";
let searchText = "";
const handlers = {
	theme: (_mode: ThemeMode) => {},
	pane: (_title: string) => {},
	profiles: () => {},
};

function init(): void {
	ensureSprite();

	const root = $("#settings-root");
	root.replaceChildren();

	const profileForm = new ProfileForm($("#modal-root"));

	// ------------------------------------------------------------------
	// shell: nav · content
	// ------------------------------------------------------------------

	const layout = el("div", "settings-layout");
	const sidebar = el("aside", "settings-nav");
	const content = el("main", "settings-content");
	layout.append(sidebar, content);
	root.append(layout);

	const searchWrap = el("div", "sx-search-wrap");
	const search = el("input", "sx-search") as HTMLInputElement;
	search.type = "search";
	search.placeholder = t("set.search");
	search.value = searchText;
	searchWrap.append(icon("search", "sm"), search);
	sidebar.append(searchWrap);

	const nav = el("nav", "sx-nav");
	sidebar.append(nav);

	const foot = el("div", "sx-foot");
	const footText = el("div", "sx-foot-text");
	footText.append(
		el("span", undefined, t("set.settingsLiveIn")),
		el("span", "sx-foot-path", "~/.pi/agent/settings.json"),
	);
	foot.append(el("span", "sx-foot-dot"), footText);
	sidebar.append(foot);

	const paneHost = el("div", "sx-pane");
	content.append(paneHost);

	const panes: Pane[] = [];

	const paneIcon = (id: string): string =>
		({
			appearance: "sun",
			permissions: "shield",
			compaction: "cube",
			profiles: "bot",
			editors: "code",
			shortcuts: "keyboard",
			mcp: "plug",
			packages: "cube",
			about: "info",
		})[id] ?? "gear";

	const renderNav = (filter = ""): void => {
		nav.replaceChildren();
		const needle = filter.trim().toLowerCase();
		let lastGroup = "";
		for (const pane of panes) {
			const title = t(pane.titleKey);
			const group = t(pane.groupKey);
			if (needle && !`${title} ${t(pane.subKey)} ${group}`.toLowerCase().includes(needle)) continue;
			if (pane.groupKey !== lastGroup) {
				lastGroup = pane.groupKey;
				nav.append(el("div", "sx-group", group));
			}
			const item = button("sx-item");
			item.dataset.pane = pane.id;
			item.append(icon(paneIcon(pane.id)), el("span", "sx-item-label", title));
			if (pane.badge) item.append(el("span", "sx-item-badge", pane.badge));
			item.addEventListener("click", () => select(pane.id));
			item.classList.toggle("sx-item-on", pane.id === currentPane);
			nav.append(item);
		}
		if (!nav.childElementCount) nav.append(el("div", "sx-nav-empty", t("set.noMatch")));
	};

	const select = (id: string): void => {
		const pane = panes.find((p) => p.id === id);
		if (!pane) return;
		currentPane = id;
		for (const item of [...nav.querySelectorAll<HTMLElement>(".sx-item")]) {
			item.classList.toggle("sx-item-on", item.dataset.pane === id);
		}
		const head = el("div", "sx-head");
		const headText = el("div", "sx-head-text");
		headText.append(el("h2", "sx-title", t(pane.titleKey)), el("p", "sx-sub", t(pane.subKey)));
		head.append(headText);
		if (pane.actions) head.append(pane.actions);
		paneHost.replaceChildren(head, pane.el);
		content.scrollTop = 0;
	};

	const addPane = (
		id: string,
		titleKey: MessageKey,
		subKey: MessageKey,
		groupKey: MessageKey,
		body: HTMLElement,
		badge?: string,
		actions?: HTMLElement,
	): void => {
		let wrap = body;
		if (!body.classList.contains("sx-pane-body")) {
			wrap = document.createElement("div");
			wrap.className = "sx-pane-body";
			wrap.append(body);
		}
		panes.push({ id, titleKey, subKey, groupKey, el: wrap, badge, actions });
	};

	// ------------------------------------------------------------------
	// controls
	// ------------------------------------------------------------------

	const card = (title?: string): HTMLElement => {
		const box = el("div", "sx-card");
		if (title) box.append(el("div", "sx-card-title", title));
		return box;
	};

	const rowEl = (label: string, sub: string | null, control?: HTMLElement): HTMLElement => {
		const row = el("div", "sx-row");
		const main = el("div", "sx-row-main");
		main.append(el("div", "sx-row-label", label));
		if (sub) main.append(el("div", "sx-row-sub", sub));
		row.append(main);
		if (control) row.append(control);
		return row;
	};

	const hint = (text: string): HTMLElement => el("div", "sx-hint", text);

	interface Seg<T> {
		root: HTMLElement;
		set: (value: T) => void;
	}

	const segEl = <T extends string | number | null>(
		options: { label: string; value: T; glyph?: string }[],
		onPick: (value: T) => void,
		small = false,
	): Seg<T> => {
		const box = el("div", small ? "sx-seg sx-seg-sm" : "sx-seg");
		box.setAttribute("role", "radiogroup");
		const buttons: HTMLButtonElement[] = [];
		const set = (value: T): void => {
			buttons.forEach((b, i) => {
				const on = options[i]?.value === value;
				b.classList.toggle("sx-seg-on", on);
				b.setAttribute("aria-checked", String(on));
			});
		};
		for (const option of options) {
			const b = button("sx-seg-item");
			b.setAttribute("role", "radio");
			if (option.glyph) b.append(icon(option.glyph, "sm"));
			b.append(el("span", undefined, option.label));
			b.addEventListener("click", () => {
				set(option.value);
				onPick(option.value);
			});
			box.append(b);
			buttons.push(b);
		}
		return { root: box, set };
	};

	interface Toggle {
		root: HTMLElement;
		set: (on: boolean) => void;
	}

	const toggleEl = (on: boolean, onPick: (next: boolean) => void): Toggle => {
		const b = button("sx-toggle");
		b.setAttribute("role", "switch");
		b.append(el("span", "sx-knob"));
		const set = (next: boolean): void => {
			b.classList.toggle("sx-toggle-on", next);
			b.setAttribute("aria-checked", String(next));
		};
		set(on);
		b.addEventListener("click", () => {
			const next = !b.classList.contains("sx-toggle-on");
			set(next);
			onPick(next);
		});
		return { root: b, set };
	};

	const pillButton = (label: string, onClick: () => void, primary = false): HTMLButtonElement => {
		const b = button(primary ? "sx-btn sx-btn-primary" : "sx-btn", label);
		b.addEventListener("click", onClick);
		return b;
	};

	// ------------------------------------------------------------------
	// Appearance
	// ------------------------------------------------------------------

	const appearancePane = el("div", "sx-pane-body");
	const themeTitle = el("div", "sx-card-title", t("set.theme"));
	const themeCard = el("div", "sx-card");
	themeCard.append(themeTitle);
	const themeSeg = segEl(
		THEME_MODES.map((m) => ({ label: t(m.labelKey), value: m.mode, glyph: m.glyph })),
		(mode) => void window.pi.setTheme(mode),
	);
	const themeHint = hint(t("set.theme.hint"));
	themeCard.append(themeSeg.root, themeHint);
	// The rail cycle writes this same setting (⌘⇧L is an app-menu accelerator, so
	// it fires even while this window is focused): follow it, or the control
	// shows a mode the app is not in.
	window.pi.onThemeChanged((mode) => handlers.theme(mode));
	handlers.theme = (mode) => themeSeg.set(mode);

	// ------------------------------------------------------------------
	// Language
	// ------------------------------------------------------------------
	// One pane for both languages the app speaks: the interface's own, and the one
	// the microphone listens in. They answer different questions — a Chinese
	// interface on a machine that dictates in English is a real setup, and neither
	// value is the other's default — so they are two cards in one place rather
	// than two panes that each have to explain the difference.
	const languagePane = el("div", "sx-pane-body");
	// The stored value is a *preference* ("system" or one pinned tag), so the row
	// says what is stored and the hint says what that resolves to right now — a
	// picker showing only the resolved locale could not tell "follow the system"
	// apart from a pin that happens to match the OS.
	const languageTitle = el("div", "sx-card-title", t("set.language.interface"));
	const languageCard = el("div", "sx-card");
	const languageSelect = el("select", "form-input") as HTMLSelectElement;
	languageSelect.id = "app-language";
	languageSelect.setAttribute("aria-label", t("set.language.aria"));
	const autoOption = document.createElement("option");
	autoOption.value = "system";
	for (const id of LOCALES) {
		const option = document.createElement("option");
		option.value = id;
		// Both names, in that order: someone who cannot read the current language
		// still recognises "Español · Spanish".
		option.textContent =
			LOCALE_INFO[id].native === LOCALE_INFO[id].english
				? LOCALE_INFO[id].native
				: `${LOCALE_INFO[id].native} · ${LOCALE_INFO[id].english}`;
		languageSelect.append(option);
	}
	languageSelect.prepend(autoOption);

	let languagePref: AppLanguage = "system";
	const languageLabel = el("div", "sx-row-label", t("set.language.label"));
	const languageSub = el("div", "sx-row-sub", t("set.language.sub"));
	const languageHint = hint("");
	const languageRow = el("div", "sx-row");
	const languageMain = el("div", "sx-row-main");
	languageMain.append(languageLabel, languageSub);
	languageRow.append(languageMain, languageSelect);
	languageCard.append(languageTitle, languageRow);

	const paintLanguage = (): void => {
		autoOption.textContent = t("set.language.system");
		languageSelect.value = languagePref;
		if (languagePref === "system") {
			// The effective locale is the OS's answer, so the system row can name it.
			const resolved = getLocale();
			languageHint.textContent = t("set.language.systemHint", { language: LOCALE_INFO[resolved].native });
		} else {
			languageHint.textContent = t("set.language.pinnedHint", { language: LOCALE_INFO[languagePref].native });
		}
	};
	paintLanguage();
	languageSelect.addEventListener("change", () => {
		const picked = languageSelect.value;
		languagePref = picked === "system" || isLocale(picked) ? (picked as AppLanguage) : "system";
		paintLanguage();
		// The switch itself arrives back over `localeChanged`, which re-runs this
		// whole window's `onLocaleChange` — including the hint below.
		void window.pi.setLanguage(languagePref);
	});
	appearancePane.append(themeCard);
	languagePane.append(languageCard, languageHint);

	const sidebarValue = el("span", "sx-kv", "—");
	const filetreeValue = el("span", "sx-kv", "—");
	const panelTitle = el("div", "sx-card-title", t("set.panels"));
	const panelCard = el("div", "sx-card");
	panelCard.append(panelTitle);
	const sidebarRow = rowEl(t("set.panels.history"), t("set.panels.rowSub"), sidebarValue);
	const filetreeRow = rowEl(t("set.panels.files"), t("set.panels.rowSub"), filetreeValue);
	panelCard.append(sidebarRow, filetreeRow);
	appearancePane.append(panelCard);

	// ------------------------------------------------------------------
	// Permissions
	// ------------------------------------------------------------------

	const permissionsPane = el("div", "sx-pane-body");
	const permissionCard = card(t("set.perm"));
	const permissionList = el("div", "sx-opt-list");
	const permissionButtons = new Map<PermissionMode, HTMLButtonElement>();
	let permissionMode: PermissionMode = "auto";

	const paintPermissions = (): void => {
		for (const [mode, b] of permissionButtons) b.classList.toggle("sx-opt-on", mode === permissionMode);
	};

	for (const option of PERMISSION_MODES) {
		const b = button("sx-opt");
		b.setAttribute("role", "radio");
		b.dataset.mode = option.mode;
		const glyph = el("span", "sx-opt-glyph");
		glyph.append(icon(option.glyph));
		const main = el("span", "sx-opt-main");
		const labelRow = el("span", "sx-opt-label", t(option.labelKey));
		if (option.rec) labelRow.append(el("span", "sx-tag", t("set.perm.recommended")));
		main.append(labelRow, el("span", "sx-opt-sub", t(option.subKey)));
		const check = el("span", "sx-opt-check");
		check.append(icon("check", "sm"));
		b.append(glyph, main, check);
		b.addEventListener("click", () => {
			permissionMode = option.mode;
			paintPermissions();
			void window.pi.setDefaultPermissionMode(option.mode);
		});
		permissionList.append(b);
		permissionButtons.set(option.mode, b);
	}
	permissionCard.append(permissionList);
	const permissionHint = hint(t("set.perm.hint"));
	permissionsPane.append(permissionCard, permissionHint);

	// ------------------------------------------------------------------
	// Compaction
	// ------------------------------------------------------------------

	const compactionPane = el("div", "sx-pane-body");
	const compactionState: CompactionSettingsDTO = {
		enabled: true,
		thresholdPercent: 85,
		floorTokens: 16384,
		windowCapTokens: null,
	};
	const compactionCard = card();
	const compactionToggle = toggleEl(compactionState.enabled, (next) => {
		compactionState.enabled = next;
		paintCompaction();
		void window.pi.setCompactionSettings({ enabled: next });
	});
	compactionCard.append(
		rowEl(t("set.compaction.auto"), t("set.compaction.autoSub"), compactionToggle.root),
	);

	const thresholdValue = el("span", "sx-kv sx-range-val", `${compactionState.thresholdPercent}%`);
	const thresholdRange = el("input", "sx-range") as HTMLInputElement;
	thresholdRange.type = "range";
	thresholdRange.min = "50";
	thresholdRange.max = "95";
	thresholdRange.step = "5";
	const thresholdCtl = el("div", "sx-slider");
	thresholdCtl.append(thresholdRange, thresholdValue);
	thresholdRange.addEventListener("input", () => {
		thresholdValue.textContent = `${thresholdRange.value}%`;
	});
	thresholdRange.addEventListener("change", () => {
		const value = Number(thresholdRange.value);
		compactionState.thresholdPercent = value;
		void window.pi.setCompactionSettings({ thresholdPercent: value });
	});
	const floorSeg = segEl(
		FLOORS.map((v) => ({ label: toks(v), value: v })),
		(value) => {
			compactionState.floorTokens = value;
			void window.pi.setCompactionSettings({ floorTokens: value });
		},
		true,
	);
	const capSeg = segEl(
		CAPS.map((v) => ({ label: v === null ? t("set.compaction.noCap") : kb(v), value: v })),
		(value) => {
			compactionState.windowCapTokens = value;
			void window.pi.setCompactionSettings({ windowCapTokens: value });
		},
		true,
	);

	const thresholdRow = rowEl(t("set.compaction.trigger"), t("set.compaction.triggerSub"), thresholdCtl);
	const floorRow = rowEl(t("set.compaction.floor"), t("set.compaction.floorSub"), floorSeg.root);
	const capRow = rowEl(t("set.compaction.cap"), t("set.compaction.capSub"), capSeg.root);
	compactionCard.append(thresholdRow, floorRow, capRow);
	const compactionHint = hint(t("set.compaction.hint"));
	compactionPane.append(compactionCard, compactionHint);

	const paintCompaction = (): void => {
		const off = !compactionState.enabled;
		for (const row of [thresholdRow, floorRow, capRow]) row.classList.toggle("sx-row-off", off);
		compactionToggle.set(compactionState.enabled);
		thresholdRange.value = String(compactionState.thresholdPercent);
		thresholdValue.textContent = `${compactionState.thresholdPercent}%`;
		floorSeg.set(compactionState.floorTokens);
		capSeg.set(compactionState.windowCapTokens);
	};

	// ------------------------------------------------------------------
	// Editors
	// ------------------------------------------------------------------

	const editorsPane = el("div", "sx-pane-body");
	const editorsCard = card(t("set.editor"));
	const editorList = el("div", "sx-opt-list");
	const editorButtons = new Map<string, HTMLButtonElement>();
	let editorCommand = "";
	// The card the user picked, remembered separately from the committed text so
	// Reset can restore *that* editor's command instead of re-selecting the
	// first detected one (which would look like an editor switch).
	let selectedEditor = "";

	const paintEditors = (): void => {
		for (const [command, b] of editorButtons) b.classList.toggle("sx-opt-on", command === editorCommand);
	};

	const commandInput = el("input", "sx-input sx-mono") as HTMLInputElement;
	commandInput.type = "text";
	commandInput.placeholder = "code --wait";
	commandInput.spellcheck = false;
	const commitEditor = (): void => {
		editorCommand = commandInput.value.trim();
		paintEditors();
		void window.pi.setEditor(editorCommand);
	};
	commandInput.addEventListener("change", commitEditor);

	// The command field accepts any binary, so a typo can leave the editor chord
	// dead with no way back short of retyping. Reset only rewrites the command —
	// back to the picked editor's own command, or the first detected one when no
	// card is selected — and never changes which editor is selected.
	// A command that matches no installed editor has no card to restore, so Reset
	// falls back to the value this window loaded (an undo of the edit) and stays
	// without any editor highlighted — the selection never moves.
	let initialCommand = "";
	const resetTarget = (): string => selectedEditor || initialCommand;
	const resetCommand = button("sx-btn sx-btn-quiet", t("set.editor.reset"));
	resetCommand.title = t("set.editor.resetTip");
	const paintReset = (): void => {
		resetCommand.disabled = commandInput.value.trim() === resetTarget();
	};
	resetCommand.addEventListener("click", () => {
		commandInput.value = resetTarget();
		editorCommand = resetTarget();
		paintEditors();
		paintReset();
		void window.pi.setEditor(editorCommand);
	});
	commandInput.addEventListener("input", paintReset);
	const commandRow = el("div", "sx-control-row");
	commandRow.append(commandInput, resetCommand);

	const addEditorOption = (option: EditorOptionDTO): void => {
		const b = button("sx-opt");
		b.setAttribute("role", "radio");
		b.dataset.command = option.command;
		const glyph = el("span", "sx-opt-glyph");
		glyph.append(icon("code"));
		const main = el("span", "sx-opt-main");
		main.append(el("span", "sx-opt-label", option.label), el("span", "sx-opt-sub sx-mono", option.command));
		const check = el("span", "sx-opt-check");
		check.append(icon("check", "sm"));
		b.append(glyph, main, check);
		b.addEventListener("click", () => {
			selectedEditor = option.command;
			editorCommand = option.command;
			commandInput.value = option.command;
			paintEditors();
			paintReset();
			void window.pi.setEditor(option.command);
		});
		editorList.append(b);
		editorButtons.set(option.command, b);
	};

	editorsCard.append(editorList);
	editorsCard.append(rowEl(t("set.editor.command"), t("set.editor.commandSub"), commandRow));
	editorsPane.append(editorsCard, hint(t("set.editor.hint")));

	// ------------------------------------------------------------------
	// Language › Dictation
	// ------------------------------------------------------------------

	// Which language the recognizer listens in. This is a setting and not a guess
	// because macOS has one recognizer per language and, asked for a locale it
	// does not have (`en-CN`, the string a Mac set to "English (China)" reports),
	// it does not fail — it listens in English, and Chinese speech comes back as
	// English word salad. "Follow the system" is the language the OS itself is
	// set up to dictate in (System Settings → Keyboard → Dictation), which is the
	// machine's own answer to the question.
	const listNames = (names: string[]): string =>
		names.length <= 1
			? (names[0] ?? "")
			: t("set.listAnd", { head: names.slice(0, -1).join(", "), last: names[names.length - 1] ?? "" });

	const dictationCard = card(t("set.dictation"));
	const localeSelect = el("select", "form-input") as HTMLSelectElement;
	localeSelect.id = "dictation-locale";
	localeSelect.setAttribute("aria-label", t("set.dictation.aria"));
	const dictationHint = hint("");

	/** `zh-CN` → `Chinese (China)`, in the UI's own language. */
	const localeName = (id: string): string => {
		try {
			const [languageTag = id, ...rest] = id.split("-");
			const language = new Intl.DisplayNames(["en"], { type: "language" }).of(languageTag) ?? languageTag;
			const region = [...rest].reverse().find((part) => /^(?:[A-Z]{2}|\d{3})$/.test(part));
			const place = region ? (new Intl.DisplayNames(["en"], { type: "region" }).of(region) ?? "") : "";
			return place ? `${language} (${place})` : language;
		} catch {
			return id;
		}
	};

	const autoLocaleOption = document.createElement("option");
	autoLocaleOption.value = "auto";
	autoLocaleOption.textContent = t("set.dictation.auto");
	localeSelect.append(autoLocaleOption);

	/** The languages one take is tried in, in the order it is tried. */
	let candidates: string[] = [];
	const paintLocaleHint = (picked: string, resolved: string): void => {
		const names = candidates.map(localeName);
		if (!resolved) {
			dictationHint.textContent = t("set.dictation.noEngine");
		} else if (picked === "auto" && names.length > 1) {
			// Auto is not "use one language" any more: a take is probed in each of
			// these and the one that actually heard words keeps it, so the row says
			// what will be tried rather than a single language it is not bound to.
			dictationHint.textContent = t("set.dictation.probed", { names: listNames(names) });
		} else if (picked === "auto") {
			dictationHint.textContent = t("set.dictation.one", { language: localeName(resolved) });
		} else {
			dictationHint.textContent = t("set.dictation.pinned", { language: localeName(resolved) });
		}
	};

	localeSelect.addEventListener("change", () => {
		const picked = localeSelect.value;
		// A pin is one language, not a list: re-read what it resolves to so the
		// hint stops promising a comparison that will not happen.
		void window.pi.dictationSetLocale(picked).then((resolved) => {
			candidates = [resolved];
			paintLocaleHint(picked, resolved);
		});
	});

	dictationCard.append(rowEl(t("set.dictation.listenIn"), t("set.dictation.listenInSub"), localeSelect));
	languagePane.append(dictationCard, dictationHint);

	void (async () => {
		const [settings, status, locales] = await Promise.all([
			window.pi.getSettings(),
			window.pi.dictationStatus(),
			window.pi.dictationLocales(),
		]);
		const known = localeSelect.options;
		for (const id of [...locales].sort((a, b) => localeName(a).localeCompare(localeName(b)))) {
			const option = document.createElement("option");
			option.value = id;
			option.textContent = localeName(id);
			known.add(option);
		}
		localeSelect.value = settings.dictationLocale || "auto";
		candidates = status.locales ?? [status.locale ?? ""].filter(Boolean);
		paintLocaleHint(localeSelect.value, status.locale ?? "");
	})();

	// ------------------------------------------------------------------
	// Shortcuts
	// ------------------------------------------------------------------

	const shortcutsPane = el("div", "sx-pane-body");
	const shortcutGroups: { title: MessageKey; items: [string, MessageKey][] }[] = [
		{
			title: "set.keys.general",
			items: [
				["⌘K", "set.keys.palette"],
				["⌘,", "set.keys.settings"],
				["⌘⇧P", "set.keys.packages"],
				["⌘⇧L", "set.keys.toggleTheme"],
			],
		},
		{
			title: "set.keys.sessions",
			items: [
				["⌘N", "set.keys.newSession"],
				["⌘W", "set.keys.closeTab"],
				["⌘⇧F", "set.keys.searchMessages"],
				["⌘B", "set.keys.toggleHistory"],
			],
		},
		{
			title: "set.keys.composer",
			items: [
				["⏎", "set.keys.send"],
				["⇧⏎", "set.keys.newLine"],
				["↑ / ↓", "set.keys.recall"],
				["⌘⌥E", "set.keys.editDraft"],
			],
		},
	];
	for (const group of shortcutGroups) {
		const box = card(t(group.title));
		const grid = el("div", "sx-sc-grid");
		for (const [keys, label] of group.items) {
			const item = el("div", "sx-sc-item");
			item.append(el("span", "sx-sc-label", t(label)), el("kbd", "sx-kbd", formatKeyHints(keys)));
			grid.append(item);
		}
		box.append(grid);
		shortcutsPane.append(box);
	}
	shortcutsPane.append(hint(t("set.keys.hint")));

	// ------------------------------------------------------------------
	// About
	// ------------------------------------------------------------------

	const aboutPane = el("div", "sx-pane-body");
	const params = new URLSearchParams(location.search);
	const desktopVersion = params.get("desktop") ?? "";
	const sdkVersion = params.get("sdk") ?? "";

	const aboutCard = el("div", "sx-about");
	const aboutBody = el("div", "sx-about-body");
	const nameLine = el("div", "sx-about-name", "Roam");
	if (desktopVersion) nameLine.append(el("span", "sx-badge", desktopVersion));
	const aboutLinks = el("div", "sx-about-links");
	aboutLinks.append(pillButton(t("set.about.window"), () => void window.pi.openSubWindow("about")));
	aboutBody.append(
		nameLine,
		el("div", "sx-about-tag", t("set.about.tagline")),
		aboutLinks,
	);
	aboutCard.append(el("div", "sx-about-orb", "R"), aboutBody);

	const versions = card();
	const kv = (label: string, value: string): HTMLElement => {
		const line = el("div", "sx-kv-row");
		line.append(el("span", "sx-kv-label", label), el("span", "sx-kv", value));
		return line;
	};
	if (sdkVersion) versions.append(kv("SDK", sdkVersion));
	versions.append(kv(t("set.about.settings"), "~/.pi/agent/settings.json"));
	aboutPane.append(aboutCard, versions);

	// ------------------------------------------------------------------
	// Profiles
	// ------------------------------------------------------------------

	const profilesPane = el("div", "sx-pane-body");
	const profilesBar = el("div", "sx-pane-actions");
	profilesBar.append(
		el("div", "sx-pane-lead", t("set.profiles.lead")),
		pillButton(t("set.profiles.new"), () => profileForm.openCreate(), true),
	);
	const profileList = el("div", "sx-profile-list");
	profilesPane.append(profilesBar, profileList);

	const removeModel = async (name: string, model: string): Promise<void> => {
		await window.pi.removeProfileModel(name, model);
		await refreshProfiles();
	};

	const modelRow = (profileName: string, model: string, isDefault: boolean, count: number): HTMLElement => {
		const row = el("div", "sx-mrow");
		row.dataset.profile = profileName;
		row.dataset.model = model;
		if (isDefault) row.classList.add("sx-mrow-default");
		row.append(el("span", "sx-mrow-name", model));
		if (isDefault) row.append(el("span", "sx-mrow-tag", t("set.profiles.default")));
		if (count > 1) {
			const remove = button("sx-mrow-x");
			remove.title = t("set.profiles.removeModel");
			remove.setAttribute("aria-label", t("set.profiles.removeModelAria", { model }));
			remove.append(icon("x", "sm"));
			remove.addEventListener("click", (event) => {
				event.stopPropagation();
				void removeModel(profileName, model);
			});
			row.append(remove);
		}
		const makeDefault = (): void => {
			void window.pi.setProfileDefaultModel(profileName, model).then(() => refreshProfiles());
		};
		row.addEventListener("click", () => {
			if (!isDefault) makeDefault();
		});
		row.addEventListener("contextmenu", (event) => {
			openModelRowMenu(event, {
				isDefault,
				canRemove: count > 1,
				onDefault: makeDefault,
				onRemove: () => void removeModel(profileName, model),
			});
		});
		return row;
	};

	/** Inline "add a model" field: opens the same suggestion popup as the form. */
	const addModelRow = (name: string, provider: string, existing: string[]): HTMLElement => {
		const row = el("div", "sx-mrow sx-mrow-add");
		const field = createModelField(t("set.profiles.addModelPlaceholder"));
		const commit = (id: string): void => {
			const value = id.trim();
			if (!value) return;
			field.input.value = value;
			void window.pi.addProfileModel(name, value).then(() => refreshProfiles());
		};
		attachModelPicker({
			input: field.input,
			toggle: field.toggle,
			load: () => window.pi.listProfileModels(name, provider),
			onPicked: (id) => {
				field.input.value = id;
			},
		});
		const add = button("sx-mrow-add-go", t("set.profiles.add"));
		add.disabled = existing.length >= 3;
		add.title = existing.length >= 3 ? t("set.profiles.capTip") : t("set.profiles.addTip");
		add.addEventListener("click", () => commit(field.input.value));
		field.input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				commit(field.input.value);
			}
		});
		row.append(field.wrap, add);
		return row;
	};

	const profileCard = (name: string, profile: ProfileDTO, isDefault: boolean): HTMLElement => {
		const box = el("div", "sx-profile");
		box.dataset.profile = name;

		const head = el("div", "sx-profile-head");
		const tile = el("span", "sx-profile-ic");
		tile.append(icon("bot", "sm"));
		const mainCol = el("div", "sx-profile-main");
		const title = el("div", "sx-profile-title");
		title.append(el("span", "sx-profile-name", name));
		if (isDefault) title.append(el("span", "sx-badge", t("set.profiles.default")));

		const meta = el("div", "sx-profile-meta");
		meta.append(el("span", undefined, profile.provider ?? t("set.profiles.noProvider")), el("span", "sx-meta-sep", "·"));
		meta.append(
			el(
				"span",
				profile.hasToken ? "sx-token-ok" : "sx-token-off",
				profile.hasToken ? t("set.profiles.tokenSaved") : t("set.profiles.noToken"),
			),
		);
		if (profile.url) meta.append(el("span", "sx-meta-sep", "·"), el("span", undefined, profile.url));
		mainCol.append(title, meta);

		const actions = el("div", "sx-profile-actions");
		if (!isDefault) {
			actions.append(pillButton(t("set.profiles.makeDefault"), () => void window.pi.setDefaultProfile(name).then(() => refreshProfiles())));
		}
		actions.append(
			pillButton(t("set.profiles.edit"), () => profileForm.openEdit(name)),
			pillButton(t("set.profiles.delete"), () => profileForm.openDelete(name)),
		);
		head.append(tile, mainCol, actions);
		box.append(head);

		const models = el("div", "sx-models");
		const ids = profile.models ?? [];
		if (ids.length === 0) models.append(el("div", "sx-models-empty", t("set.profiles.noModels")));
		const modelDefault = profile.model ?? ids[0];
		for (const model of ids) models.append(modelRow(name, model, model === modelDefault, ids.length));
		models.append(addModelRow(name, profile.provider ?? "", ids));
		box.append(models);
		return box;
	};

	let profilesData: ProfilesDataDTO = { profiles: {} };

	const refreshProfiles = async (): Promise<void> => {
		profilesData = await window.pi.listProfiles();
		const names = Object.keys(profilesData.profiles).sort((a, b) => {
			if (a === profilesData.default) return -1;
			if (b === profilesData.default) return 1;
			return a.localeCompare(b);
		});
		profileList.replaceChildren();
		if (names.length === 0) {
			const empty = el("div", "sx-empty");
			empty.append(
				el("div", "sx-empty-title", t("set.profiles.emptyTitle")),
				el("div", "sx-empty-sub", t("set.profiles.emptySub")),
				pillButton(t("set.profiles.createFirst"), () => profileForm.openCreate(), true),
			);
			profileList.append(empty);
		}
		for (const name of names) {
			const profile = profilesData.profiles[name];
			if (profile) profileList.append(profileCard(name, profile, name === profilesData.default));
		}
		const pane = panes.find((p) => p.id === "profiles");
		if (pane) {
			pane.badge = names.length ? String(names.length) : undefined;
			renderNav(searchText);
		}
	};

	// ------------------------------------------------------------------
	// assembly + boot
	// ------------------------------------------------------------------

	addPane("appearance", "set.pane.appearance", "set.paneSub.appearance", "set.group.general", appearancePane);
	addPane("language", "set.pane.language", "set.paneSub.language", "set.group.general", languagePane);
	addPane("permissions", "set.pane.permissions", "set.paneSub.permissions", "set.group.general", permissionsPane);
	addPane("compaction", "set.pane.compaction", "set.paneSub.compaction", "set.group.general", compactionPane);
	addPane("profiles", "set.pane.profiles", "set.paneSub.profiles", "set.group.sessions", profilesPane);
	addPane("editors", "set.pane.editors", "set.paneSub.editors", "set.group.sessions", editorsPane);
	addPane("shortcuts", "set.pane.shortcuts", "set.paneSub.shortcuts", "set.group.sessions", shortcutsPane);
	addPane("remote", "set.pane.remote", "set.paneSub.remote", "set.group.network", buildRemotePane());
	addPane("mcp", "set.pane.mcp", "set.paneSub.mcp", "set.group.extensions", buildMcpPane());
	const packagesPane = buildPackagesPane();
	addPane(
		"packages",
		"set.pane.packages",
		"set.paneSub.packages",
		"set.group.extensions",
		packagesPane.body,
		undefined,
		packagesPane.actions,
	);
	addPane("about", "set.pane.about", "set.paneSub.about", "set.group.about", aboutPane);

	renderNav(searchText);
	// `currentPane` is a stable id, never a translated title: the `#hash` main opens
	// the window on is that same id (`settings.html#packages`), and so is
	// `openSettingsWindow("Packages")`'s follow-up request.
	select(panes.find((p) => p.id === currentPane)?.id ?? "appearance");

	// A second "Settings › Packages" request (menu item, rail button, palette)
	// reuses the open window and asks it to switch panes instead of reloading.
	// Matched on the id *and* on the visible title, so a caller that still names
	// the pane the way a person would ("Packages") keeps working.
	handlers.pane = (title) => {
		const needle = title.toLowerCase();
		const pane = panes.find((p) => p.id === needle || t(p.titleKey).toLowerCase() === needle);
		if (pane) select(pane.id);
	};

	search.addEventListener("input", () => {
		searchText = search.value;
		renderNav(search.value);
		const needle = search.value.trim();
		const first = nav.querySelector<HTMLElement>(".sx-item");
		if (needle && first?.dataset.pane) select(first.dataset.pane);
	});
	search.addEventListener("keydown", (event) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		const items = [...nav.querySelectorAll<HTMLElement>(".sx-item")];
		if (!items.length) return;
		const index = items.findIndex((item) => item.dataset.pane === currentPane);
		const next = event.key === "ArrowDown" ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1);
		const pane = items[next]?.dataset.pane;
		if (pane) select(pane);
	});

	void (async () => {
		const settings: AppSettingsDTO = await window.pi.getSettings();
		themeSeg.set(settings.theme);
		// The picker shows the *preference*, which only the store holds: the pushed
		// `localeChanged` carries the resolved locale, so seeding from that (or from
		// a "system" default) left a pinned language looking like "Follow the
		// system" for the whole life of the window.
		languagePref = settings.language;
		paintLanguage();
		sidebarValue.textContent = `${settings.sidebarWidth}px${settings.sidebarCollapsed ? " · " + t("set.panels.folded") : ""}`;
		filetreeValue.textContent = `${settings.filetreeWidth}px${settings.filetreeCollapsed ? " · " + t("set.panels.folded") : ""}`;
		permissionMode = settings.defaultPermissionMode;
		paintPermissions();
		editorCommand = settings.editor;
		initialCommand = settings.editor;
		commandInput.value = settings.editor;

		const compaction = await window.pi.getCompactionSettings();
		Object.assign(compactionState, compaction);
		paintCompaction();

		for (const option of await window.pi.listEditors()) addEditorOption(option);
		paintEditors();
		const picked = editorButtons.get(commandInput.value.trim());
		if (picked) selectedEditor = commandInput.value.trim();
		paintReset();

		await refreshProfiles();
		// Opened at launch because the machine has no profile: put the create form
		// in front of the empty pane so setup is one step, not "find the button".
		// Re-checked here (not only main-side) so the flag can never open a form
		// over existing profiles — another window may have created one meanwhile.
		if (params.get("setup") === "profiles" && Object.keys(profilesData.profiles).length === 0) profileForm.openCreate();
	})().catch((err) => console.warn("[settings] load failed", err));

	window.pi.onProfilesChanged(() => handlers.profiles());
	handlers.profiles = () => void refreshProfiles();
}

/**
 * One build, then a rebuild per language switch.
 *
 * The language picker only writes the setting; the switch itself comes back over
 * `localeChanged` → `bootLocale`'s `setLocale` → here. That indirection is the
 * point: the menu bar, the chat behind this window and every other open tab all
 * switch in the same instant, so no pane can be the one place that relabels
 * itself.
 */
function boot(): void {
	currentPane = window.location.hash.replace(/^#/, "").toLowerCase();
	window.pi.onThemeChanged((mode) => handlers.theme(mode));
	window.pi.onSettingsPane((title) => handlers.pane(title));
	init();
	onLocaleChange(() => init());
}

boot();