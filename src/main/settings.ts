/**
 * App-level settings, backed by the same stores `pipi` uses (@roam-agent/roam-sdk) —
 * there is no private userData settings file anymore. The desktop-only chrome
 * keys (desktopTheme / sidebarWidth / sidebarCollapsed / filetreeCollapsed /
 * windowBounds / zoomFactor / defaultPermissionMode) live in the
 * `roam` block of the base agent settings.json (~/.pi/agent/settings.json,
 * via the SDK's generic readRoamSettings/updateRoamSettings), and the
 * external editor maps to the upstream `externalEditor` key of that same file
 * (SettingsManager + the SDK's setExternalEditorCommand pair), so the
 * composer's ✎ button launches exactly what pipi's Ctrl+G would. A legacy
 * userData/settings.json is folded in once at startup (SDK values win on
 * conflict) and retired as settings.json.migrated.
 */

import "./sdk-shim.ts";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import type { SettingsManager } from "@roam-agent/roam-sdk";
import type { AppLanguage, PackageToolSettingDTO, PackageToolsSettingsDTO, PermissionMode, ThemeMode } from "../shared/ipc-types.ts";
import { isAppLanguage } from "../shared/i18n/locales.ts";

// Imported dynamically so the sdk-shim module above installs the global
// require before @roam-agent/roam-sdk's ESM bundle evaluates (static external imports
// would be hoisted above the shim by the bundler). Same pattern as
// session-host.ts / profiles.ts; the module-level await keeps load()/save()
// callable from synchronous IPC handlers' setup paths.
const sdk = await import("@roam-agent/roam-sdk");
const { getAgentDir, readRoamSettings, updateRoamSettings } = sdk;

const THEME_MODES: ThemeMode[] = ["system", "light", "dark"];
const PERMISSION_MODES: PermissionMode[] = ["bypass", "acceptEdits", "auto", "plan"];

/** How many sent prompts the blank session pane's ↑/↓ recall keeps. */
const RECENT_PROMPTS_CAP = 50;

/** Remote API port (TCP) and discovery beacon port (UDP) — see managed by
 *  main/remote/service.ts; kept here because the settings own the defaults. */
export const DEFAULT_REMOTE_PORT = 47826;
export const DEFAULT_REMOTE_DISCOVER_PORT = 47827;

const DEFAULT_PACKAGE_TOOLS: PackageToolsSettingsDTO = {
	npm: { mode: "auto", path: "" },
	git: { mode: "auto", path: "" },
};

function asTheme(value: unknown): ThemeMode | undefined {
	return typeof value === "string" && THEME_MODES.includes(value as ThemeMode) ? (value as ThemeMode) : undefined;
}

function asPermissionMode(value: unknown): PermissionMode | undefined {
	return typeof value === "string" && PERMISSION_MODES.includes(value as PermissionMode) ? (value as PermissionMode) : undefined;
}

function asWidth(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBool(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

/** Remembered main-window rectangle (normal bounds) + maximized flag. */
export interface WindowBounds {
	x: number;
	y: number;
	width: number;
	height: number;
	maximized: boolean;
}

/** Number fields must be finite; `maximized` defaults to false. */
function asWindowBounds(value: unknown): WindowBounds | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { x, y, width, height, maximized } = value as Partial<Record<"x" | "y" | "width" | "height" | "maximized", unknown>>;
	if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
	return { x: x as number, y: y as number, width: width as number, height: height as number, maximized: maximized === true };
}

/** A trimmed non-empty string, or undefined: locale ids, editor commands. */
function asNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	return text === "" ? undefined : text;
}

/** A TCP/UDP port a user typed: integers in 1024–65535 only. */
function asPort(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
	return value >= 1024 && value <= 65535 ? value : undefined;
}

/** Pinned-session ids: strings only, duplicates dropped, order preserved. */
function asStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry === "string" && entry !== "" && !out.includes(entry)) out.push(entry);
	}
	return out;
}

/** Page zoom factor (1 = 100%); clamped to the sane range Electron offers. */
function asZoomFactor(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.min(3, Math.max(0.5, value));
}

/** Validate one roam `packageTools` entry; anything malformed falls back to auto. */
function asPackageToolSetting(value: unknown): PackageToolSettingDTO | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { mode, path } = value as { mode?: unknown; path?: unknown };
	if (mode !== "auto" && mode !== "manual") return undefined;
	return { mode, path: typeof path === "string" ? path : "" };
}

