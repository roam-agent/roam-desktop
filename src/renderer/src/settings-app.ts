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
import { attachModelPicker, createModelField, openModelRowMenu } from "./model-picker.ts";
import { buildMcpPane } from "./mcp-pane.ts";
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
	title: string;
	sub: string;
	group: string;
	el: HTMLElement;
	badge?: string;
	/** Page-level actions drawn at the head's right (the Packages pane's Add/Update). */
	actions?: HTMLElement;
}

const THEME_MODES: { mode: ThemeMode; label: string; glyph: string }[] = [
	{ mode: "dark", label: "Midnight", glyph: "moon" },
	{ mode: "light", label: "Daylight", glyph: "sun" },
	{ mode: "system", label: "System", glyph: "monitor" },
];

const PERMISSION_MODES: { mode: PermissionMode; label: string; sub: string; glyph: string; rec?: boolean }[] = [
	{
		mode: "plan",
		label: "Read only",
		sub: "Files can be opened; writes and commands are refused.",
		glyph: "shield",
	},
	{
		mode: "auto",
		label: "Ask before edits",
		sub: "Every write and command waits for approval. The safe default.",
		glyph: "lock",
		rec: true,
	},
	{
		mode: "acceptEdits",
		label: "Auto-edit files",
		sub: "File edits run freely; commands and network calls still ask.",
		glyph: "pencil",
	},
	{
		mode: "bypass",
		label: "Bypass permissions",
		sub: "Everything runs unattended. Only use in a sandbox you trust.",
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
	search.placeholder = "Search settings";
	searchWrap.append(icon("search", "sm"), search);
	sidebar.append(searchWrap);

	const nav = el("nav", "sx-nav");
	sidebar.append(nav);

	const foot = el("div", "sx-foot");
	const footText = el("div", "sx-foot-text");
	footText.append(
		el("span", undefined, "Settings live in"),
		el("span", "sx-foot-path", "~/.pi/agent/settings.json"),
	);
	foot.append(el("span", "sx-foot-dot"), footText);
	sidebar.append(foot);

	const paneHost = el("div", "sx-pane");
	content.append(paneHost);

	const panes: Pane[] = [];
	let current = "";

	const paneIcon = (title: string): string =>
		({
			Appearance: "sun",
			Permissions: "shield",
			Compaction: "cube",
			Profiles: "bot",
			Editors: "code",
			Shortcuts: "keyboard",
			MCP: "plug",
			Packages: "cube",
			"About Roam": "info",
		})[title] ?? "gear";

	const renderNav = (filter = ""): void => {
		nav.replaceChildren();
		const needle = filter.trim().toLowerCase();
		let lastGroup = "";
		for (const pane of panes) {
			if (needle && !`${pane.title} ${pane.sub} ${pane.group}`.toLowerCase().includes(needle)) continue;
			if (pane.group !== lastGroup) {
				lastGroup = pane.group;
				nav.append(el("div", "sx-group", pane.group));
			}
			const item = button("sx-item");
			item.dataset.pane = pane.title;
			item.append(icon(paneIcon(pane.title)), el("span", "sx-item-label", pane.title));
			if (pane.badge) item.append(el("span", "sx-item-badge", pane.badge));
			item.addEventListener("click", () => select(pane.title));
			item.classList.toggle("sx-item-on", pane.title === current);
			nav.append(item);
		}
		if (!nav.childElementCount) nav.append(el("div", "sx-nav-empty", "No setting matches"));
	};

	const select = (title: string): void => {
		const pane = panes.find((p) => p.title === title);
		if (!pane) return;
		current = title;
		for (const item of [...nav.querySelectorAll<HTMLElement>(".sx-item")]) {
			item.classList.toggle("sx-item-on", item.dataset.pane === title);
		}
		const head = el("div", "sx-head");
		const headText = el("div", "sx-head-text");
		headText.append(el("h2", "sx-title", pane.title), el("p", "sx-sub", pane.sub));
		head.append(headText);
		if (pane.actions) head.append(pane.actions);
		paneHost.replaceChildren(head, pane.el);
		content.scrollTop = 0;
	};

	const addPane = (
		title: string,
		sub: string,
		group: string,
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
		panes.push({ title, sub, group, el: wrap, badge, actions });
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
	const themeCard = card("Theme");
	const themeSeg = segEl(
		THEME_MODES.map((t) => ({ label: t.label, value: t.mode, glyph: t.glyph })),
		(mode) => void window.pi.setTheme(mode),
	);
	themeCard.append(themeSeg.root, hint("System follows the macOS appearance. ⌘⇧L and the rail button cycle System → Daylight → Midnight."));
	// The rail cycle writes this same setting (⌘⇧L is an app-menu accelerator, so
	// it fires even while this window is focused): follow it, or the control
	// shows a mode the app is not in.
	window.pi.onThemeChanged((mode) => themeSeg.set(mode));

	const sidebarValue = el("span", "sx-kv", "—");
	const filetreeValue = el("span", "sx-kv", "—");
	const panelCard = card("Panels");
	panelCard.append(
		rowEl("History panel", "Width and folded state are remembered; drag the divider to resize.", sidebarValue),
		rowEl("File tree", "Width and folded state are remembered; drag the divider to resize.", filetreeValue),
	);
	appearancePane.append(themeCard, panelCard);

	// ------------------------------------------------------------------
	// Permissions
	// ------------------------------------------------------------------

	const permissionsPane = el("div", "sx-pane-body");
	const permissionCard = card("New sessions start in");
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
		const labelRow = el("span", "sx-opt-label", option.label);
		if (option.rec) labelRow.append(el("span", "sx-tag", "recommended"));
		main.append(labelRow, el("span", "sx-opt-sub", option.sub));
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
	permissionsPane.append(
		permissionCard,
		hint("Open tabs keep the mode they already run under; this only seeds new sessions."),
	);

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
		rowEl("Auto-compaction", "Summarise older turns before the context window fills up.", compactionToggle.root),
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
		CAPS.map((v) => ({ label: v === null ? "No cap" : kb(v), value: v })),
		(value) => {
			compactionState.windowCapTokens = value;
			void window.pi.setCompactionSettings({ windowCapTokens: value });
		},
		true,
	);

	const thresholdRow = rowEl("Trigger at", "Share of the model window that fills before a summary runs.", thresholdCtl);
	const floorRow = rowEl("Keep at least", "The context never compacts below this many tokens.", floorSeg.root);
	const capRow = rowEl("Window cap", "Ignore model windows larger than this when budgeting.", capSeg.root);
	compactionCard.append(thresholdRow, floorRow, capRow);
	compactionPane.append(compactionCard, hint("Threshold, floor and cap are shared with the pipi CLI through ~/.pi/agent/settings.json."));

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
	const editorsCard = card("External editor");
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
	const resetCommand = button("sx-btn sx-btn-quiet", "Reset");
	resetCommand.title = "Restore this editor's command";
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
	editorsCard.append(rowEl("Command", "Opened with ⌘⌥E; anything the shell can run works.", commandRow));
	editorsPane.append(
		editorsCard,
		hint("Only editors that block until the file closes can be used — the draft is re-read on exit."),
	);

	// ------------------------------------------------------------------
	// Dictation
	// ------------------------------------------------------------------

	// Which language the recognizer listens in. This is a setting and not a guess
	// because macOS has one recognizer per language and, asked for a locale it
	// does not have (`en-CN`, the string a Mac set to "English (China)" reports),
	// it does not fail — it listens in English, and Chinese speech comes back as
	// English word salad. "Follow the system" is the language the OS itself is
	// set up to dictate in (System Settings → Keyboard → Dictation), which is the
	// machine's own answer to the question.
	const listNames = (names: string[]): string =>
		names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

	const dictationPane = el("div", "sx-pane-body");
	const dictationCard = card("Language");
	const localeSelect = el("select", "form-input") as HTMLSelectElement;
	localeSelect.id = "dictation-locale";
	localeSelect.setAttribute("aria-label", "Dictation language");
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

	const autoOption = document.createElement("option");
	autoOption.value = "auto";
	autoOption.textContent = "Follow the system";
	localeSelect.append(autoOption);

	/** The languages one take is tried in, in the order it is tried. */
	let candidates: string[] = [];
	const paintLocaleHint = (picked: string, resolved: string): void => {
		const names = candidates.map(localeName);
		if (!resolved) {
			dictationHint.textContent = "This platform has no dictation engine installed.";
		} else if (picked === "auto" && names.length > 1) {
			// Auto is not "use one language" any more: a take is probed in each of
			// these and the one that actually heard words keeps it, so the row says
			// what will be tried rather than a single language it is not bound to.
			dictationHint.textContent = `A take is tried in ${listNames(names)} — whichever one heard words keeps it.`;
		} else if (picked === "auto") {
			dictationHint.textContent = `Listening in ${localeName(resolved)}: this machine is set up for one dictation language.`;
		} else {
			dictationHint.textContent = `Pinned to ${localeName(resolved)}: a take is never tried in another language.`;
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

	dictationCard.append(
		rowEl("Listen in", "Language the composer's microphone recognises.", localeSelect),
	);
	dictationPane.append(dictationCard, dictationHint);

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
	const shortcutGroups: { title: string; items: [string, string][] }[] = [
		{
			title: "General",
			items: [
				["⌘K", "Command palette"],
				["⌘,", "Settings"],
				["⌘⇧P", "Packages (Extensions)"],
				["⌘⇧L", "Toggle theme"],
			],
		},
		{
			title: "Sessions",
			items: [
				["⌘N", "New session"],
				["⌘W", "Close tab"],
				["⌘⇧F", "Search messages"],
				["⌘B", "Toggle history panel"],
			],
		},
		{
			title: "Composer",
			items: [
				["⏎", "Send"],
				["⇧⏎", "New line"],
				["↑ / ↓", "Recall a prompt"],
				["⌘⌥E", "Open draft in the editor"],
			],
		},
	];
	for (const group of shortcutGroups) {
		const box = card(group.title);
		const grid = el("div", "sx-sc-grid");
		for (const [keys, label] of group.items) {
			const item = el("div", "sx-sc-item");
			item.append(el("span", "sx-sc-label", label), el("kbd", "sx-kbd", formatKeyHints(keys)));
			grid.append(item);
		}
		box.append(grid);
		shortcutsPane.append(box);
	}
	shortcutsPane.append(hint("Chords render per platform; the palette lists every command with its chord."));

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
	aboutLinks.append(pillButton("About window", () => void window.pi.openSubWindow("about")));
	aboutBody.append(
		nameLine,
		el("div", "sx-about-tag", "An agent workspace for your code."),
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
	versions.append(kv("Settings", "~/.pi/agent/settings.json"));
	aboutPane.append(aboutCard, versions);

	// ------------------------------------------------------------------
	// Profiles
	// ------------------------------------------------------------------

	const profilesPane = el("div", "sx-pane-body");
	const profilesBar = el("div", "sx-pane-actions");
	profilesBar.append(
		el("div", "sx-pane-lead", "Each profile is a provider, a key and the models it may run."),
		pillButton("New profile", () => profileForm.openCreate(), true),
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
		if (isDefault) row.append(el("span", "sx-mrow-tag", "default"));
		if (count > 1) {
			const remove = button("sx-mrow-x");
			remove.title = "Remove model";
			remove.setAttribute("aria-label", `Remove ${model}`);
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
		const field = createModelField("add a model id — pick or type any");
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
		const add = button("sx-mrow-add-go", "Add");
		add.disabled = existing.length >= 3;
		add.title = existing.length >= 3 ? "A profile keeps up to three models" : "Add this model";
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
		if (isDefault) title.append(el("span", "sx-badge", "default"));

		const meta = el("div", "sx-profile-meta");
		meta.append(el("span", undefined, profile.provider ?? "no provider"), el("span", "sx-meta-sep", "·"));
		meta.append(el("span", profile.hasToken ? "sx-token-ok" : "sx-token-off", profile.hasToken ? "token saved" : "no token"));
		if (profile.url) meta.append(el("span", "sx-meta-sep", "·"), el("span", undefined, profile.url));
		mainCol.append(title, meta);

		const actions = el("div", "sx-profile-actions");
		if (!isDefault) {
			actions.append(pillButton("Make default", () => void window.pi.setDefaultProfile(name).then(() => refreshProfiles())));
		}
		actions.append(
			pillButton("Edit", () => profileForm.openEdit(name)),
			pillButton("Delete", () => profileForm.openDelete(name)),
		);
		head.append(tile, mainCol, actions);
		box.append(head);

		const models = el("div", "sx-models");
		const ids = profile.models ?? [];
		if (ids.length === 0) models.append(el("div", "sx-models-empty", "No models configured yet"));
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
				el("div", "sx-empty-title", "No profiles yet"),
				el("div", "sx-empty-sub", "A profile is a provider, credentials and the models it may run."),
				pillButton("Create the first profile", () => profileForm.openCreate(), true),
			);
			profileList.append(empty);
		}
		for (const name of names) {
			const profile = profilesData.profiles[name];
			if (profile) profileList.append(profileCard(name, profile, name === profilesData.default));
		}
		const pane = panes.find((p) => p.title === "Profiles");
		if (pane) {
			pane.badge = names.length ? String(names.length) : undefined;
			renderNav(search.value);
		}
	};

	// ------------------------------------------------------------------
	// assembly + boot
	// ------------------------------------------------------------------

	addPane("Appearance", "How the workspace looks.", "General", appearancePane);
	addPane("Permissions", "What new sessions may do without asking.", "General", permissionsPane);
	addPane("Compaction", "When the context window fills, older turns are summarised.", "General", compactionPane);
	addPane(
		"Profiles",
		"Providers, keys and the models each one may run. New tabs resolve a profile from their folder.",
		"Sessions",
		profilesPane,
	);
	addPane("Editors", "Where the editor chord sends the draft.", "Sessions", editorsPane);
	addPane("Dictation", "The language the microphone recognises.", "Sessions", dictationPane);
	addPane("Shortcuts", "Every chord the window listens for.", "Sessions", shortcutsPane);
	addPane("MCP", "Model Context Protocol servers available to every session.", "Extensions", buildMcpPane());
	const packagesPane = buildPackagesPane();
	addPane(
		"Packages",
		"Installed pi packages (extensions, skills, themes) and the npm/git tools they shell out to.",
		"Extensions",
		packagesPane.body,
		undefined,
		packagesPane.actions,
	);
	addPane("About Roam", "Version, SDK and where settings live.", "About", aboutPane);

	renderNav();
	const initial = window.location.hash.replace(/^#/, "").toLowerCase();
	select(panes.find((p) => p.title.toLowerCase() === initial)?.title ?? "Appearance");

	// A second "Settings › Packages" request (menu item, rail button, palette)
	// reuses the open window and asks it to switch panes instead of reloading.
	window.pi.onSettingsPane((title) => {
		const pane = panes.find((p) => p.title.toLowerCase() === title.toLowerCase());
		if (pane) select(pane.title);
	});

	search.addEventListener("input", () => {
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
		const index = items.findIndex((item) => item.dataset.pane === current);
		const next = event.key === "ArrowDown" ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1);
		const pane = items[next]?.dataset.pane;
		if (pane) select(pane);
	});

	void (async () => {
		const settings: AppSettingsDTO = await window.pi.getSettings();
		themeSeg.set(settings.theme);
		sidebarValue.textContent = `${settings.sidebarWidth}px${settings.sidebarCollapsed ? " · folded" : ""}`;
		filetreeValue.textContent = `${settings.filetreeWidth}px${settings.filetreeCollapsed ? " · folded" : ""}`;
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

	window.pi.onProfilesChanged(() => void refreshProfiles());
}

init();