/** Validate the whole roam `packageTools` block; partial/missing tools default to auto. */
function asPackageTools(value: unknown): PackageToolsSettingsDTO | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { npm, git } = value as { npm?: unknown; git?: unknown };
	if (npm === undefined && git === undefined) return undefined;
	return {
		npm: asPackageToolSetting(npm) ?? { mode: "auto", path: "" },
		git: asPackageToolSetting(git) ?? { mode: "auto", path: "" },
	};
}

/** Shape of the retired userData/settings.json (only for the one-time migration). */
interface LegacySettingsFile {
	theme?: unknown;
	editor?: unknown;
	sidebarWidth?: unknown;
	filetreeWidth?: unknown;
	defaultPermissionMode?: unknown;
	sidebarCollapsed?: unknown;
	filetreeCollapsed?: unknown;
}

export class AppSettings {
	private _theme: ThemeMode = "system";
	/** Editor command line for the composer's external-edit button ("" = none picked yet). */
	private _editor = "";
	/** History panel width, drag-resized in the renderer (CSS clamps applied there). */
	private _sidebarWidth = 260;
	/** File tree panel width, drag-resized in the renderer (CSS clamps applied there). */
	private _filetreeWidth = 240;
	/** History panel fold remembered across launches (renderer Sidebar chip). */
	private _sidebarCollapsed = false;
	/** File tree panel fold remembered across launches (renderer FileTree chip). */
	private _filetreeCollapsed = false;
	/** Main window rectangle from the last run (null = never saved / first launch). */
	private _windowBounds: WindowBounds | null = null;
	/** Main window page zoom factor from the last run (menu ⌘+/⌘-/⌘0). */
	private _zoomFactor = 1;
	/** Permission mode new tabs start with (Settings → Permissions). */
	private _defaultPermissionMode: PermissionMode = "bypass";
	/** npm/git install-tool locations (auto-detect on PATH, or a manual binary path). */
	private _packageTools: PackageToolsSettingsDTO = DEFAULT_PACKAGE_TOOLS;
	/** Sessions pinned to the top of the history list, oldest pin first. */
	private _pinnedSessions: string[] = [];
	/**
	 * Prompts sent from any tab, oldest first — the blank session pane's ↑/↓
	 * recall list. A tab's own history comes from its transcript; the startup
	 * card has no transcript yet, so it reads this instead.
	 */
	private _recentPrompts: string[] = [];
	/**
	 * Language dictation listens in: a locale id (`zh-CN`) or `auto`. `auto` asks
	 * the OS — see `localeArg()` in dictation.ts for why that is not the app
	 * locale any more.
	 */
	private _dictationLocale = "auto";
	/**
	 * UI language preference: "system" (follow the OS, the default) or a pinned
	 * locale id. Stored as `desktopLanguage`; the resolved locale is what the app
	 * actually speaks, see `main/locale.ts`.
	 */
	private _language: AppLanguage = "system";
	/**
	 * Remote (LAN collaboration) settings. The server is on by default — it
	 * exposes nothing without a granted token — and the ports are the fixed
	 * high numbers the protocol documents (TCP API, UDP discovery beacon).
	 */
	private _remoteEnabled = true;
	private _remoteName = "";
	private _remotePort = DEFAULT_REMOTE_PORT;
	private _remoteDiscoverPort = DEFAULT_REMOTE_DISCOVER_PORT;

	// Setters mark dirty; save() persists only the touched fields (per store)
	// and clears the flags. load() writes the caches directly, so a fresh read
	// is never re-persisted.
	private dirty = { theme: false, editor: false, sidebarWidth: false, filetreeWidth: false, sidebarCollapsed: false, filetreeCollapsed: false, windowBounds: false, zoomFactor: false, defaultPermissionMode: false, packageTools: false, pinnedSessions: false, recentPrompts: false, dictationLocale: false, language: false, remoteEnabled: false, remoteName: false, remotePort: false, remoteDiscoverPort: false };
	private editorManager: SettingsManager | null = null;

	get theme(): ThemeMode {
		return this._theme;
	}

	get language(): AppLanguage {
		return this._language;
	}
	set language(value: AppLanguage) {
		if (value !== this._language) {
			this._language = value;
			this.dirty.language = true;
		}
	}

	get remoteEnabled(): boolean {
		return this._remoteEnabled;
	}
	set remoteEnabled(value: boolean) {
		if (value !== this._remoteEnabled) {
			this._remoteEnabled = value;
			this.dirty.remoteEnabled = true;
		}
	}

	/** Advertised device name; empty means "ask the OS" (see remote/service.ts). */
	get remoteName(): string {
		return this._remoteName;
	}
	set remoteName(value: string) {
		if (value !== this._remoteName) {
			this._remoteName = value;
			this.dirty.remoteName = true;
		}
	}

	/**
	 * One write for the Remote pane: the keys it can change arrive together, and
	 * each setter marks only what actually moved.
	 */
	applyRemoteSettings(patch: { enabled?: boolean; name?: string; port?: number; discoverPort?: number }): void {
		if (patch.enabled !== undefined) this.remoteEnabled = patch.enabled;
		if (patch.name !== undefined) this.remoteName = patch.name;
		if (patch.port !== undefined) this.remotePort = patch.port;
		if (patch.discoverPort !== undefined) this.remoteDiscoverPort = patch.discoverPort;
	}

	get remotePort(): number {
		return this._remotePort;
	}
	set remotePort(value: number) {
		if (value !== this._remotePort) {
			this._remotePort = value;
			this.dirty.remotePort = true;
		}
	}

	get remoteDiscoverPort(): number {
		return this._remoteDiscoverPort;
	}
	set remoteDiscoverPort(value: number) {
		if (value !== this._remoteDiscoverPort) {
			this._remoteDiscoverPort = value;
			this.dirty.remoteDiscoverPort = true;
		}
	}
	set theme(value: ThemeMode) {
		if (value !== this._theme) {
			this._theme = value;
			this.dirty.theme = true;
		}
	}

	get editor(): string {
		return this._editor;
	}
	set editor(value: string) {
		if (value !== this._editor) {
			this._editor = value;
			this.dirty.editor = true;
		}
	}

	get sidebarWidth(): number {
		return this._sidebarWidth;
	}
	set sidebarWidth(value: number) {
		if (value !== this._sidebarWidth) {
			this._sidebarWidth = value;
			this.dirty.sidebarWidth = true;
		}
	}

	get filetreeWidth(): number {
		return this._filetreeWidth;
	}
	set filetreeWidth(value: number) {
		if (value !== this._filetreeWidth) {
			this._filetreeWidth = value;
			this.dirty.filetreeWidth = true;
		}
	}

	get sidebarCollapsed(): boolean {
		return this._sidebarCollapsed;
	}
	set sidebarCollapsed(value: boolean) {
		if (value !== this._sidebarCollapsed) {
			this._sidebarCollapsed = value;
			this.dirty.sidebarCollapsed = true;
		}
	}

	get filetreeCollapsed(): boolean {
		return this._filetreeCollapsed;
	}
	set filetreeCollapsed(value: boolean) {
		if (value !== this._filetreeCollapsed) {
			this._filetreeCollapsed = value;
			this.dirty.filetreeCollapsed = true;
		}
	}

	get windowBounds(): WindowBounds | null {
		return this._windowBounds;
	}
	/** Deep-compared so the debounced window snapshot never re-dirties the same rect. */
	set windowBounds(value: WindowBounds | null) {
		const prev = this._windowBounds;
		const same = (value === null && prev === null) || (!!value && !!prev && value.x === prev.x && value.y === prev.y && value.width === prev.width && value.height === prev.height && value.maximized === prev.maximized);
		if (same) return;
		this._windowBounds = value;
		this.dirty.windowBounds = true;
	}

	get zoomFactor(): number {
		return this._zoomFactor;
	}
	set zoomFactor(value: number) {
		const clamped = asZoomFactor(value);
		if (clamped === undefined || clamped === this._zoomFactor) return;
		this._zoomFactor = clamped;
		this.dirty.zoomFactor = true;
	}

	get defaultPermissionMode(): PermissionMode {
		return this._defaultPermissionMode;
	}
	set defaultPermissionMode(value: PermissionMode) {
		if (value !== this._defaultPermissionMode) {
			this._defaultPermissionMode = value;
			this.dirty.defaultPermissionMode = true;
		}
	}

	get pinnedSessions(): string[] {
		return this._pinnedSessions;
	}
	set pinnedSessions(value: string[]) {
		const next = asStringList(value) ?? [];
		if (next.length === this._pinnedSessions.length && next.every((id, i) => id === this._pinnedSessions[i])) return;
		this._pinnedSessions = next;
		this.dirty.pinnedSessions = true;
	}

	get recentPrompts(): string[] {
		return this._recentPrompts;
	}
	set recentPrompts(value: string[]) {
		const next = (asStringList(value) ?? []).slice(-RECENT_PROMPTS_CAP);
		if (next.length === this._recentPrompts.length && next.every((p, i) => p === this._recentPrompts[i])) return;
		this._recentPrompts = next;
		this.dirty.recentPrompts = true;
	}

	/**
	 * Remember a sent prompt for the blank pane's recall list: appended at the
	 * end (newest), a repeat of the newest is a no-op, and the list is capped so
	 * the settings file cannot grow without bound.
	 */
	recordPrompt(text: string): void {
		const prompt = text.trim();
		if (prompt === "") return;
		if (this._recentPrompts[this._recentPrompts.length - 1] === prompt) return;
		this.recentPrompts = [...this._recentPrompts, prompt];
	}

	get dictationLocale(): string {
		return this._dictationLocale;
	}
	set dictationLocale(value: string) {
		const next = value.trim() || "auto";
		if (next !== this._dictationLocale) {
			this._dictationLocale = next;
			this.dirty.dictationLocale = true;
		}
	}

	get packageTools(): PackageToolsSettingsDTO {
		return this._packageTools;
	}
	/** Merge a per-tool patch (validated by the IPC layer); marks dirty when changed. */
	set packageTools(patch: Partial<PackageToolsSettingsDTO>) {
		const next: PackageToolsSettingsDTO = { ...this._packageTools };
		for (const tool of ["npm", "git"] as const) {
			const setting = patch[tool];
			if (!setting) continue;
			const normalized: PackageToolSettingDTO = {
				mode: setting.mode === "manual" ? "manual" : "auto",
				path: setting.mode === "manual" ? setting.path.trim() : "",
			};
			if (normalized.mode !== next[tool].mode || normalized.path !== next[tool].path) {
				next[tool] = normalized;
				this.dirty.packageTools = true;
			}
		}
		this._packageTools = next;
	}

	/**
	 * Shared SettingsManager over the base agent dir: the desktop never sets
	 * PI_CODING_AGENT_DIR, so getAgentDir() is ~/.pi/agent, and the SDK's
	 * layered factory only engages on hub profile dirs. projectTrusted:false —
	 * an app-setting read must never prompt or load project-scoped files.
	 */
	private editors(): SettingsManager {
		if (!this.editorManager) {
			this.editorManager = sdk.SettingsManager.create(process.cwd(), getAgentDir(), { projectTrusted: false });
		}
		return this.editorManager;
	}

	load(): void {
		this.migratePiPlusBlock();
		const block = readRoamSettings();
		this._theme = asTheme(block.desktopTheme) ?? this._theme;
		this._sidebarWidth = asWidth(block.sidebarWidth) ?? this._sidebarWidth;
		this._filetreeWidth = asWidth(block.filetreeWidth) ?? this._filetreeWidth;
		this._sidebarCollapsed = asBool(block.sidebarCollapsed) ?? this._sidebarCollapsed;
		this._filetreeCollapsed = asBool(block.filetreeCollapsed) ?? this._filetreeCollapsed;
		this._windowBounds = asWindowBounds(block.windowBounds) ?? this._windowBounds;
		this._zoomFactor = asZoomFactor(block.zoomFactor) ?? this._zoomFactor;
		this._defaultPermissionMode = asPermissionMode(block.defaultPermissionMode) ?? this._defaultPermissionMode;
		this._packageTools = asPackageTools(block.packageTools) ?? this._packageTools;
		this._pinnedSessions = asStringList(block.pinnedSessions) ?? this._pinnedSessions;
		this._recentPrompts = (asStringList(block.recentPrompts) ?? this._recentPrompts).slice(-RECENT_PROMPTS_CAP);
		this._dictationLocale = asNonEmptyString(block.dictationLocale) ?? this._dictationLocale;
		this._language = isAppLanguage(block.desktopLanguage) ? block.desktopLanguage : this._language;
		this._remoteEnabled = asBool(block.remoteEnabled) ?? this._remoteEnabled;
		this._remoteName = typeof block.remoteName === "string" ? block.remoteName.trim() : this._remoteName;
		this._remotePort = asPort(block.remotePort) ?? this._remotePort;
		this._remoteDiscoverPort = asPort(block.remoteDiscoverPort) ?? this._remoteDiscoverPort;
		// Raw persisted value — no $VISUAL/$EDITOR fallback: the picker is the
		// only source, and openInEditor errors out when nothing is selected.
		this._editor = this.editors().getExternalEditorSetting() ?? "";
		this.migrateLegacyFile();
	}

	/** Persist dirty fields; rejects if the queued editor write failed. */
	async save(): Promise<void> {
		const patch: Record<string, unknown> = {};
		if (this.dirty.theme) patch.desktopTheme = this._theme;
		if (this.dirty.sidebarWidth) patch.sidebarWidth = this._sidebarWidth;
		if (this.dirty.filetreeWidth) patch.filetreeWidth = this._filetreeWidth;
		if (this.dirty.sidebarCollapsed) patch.sidebarCollapsed = this._sidebarCollapsed;
		if (this.dirty.filetreeCollapsed) patch.filetreeCollapsed = this._filetreeCollapsed;
		if (this.dirty.windowBounds) patch.windowBounds = this._windowBounds;
		if (this.dirty.zoomFactor) patch.zoomFactor = this._zoomFactor;
		if (this.dirty.defaultPermissionMode) patch.defaultPermissionMode = this._defaultPermissionMode;
		if (this.dirty.packageTools) patch.packageTools = this._packageTools;
		if (this.dirty.pinnedSessions) patch.pinnedSessions = this._pinnedSessions;
		if (this.dirty.recentPrompts) patch.recentPrompts = this._recentPrompts;
		if (this.dirty.dictationLocale) patch.dictationLocale = this._dictationLocale;
		if (this.dirty.language) patch.desktopLanguage = this._language;
		if (this.dirty.remoteEnabled) patch.remoteEnabled = this._remoteEnabled;
		if (this.dirty.remoteName) patch.remoteName = this._remoteName;
		if (this.dirty.remotePort) patch.remotePort = this._remotePort;
		if (this.dirty.remoteDiscoverPort) patch.remoteDiscoverPort = this._remoteDiscoverPort;
		if (Object.keys(patch).length > 0) {
			// Sync + locked merge in the SDK store; a throw keeps the flags dirty
			// so the next save retries.
			updateRoamSettings(patch);
			this.dirty.theme = false;
			this.dirty.sidebarWidth = false;
			this.dirty.filetreeWidth = false;
			this.dirty.sidebarCollapsed = false;
			this.dirty.filetreeCollapsed = false;
			this.dirty.windowBounds = false;
			this.dirty.zoomFactor = false;
			this.dirty.defaultPermissionMode = false;
			this.dirty.packageTools = false;
			this.dirty.pinnedSessions = false;
			this.dirty.recentPrompts = false;
			this.dirty.dictationLocale = false;
			this.dirty.language = false;
			this.dirty.remoteEnabled = false;
			this.dirty.remoteName = false;
			this.dirty.remotePort = false;
			this.dirty.remoteDiscoverPort = false;
		}
		if (this.dirty.editor) {
			this.dirty.editor = false;
			const manager = this.editors();
			const command = this._editor.trim();
			manager.setExternalEditorCommand(command === "" ? undefined : command);
			await manager.flush();
			const errors = manager.drainErrors();
			if (errors.length > 0) {
				throw new Error(`Failed to persist the editor setting: ${errors.map((e) => e.error.message ?? String(e.error)).join("; ")}`);
			}
		}
	}

	/**
	 * One-time rename of the SDK's settings block: pre-rename builds persisted
	 * the desktop chrome keys under `piPlus`, the roam SDK reads `roam`.
	 * Existing `roam` keys win on conflict; the old block is removed once its
	 * content is merged. Raw file access because the SDK only exposes the
	 * `roam` block — failure leaves the file untouched for the next start.
	 */
	private migratePiPlusBlock(): void {
		const filePath = path.join(getAgentDir(), "settings.json");
		let doc: Record<string, unknown>;
		try {
			doc = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
		} catch {
			return; // absent (fresh install) or unreadable (nothing safe to do)
		}
		const legacy = doc.piPlus;
		if (typeof legacy !== "object" || legacy === null || Array.isArray(legacy)) return;
		const roam = typeof doc.roam === "object" && doc.roam !== null && !Array.isArray(doc.roam) ? (doc.roam as Record<string, unknown>) : {};
		for (const [key, value] of Object.entries(legacy as Record<string, unknown>)) {
			if (!(key in roam)) roam[key] = value;
		}
		if (Object.keys(roam).length > 0) doc.roam = roam;
		delete doc.piPlus;
		try {
			const tmp = `${filePath}.${process.pid}.migrate.tmp`;
			fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf-8");
			fs.renameSync(tmp, filePath);
		} catch (err) {
			console.warn("[settings] could not migrate the piPlus settings block to roam", err);
		}
	}

	/**
	 * One-time import of the old userData/settings.json. SDK values win on
	 * conflict; the legacy file is renamed .migrated once its content is on
	 * disk. The editor part goes through the SettingsManager queue (async), so
	 * on a fresh install that still has legacy data the rename lands a moment
	 * after startup — a failure keeps the file for the next start instead of
	 * losing the value silently.
	 */
	private migrateLegacyFile(): void {
		const filePath = path.join(app.getPath("userData"), "settings.json");
		let legacy: LegacySettingsFile;
		try {
			legacy = JSON.parse(fs.readFileSync(filePath, "utf-8")) as LegacySettingsFile;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				console.warn("[settings] legacy settings.json is unreadable; leaving it in place", err);
			}
			return; // absent (normal) or corrupt (nothing worth migrating)
		}
		const block = readRoamSettings();
		const patch: Record<string, unknown> = {};
		const legacyTheme = asTheme(legacy.theme);
		if (legacyTheme !== undefined && asTheme(block.desktopTheme) === undefined) patch.desktopTheme = legacyTheme;
		const legacyWidth = asWidth(legacy.sidebarWidth);
		if (legacyWidth !== undefined && asWidth(block.sidebarWidth) === undefined) patch.sidebarWidth = legacyWidth;
		const legacyFiletreeWidth = asWidth(legacy.filetreeWidth);
		if (legacyFiletreeWidth !== undefined && asWidth(block.filetreeWidth) === undefined) patch.filetreeWidth = legacyFiletreeWidth;
		const legacySidebarCollapsed = asBool(legacy.sidebarCollapsed);
		if (legacySidebarCollapsed !== undefined && asBool(block.sidebarCollapsed) === undefined) patch.sidebarCollapsed = legacySidebarCollapsed;
		const legacyFiletreeCollapsed = asBool(legacy.filetreeCollapsed);
		if (legacyFiletreeCollapsed !== undefined && asBool(block.filetreeCollapsed) === undefined) patch.filetreeCollapsed = legacyFiletreeCollapsed;
		const legacyMode = asPermissionMode(legacy.defaultPermissionMode);
		if (legacyMode !== undefined && asPermissionMode(block.defaultPermissionMode) === undefined) patch.defaultPermissionMode = legacyMode;
		if (Object.keys(patch).length > 0) {
			updateRoamSettings(patch);
			this._theme = patch.desktopTheme as ThemeMode ?? this._theme;
			this._sidebarWidth = patch.sidebarWidth as number ?? this._sidebarWidth;
			this._filetreeWidth = patch.filetreeWidth as number ?? this._filetreeWidth;
			this._sidebarCollapsed = patch.sidebarCollapsed as boolean ?? this._sidebarCollapsed;
			this._filetreeCollapsed = patch.filetreeCollapsed as boolean ?? this._filetreeCollapsed;
			this._defaultPermissionMode = patch.defaultPermissionMode as PermissionMode ?? this._defaultPermissionMode;
		}
		const manager = this.editors();
		const legacyEditor = typeof legacy.editor === "string" ? legacy.editor.trim() : "";
		if (legacyEditor !== "" && manager.getExternalEditorSetting() === undefined) {
			this._editor = legacyEditor;
			manager.setExternalEditorCommand(legacyEditor);
			void manager
				.flush()
				.then(() => {
					const errors = manager.drainErrors();
					if (errors.length > 0) throw new Error(errors.map((e) => e.error.message ?? String(e.error)).join("; "));
					this.retireLegacyFile(filePath);
				})
				.catch((err) => console.warn("[settings] editor migration write failed; legacy settings.json kept for the next start", err));
			return;
		}
		this.retireLegacyFile(filePath);
	}

	private retireLegacyFile(filePath: string): void {
		try {
			fs.renameSync(filePath, `${filePath}.migrated`);
		} catch (err) {
			console.warn("[settings] could not retire the legacy settings.json", err);
		}
	}
}
