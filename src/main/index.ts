/**
 * Main process entry: window creation, IPC wiring, menu, lifecycle.
 * All SDK sessions live here (SessionHost); the renderer only sees DTOs.
 */

import { existsSync, statSync } from "node:fs";
import { mkdir, copyFile, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, shell } from "electron";
import type { MenuItemConstructorOptions, SaveDialogOptions } from "electron";
import { isImagePath } from "../shared/attachments.ts";
import { t } from "../shared/i18n/index.ts";
import { isAppLanguage } from "../shared/i18n/locales.ts";
import { IPC, type CommandDTO, type CompactionPatch, type DirEntryDTO, type ListDirResultDTO, type McpPatchScopeDTO, type McpTargetDTO, type OpenSessionAckDTO, type PackageLogEntryDTO, type PackageToolsSettingsDTO, type PermissionMode, type ProfileDTO, type SessionExportResultDTO, type SessionImportResultDTO, type TabKind, type ThemeMode } from "../shared/ipc-types.ts";
import { LoginBridge } from "./auth-bridge.ts";
import { openInNewTab } from "./browser-link.ts";
import { DialogBridge } from "./dialogs.ts";
import { attachDictation, openDictationSettings } from "./dictation.ts";
import { EXTRA_BIN_DIRS, listAvailableEditors, openInEditor } from "./editor.ts";
import { applyAppLanguage, currentLocale, resolveAppLocale } from "./locale.ts";
import { buildApplicationMenu, setFileTreeMenuEnabled } from "./menu.ts";
import { McpStore } from "./mcp.ts";
import { PanelStore } from "./panels.ts";
import type { PanelApplyRequestDTO } from "../shared/panels.ts";
import { ProfileStore } from "./profiles.ts";
import { RemoteService } from "./remote/service.ts";
import { PackageStore } from "./packages.ts";
import { AppSettings } from "./settings.ts";
import { SessionHost } from "./session-host.ts";
import { listStartupCommands } from "./startup-commands.ts";
import { attachWindowState, resolveWindowRect } from "./window-state.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Extensions that shell out to node-style scripts via `process.execPath`
// (e.g. pi-browser-use spawning its chrome-devtools-mcp server) assume the
// host process is a plain node binary. Under Electron, execPath is the GUI
// binary and such spawns boot a full app instance (Dock icon flash + the
// child dies when the expected stdio protocol never speaks). Those packages
// honor PI_BROWSER_USE_NODE to override the executable, so point it at a real
// node binary. Probe the well-known bin dirs: Dock-launched apps get a
// minimal PATH, so a PATH-only lookup under-detects (same rationale as
// EXTRA_BIN_DIRS in editor.ts).
if (typeof process.versions.electron === "string" && !process.env.PI_BROWSER_USE_NODE) {
	for (const dir of [...EXTRA_BIN_DIRS, "/bin"]) {
		const candidate = path.join(dir, "node");
		if (existsSync(candidate)) {
			process.env.PI_BROWSER_USE_NODE = candidate;
			break;
		}
	}
}

// Keys mirror IMAGE_EXTENSIONS in shared/attachments.ts (isImagePath gate above).
const MAX_PREVIEW_IMAGE_BYTES = 10 * 1024 * 1024;
// Dropped/pasted payloads without a filesystem path are persisted before they
// can join the path-reference attachment pipeline; keep the inbox generous but
// bounded so a misdropped video can't fill the disk.
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_LIST_DIR_ENTRIES = 60;
const IMAGE_MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	avif: "image/avif",
};

// The SDK performs a version check meant for the CLI; skip it in the desktop host.
process.env.PI_SKIP_VERSION_CHECK = "1";

// @roam-agent/roam-sdk and its bundled deps target Node >= 22.19; Electron <= 38 ships
// Node 22.18 and would fail at runtime inside the SDK or pi-hub-style code.
{
	const [major, minor] = process.versions.node.split(".").map(Number);
	if (major !== undefined && minor !== undefined && (major < 22 || (major === 22 && minor < 19))) {
		// No i18n here on purpose: this runs before the locale is known (it gates
		// whether the app can run at all), so the message is spoken in English.
		dialog.showErrorBox("roam-desktop", `This app requires Electron with Node.js >= 22.19 ( Electron >= 39 ); found Node ${process.versions.node}.`);
		app.exit(1);
	}
}

const profileStore = new ProfileStore();
const settings = new AppSettings();
settings.load();
nativeTheme.themeSource = settings.theme;

// A GUI launch (Finder/Dock) inherits a minimal PATH that excludes the CLI
// install dirs, which breaks SDK child spawns (npm/git/npx run by the package
// maintenance APIs). Prepend the well-known bin dirs that are missing — same
// rationale as EXTRA_BIN_DIRS in editor.ts, but process-wide.
{
	const sep = process.platform === "win32" ? ";" : ":";
	const dirs = (process.env.PATH ?? "").split(sep).filter(Boolean);
	for (const dir of [...EXTRA_BIN_DIRS].reverse()) if (!dirs.includes(dir)) dirs.unshift(dir);
	process.env.PATH = dirs.join(sep);
}

// Single main window: one WebContents serves every tab, keyed by tabId.
// The Settings window is a separate top-level window.
let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
/** About window (app menu → About Roam); version info only, no IPC. */
let aboutWindow: BrowserWindow | null = null;

// Sub windows are modal to the main window: while any of them is open the
// main window must not become the key window — a click on it, a Dock/⌘Tab
// activation, or any code path calling mainWindow.focus() bounces back to
// the sub window. `lastFocusedSub` remembers which sub window held focus
// most recently so the bounce returns to the right one.
let lastFocusedSub: BrowserWindow | null = null;

/** The sub window focus/close should return to: the last-focused one, else any live one. */
function activeSubWindow(): BrowserWindow | undefined {
	return [lastFocusedSub, settingsWindow, aboutWindow].find(
		(w): w is BrowserWindow => !!w && !w.isDestroyed(),
	);
}

function focusSubWindow(sub: BrowserWindow): void {
	if (sub.isMinimized()) sub.restore();
	sub.focus();
}

app.on("browser-window-focus", (_event, win) => {
	if (win === settingsWindow || win === aboutWindow) {
		lastFocusedSub = win;
		return;
	}
	if (win !== mainWindow || !mainWindow || mainWindow.isDestroyed()) return;
	const sub = activeSubWindow();
	if (sub) focusSubWindow(sub);
});

// @roam-agent/roam-sdk's own version, for the About form. The package exports its
// package.json subpath; the desktop version comes from app.getVersion().
const sdkVersion = (() => {
	try {
		return (createRequire(import.meta.url)("@roam-agent/roam-sdk/package.json") as { version?: string }).version ?? "unknown";
	} catch {
		return "unknown";
	}
})();

// App icon: dist/assets (dev / plain build) or Resources/assets (packaged .app).
function appIcon(): Electron.NativeImage | undefined {
	const candidates = [
		path.join(process.resourcesPath ?? "", "assets/icon.png"),
		path.join(__dirname, "assets/icon.png"),
	];
	for (const p of candidates) {
		if (existsSync(p)) return nativeImage.createFromPath(p);
	}
	return undefined;
}

function webContentsForTab(_tabId: string) {
	return mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined;
}

// TUI panels arrive as plain notices (`ctx.ui.notify`) or as `ctx.ui.select`
// pickers; the store recognises both, pushes the matching inline card into the
// tab's transcript (a form, a status list, or a picker) instead of a fleeting
// toast / modal, and owns whatever the card does — write-back, or answering the
// waiting command.
const panelStore: PanelStore = new PanelStore({
	send: (tabId, channel, payload) => webContentsForTab(tabId)?.send(channel, payload),
	cwdFor: (tabId) => sessionHost.cwdFor(tabId),
});

const dialogBridge: DialogBridge = new DialogBridge(
	webContentsForTab,
	(tabId, message) => panelStore.interceptNotify(tabId, message),
	(tabId, title, options) => panelStore.promptSelect(tabId, title, options),
	(tabId, plan) => panelStore.promptPlanReview(tabId, plan),
);
const sessionHost: SessionHost = new SessionHost(webContentsForTab, dialogBridge, profileStore, () => settings.defaultPermissionMode, {
	// Sidebar listing cache: the last finished sweep, so launch and every
	// focus refresh paint immediately instead of parsing the whole store.
	cacheFile: path.join(app.getPath("userData"), "session-list-cache.json"),
	// Sweeps report rows as they parse (partial, then final) — push them to the
	// window so the very first sweep fills the list progressively.
	publish: (rows, final) => {
		if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.push.sessionsRows, rows, final);
	},
	// Search sweeps stream their matches the same way: the first hits land in a
	// few hundred ms and the list keeps filling while the sweep finishes.
	publishSearch: (query, rows, final) => {
		if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.push.sessionsSearch, query, rows, final);
	},
});

// Remote (LAN). One object owns the beacon, the token server and this
// machine's control of peers. It starts with the app so a device holding a
// token can reconnect after a restart — but nothing it serves answers without
// that token, and the master switch takes it all down again.
const remoteService = new RemoteService({
	host: sessionHost,
	version: app.getVersion(),
	send: (channel, payload) => {
		if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
	},
	settings: () => ({
		remoteEnabled: settings.remoteEnabled,
		remoteName: settings.remoteName,
		remotePort: settings.remotePort,
		remoteDiscoverPort: settings.remoteDiscoverPort,
	}),
	applySettings: (patch) => settings.applyRemoteSettings(patch),
	saveSettings: () => void settings.save(),
	log: (line) => console.warn(`[main] ${line}`),
});

// Provider-login prompts are driven by the Settings window (login is only
// started from the profile form there).
const loginBridge = new LoginBridge(
	() => (settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow.webContents : undefined),
	profileStore,
);

// Package operations (Settings → Packages pane) record every SDK progress
// event and host notice in the store's bounded activity log, which is reset
// when an operation starts; changes are pushed to every window (only the
// Packages window consumes them — the log survives the window closing).
const packageStore = new PackageStore(
	(entry) => {
		for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.packagesLog, entry);
	},
	() => {
		for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.packagesLogClear);
	},
);
// MCP server maintenance (Settings → MCP pane). The store is stateless apart
// from its write queue: reads always re-resolve the target's two config files.
const mcpStore = new McpStore((profile) => profileStore.resolveAgentDir(profile ?? null).agentDir);
/** One recognizer for the whole app: there is one microphone. */
const dictation = attachDictation(() => settings.dictationLocale);
// A successful package install/remove/update only affects sessions created
// afterwards (extensions load/bind at session creation), so the main window
// (which owns the tabs) is notified and offers to restart its open sessions.
// With tabs present the window is surfaced so the confirm dialog is seen —
// but never while the user is working in a sub window (Settings/Packages):
// the operation just finished *there*, and yanking the main window forward
// would steal the focus mid-task. The restart offer waits for the next visit.
packageStore.onChanged = () => {
	for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.packagesChanged);
	if (sessionHost.tabCount > 0 && mainWindow && !mainWindow.isDestroyed()) {
		const subWindowFocused = BrowserWindow.getAllWindows().some(
			(win) => win !== mainWindow && !win.isDestroyed() && win.isFocused(),
		);
		if (!subWindowFocused) {
			mainWindow.show();
			mainWindow.focus();
		}
	}
};

const webPreferences = {
	preload: path.join(__dirname, "preload.cjs"),
	contextIsolation: true,
	nodeIntegration: false,
	sandbox: true,
	webSecurity: true,
};

/**
 * Keep app windows inside the app: any http(s) navigation a link click still
 * manages to trigger (target=_blank popups, mid-anchored hrefs) goes to the
 * default browser instead of replacing the window's content.
 */
function guardNavigation(win: BrowserWindow): void {
	win.webContents.setWindowOpenHandler(({ url }) => {
		void openInNewTab(url).catch(() => {});
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", (e, url) => {
		if (url === win.webContents.getURL()) return;
		e.preventDefault();
		void openInNewTab(url).catch(() => {});
	});
}

/** Right-click menu, installed on every window: Copy for the current selection
 *  (plus the edit basics inside editable fields and Copy Link Address on
 *  anchors). No renderer handles contextmenu, so without this a right-click
 *  is a no-op. Editability is read from `isEditable`/canCut/canPaste — never
 *  canSelectAll, which Chromium reports true on read-only text too, and a
 *  document-wide Select All is never offered outside a field. Dev builds also
 *  get Inspect Element at the click point. */
function installContextMenu(win: BrowserWindow): void {
	win.webContents.on("context-menu", (_e, params) => {
		const items: MenuItemConstructorOptions[] = [];
		const { editFlags } = params;
		// Editability must NOT be inferred from canSelectAll — Chromium reports it
		// true on nearly every surface, which would put Cut/Paste/Select All on
		// read-only text (where Select All would grab the whole document).
		const editable = params.isEditable || editFlags.canCut || editFlags.canPaste;
		if (editable) {
			items.push(
				{ label: "Cut", role: "cut", enabled: editFlags.canCut },
				{ label: "Copy", role: "copy", enabled: editFlags.canCopy },
				{ label: "Paste", role: "paste", enabled: editFlags.canPaste },
				{ label: "Select All", role: "selectAll", enabled: editFlags.canSelectAll }
			);
		} else {
			if (params.selectionText.trim().length > 0) items.push({ label: "Copy", role: "copy" });
			if (params.linkURL) items.push({ label: "Copy Link Address", click: () => clipboard.writeText(params.linkURL) });
		}
		if (!app.isPackaged) {
			if (items.length > 0) items.push({ type: "separator" });
			items.push({ label: "Inspect Element", click: () => win.webContents.inspectElement(params.x, params.y) });
		}
		if (items.length === 0) return;
		Menu.buildFromTemplate(items).popup({ window: win });
	});
}

/**
 * Build (or rebuild) the native menu in the language the app is currently in.
 * Labels are read at build time (`menu.ts` calls `t()`), so a locale switch is
 * this call — nothing patches a live menu in place.
 */
function rebuildApplicationMenu(): void {
	buildApplicationMenu(
		() => openSettingsWindow(),
		// The standalone Packages window is gone: this menu row deep-links the
		// Extensions › Packages pane instead.
		() => openSettingsWindow("Packages"),
		() => openAboutWindow(),
		() => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined),
	);
}

function createWindow(): void {
	// Size/position/zoom from the last run (1280x840 / 100% on a first launch);
	// the rect is passed to the constructor so the window never visibly jumps.
	const rect = resolveWindowRect(settings.windowBounds, { width: 1280, height: 840 });
	mainWindow = new BrowserWindow({
		...rect,
		minWidth: 720,
		minHeight: 480,
		title: t("app.windowTitle"),
		icon: appIcon(),
		webPreferences: { ...webPreferences, zoomFactor: settings.zoomFactor },
	});
	attachWindowState(mainWindow, settings);
	if (settings.windowBounds?.maximized) mainWindow.maximize();
	guardNavigation(mainWindow);
	installContextMenu(mainWindow);
	// `lang` is on the URL so the renderer's first paint is already in the right
	// language — a window that loads, paints English and then swaps reads as a
	// flash of the wrong UI. Same query on all three documents.
	mainWindow.loadFile(path.join(__dirname, "renderer/index.html"), { query: { lang: currentLocale() } });
	// Modal again: the main window cannot be closed while a sub window is
	// open — the close attempt is refused and the sub window takes the focus
	// so the refusal is visible. App quit (⌘Q) is exempt via `quitting`:
	// teardown must never be blocked.
	mainWindow.on("close", (event) => {
		if (quitting) return;
		const sub = activeSubWindow();
		if (!sub) return;
		event.preventDefault();
		focusSubWindow(sub);
	});
	mainWindow.on("closed", () => {
		mainWindow = null;
	});
}

/**
 * Secondary windows (Settings/Packages) own no tab chrome, and on
 * Windows/Linux the application menu is attached per window — so they would
 * otherwise show File/View entries (New Chat, Close Tab, Search in Session…)
 * that only act on the main window's tabs. Drop the menu bar there and keep the
 * one chord it uniquely provided (⌘W/⌃W closes this window instead of a tab;
 * see the Close Tab routing in menu.ts). macOS keeps the single global menu.
 */
function stripWindowMenu(win: BrowserWindow): void {
	if (process.platform === "darwin") return;
	win.removeMenu();
	win.webContents.on("before-input-event", (e, input) => {
		if (input.type !== "keyDown" || input.alt) return;
		if (!input.control && !input.meta) return;
		if (input.key.toLowerCase() !== "w") return;
		e.preventDefault();
		win.close();
	});
}

/**
 * Settings window. `pane` names a nav entry the window opens on — "Packages"
 * for the Extensions › Packages pane that replaced the old standalone window.
 * An already-open window is *steered* to that pane over `settings:pane`
 * instead of reloading, so unsaved edits elsewhere in it survive.
 * `setup` is the launch-time onboarding flag: with no profile stored there is
 * nothing a session could run on, so the window opens Profiles *and* the create
 * form (the pane cannot draw a profile card that does not exist yet).
 */
function openSettingsWindow(pane = "", setup = false): void {
	if (settingsWindow && !settingsWindow.isDestroyed()) {
		settingsWindow.focus();
		if (pane) settingsWindow.webContents.send(IPC.push.settingsPane, pane);
		return;
	}
	settingsWindow = new BrowserWindow({
		width: 940,
		height: 760,
		minWidth: 720,
		minHeight: 480,
		title: t("app.settingsWindowTitle"),
		icon: appIcon(),
		webPreferences,
	});
	stripWindowMenu(settingsWindow);
	guardNavigation(settingsWindow);
	installContextMenu(settingsWindow);
	settingsWindow.loadFile(path.join(__dirname, "renderer/settings.html"), {
		query: { desktop: app.getVersion(), sdk: sdkVersion, lang: currentLocale(), ...(setup ? { setup: "profiles" } : {}) },
		hash: pane ? pane.toLowerCase() : undefined,
	});
	// A running install/remove/update owns npm/git children and the package
	// store's lock: closing the window would leave the user no way to see or
	// cancel it (and the app would carry on writing packages in the background).
	// Every close path funnels through this event — the menu's close role, ⌘W/
	// Ctrl+W (`stripWindowMenu` maps it to win.close()), and the traffic-light
	// button — so one guard covers them all. `quitting` (app teardown) is exempt.
	settingsWindow.on("close", (event) => {
		if (quitting || !packageStore.busy) return;
		event.preventDefault();
		// Logged like any other line, so the pane says why the window stayed put.
		packageStore.notice("An operation is still running — cancel it before closing this window.", "error");
	});
	settingsWindow.on("closed", () => {
		settingsWindow = null;
		// Login flows answer from this window; abort them rather than hang.
		loginBridge.cancelAll();
	});
}

/** About window (app menu → About Roam): the prototype's brand card, fed via the loadFile query. */
function openAboutWindow(): void {
	if (aboutWindow && !aboutWindow.isDestroyed()) {
		aboutWindow.focus();
		return;
	}
	aboutWindow = new BrowserWindow({
		width: 524,
		height: 470,
		resizable: false,
		maximizable: false,
		title: t("app.aboutWindowTitle"),
		icon: appIcon(),
		webPreferences,
	});
	stripWindowMenu(aboutWindow);
	guardNavigation(aboutWindow);
	installContextMenu(aboutWindow);
	aboutWindow.loadFile(path.join(__dirname, "renderer/about.html"), {
		query: {
			desktop: app.getVersion(),
			sdk: sdkVersion,
			electron: process.versions.electron ?? "",
			chrome: process.versions.chrome ?? "",
			node: process.versions.node,
			lang: currentLocale(),
		},
	});
	aboutWindow.on("closed", () => {
		aboutWindow = null;
	});
}

function broadcastProfilesChanged(): void {
	const data = profileStore.list();
	for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.profilesChanged, data);
}

// The menu is static now that profiles/theme live in the Settings panel;
// store changes only need a renderer broadcast.
profileStore.onChanged = broadcastProfilesChanged;

/**
 * One-segment directory listing rooted at `cwd`, prefix-filtered *before* the
 * cap so "keep typing to narrow" can surface entries beyond it. Typed traversal
 * ("@../") is honored: the resolved dir may sit outside `cwd`, and relBase then
 * carries the ".." segments back to the caller. A type-ahead UI treats
 * vanished/locked dirs as "no suggestions", so errors resolve to an empty
 * listing. Shared by the tab-scoped @-menu (`listDir`) and the startup card,
 * which has no session yet and passes its own folder as `cwd` (`listDirAt`).
 */
async function listDirIn(cwd: string, subpath: string, prefixRaw?: string): Promise<ListDirResultDTO> {
	const empty: ListDirResultDTO = { entries: [], truncated: false };
	if (typeof cwd !== "string" || !cwd) return empty;
	const rawSubpath = typeof subpath === "string" ? subpath : "";
	// "~" is the home directory, not a folder named "~": "@~" and "@~/x" browse from
	// there, like the TUI's @-mention does.
	const tilde = rawSubpath === "~" || rawSubpath.startsWith("~/");
	const base = tilde ? homedir() : cwd;
	const resolved = tilde ? path.normalize(`${base}${rawSubpath.slice(1)}`) : path.resolve(cwd, rawSubpath);
	let relBase: string;
	try {
		// A tilde listing keeps "~" in its paths so the composer splices them straight back
		// into the token ("@~/Documents"); cwd listings stay cwd-relative ("../sibling").
		// An absolute subpath ("/cd /Users/…") keeps its absolute form — a relative
		// path back to the cwd would splice nonsense into the draft.
		const absolute = !tilde && path.isAbsolute(rawSubpath);
		const rel = absolute
			? resolved.split(path.sep).join("/")
			: path.relative(base, resolved).split(path.sep).join("/");
		relBase = !tilde ? rel : rel ? `~/${rel}` : "~";
		const dirents = await readdir(resolved, { withFileTypes: true });
		const prefix = (typeof prefixRaw === "string" ? prefixRaw : "").toLowerCase();
		// Directory prefix for every entry's relPath: empty for the cwd root, "/" at
		// a filesystem root (so "@/" splices back as "@/Applications", not the
		// cwd-relative "@Applications"), otherwise the cleaned base plus one "/".
		const relPrefix = relBase === "/" ? "/" : relBase ? `${relBase.replace(/\/$/, "")}/` : "";
		// Dotfiles stay hidden unless the user is explicitly typing them.
		const wantHidden = prefix.startsWith(".");
		const entries: DirEntryDTO[] = [];
		for (const dirent of dirents) {
			if (!wantHidden && dirent.name.startsWith(".")) continue;
			if (prefix && !dirent.name.toLowerCase().startsWith(prefix)) continue;
			let isDir = dirent.isDirectory();
			if (!isDir && !dirent.isFile()) {
				// Symlinks resolve to their target (a linked dir stays browsable);
				// broken links and sockets/fifos/devices are skipped.
				try {
					const target = await stat(path.join(resolved, dirent.name));
					isDir = target.isDirectory();
					if (!isDir && !target.isFile()) continue;
				} catch {
					continue;
				}
			}
			entries.push({
				name: dirent.name,
				// relPrefix already carries the separator (see above).
				relPath: `${relPrefix}${dirent.name}`,
				absPath: path.join(resolved, dirent.name),
				isDir,
			});
		}
		entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.isDir ? -1 : 1));
		const truncated = entries.length > MAX_LIST_DIR_ENTRIES;
		const visible = truncated ? entries.slice(0, MAX_LIST_DIR_ENTRIES) : entries;
		return { entries: visible, truncated };
	} catch {
		return empty; // not a dir / permission / deleted mid-typing
	}
}

function registerIpc(): void {
	// ---- remote (LAN collaboration) ----
	// The pane and the sidebar paint one snapshot, so every mutation answers
	// with the state it produced rather than an ack the renderer must re-read.
	ipcMain.handle(IPC.invoke.remoteState, () => remoteService.state());
	ipcMain.handle(IPC.invoke.remoteSetEnabled, (_e, enabled: boolean) => remoteService.setEnabled(enabled));
	ipcMain.handle(IPC.invoke.remoteSetName, (_e, name: string) => remoteService.setName(name));
	ipcMain.handle(IPC.invoke.remoteSetPorts, (_e, port: number, discoverPort: number) => remoteService.setPorts(port, discoverPort));
	ipcMain.handle(IPC.invoke.remoteRescan, () => remoteService.rescan());
	ipcMain.handle(IPC.invoke.remoteAnswerPairing, (_e, pairingId: string, answer: "once" | "remember" | "deny" | "block") => remoteService.answerPairing(pairingId, answer));
	ipcMain.handle(IPC.invoke.remoteRevoke, (_e, deviceId: string) => remoteService.revoke(deviceId));
	ipcMain.handle(IPC.invoke.remoteRevokeAll, () => remoteService.revokeAll());
	ipcMain.handle(IPC.invoke.remoteUnblock, (_e, deviceId: string) => remoteService.unblock(deviceId));
	ipcMain.handle(IPC.invoke.remotePair, (_e, deviceId: string) => remoteService.pair(deviceId));
	ipcMain.handle(IPC.invoke.remoteForgetDevice, (_e, deviceId: string) => remoteService.forgetDevice(deviceId));
	ipcMain.handle(IPC.invoke.remoteRefreshTabs, (_e, deviceId: string) => remoteService.refreshTabs(deviceId));
	// A remote tab is renderer-only: attach replays the far branch and opens the
	// event stream under this window's tab id, but no SessionHost tab appears.
	ipcMain.handle(IPC.invoke.remoteAttach, (_e, tabId: string, deviceId: string, remoteTabId: string) => remoteService.attach(tabId, deviceId, remoteTabId));
	ipcMain.handle(IPC.invoke.remoteDetach, (_e, tabId: string) => remoteService.detach(tabId));
	ipcMain.handle(IPC.invoke.remotePrompt, (_e, tabId: string, text: string) => remoteService.promptTab(tabId, text));
	ipcMain.handle(IPC.invoke.remoteAbort, (_e, tabId: string) => remoteService.abortTab(tabId));
	ipcMain.handle(IPC.invoke.remotePromptDevice, (_e, deviceId: string, text: string) => remoteService.promptDevice(deviceId, text));
	// Profile mutations refresh the native menu + broadcast via profileStore.onChanged.
	ipcMain.handle(IPC.invoke.panelApply, (_e, tabId: string, request: PanelApplyRequestDTO) => panelStore.apply(tabId, request));
	ipcMain.handle(IPC.invoke.createTab, (_e, opts: { cwd?: string; profileName?: string | null; kind?: TabKind }) => sessionHost.createTab(opts));
	ipcMain.handle(IPC.invoke.ensureSession, (_e, tabId: string, resumePath?: string, opts?: { mode?: "fork" | "relocate" }) => sessionHost.ensureSession(tabId, resumePath, opts));
	ipcMain.handle(IPC.invoke.prompt, (_e, tabId: string, text: string, attachments?: string[], mode?: "steer" | "followUp") => {
		// Every prompt a user sends — from a tab's composer or the blank pane's card
		// — joins the recall list the blank pane's ↑/↓ walks.
		settings.recordPrompt(text);
		void settings.save();
		return sessionHost.prompt(tabId, text, attachments, mode);
	});
	ipcMain.handle(IPC.invoke.abort, (_e, tabId: string) => sessionHost.abort(tabId));
	ipcMain.handle(IPC.invoke.runBash, (_e, tabId: string, requestId: string, command: string, excludeFromContext: boolean) => sessionHost.runBash(tabId, requestId, command, excludeFromContext));
	ipcMain.handle(IPC.invoke.abortBash, (_e, tabId: string) => sessionHost.abortBash(tabId));
	ipcMain.handle(IPC.invoke.closeTab, async (_e, tabId: string) => {
		try {
			return await sessionHost.closeTab(tabId);
		} finally {
			panelStore.forgetTab(tabId);
		}
	});
	ipcMain.handle(IPC.invoke.setTabProfile, (_e, tabId: string, profileName: string | null) => sessionHost.setProfile(tabId, profileName));
	ipcMain.handle(IPC.invoke.listSessions, () => sessionHost.listSessions());
	ipcMain.handle(IPC.invoke.searchSessions, (_e, query: string) => sessionHost.searchSessions(query));
	ipcMain.handle(IPC.invoke.deleteSession, (_e, path: string) => sessionHost.deleteSession(path));
	ipcMain.handle(IPC.invoke.setModel, (_e, tabId: string, modelRef: string) => sessionHost.setModel(tabId, modelRef));
	ipcMain.handle(IPC.invoke.setThinkingLevel, (_e, tabId: string, level: string) => sessionHost.setThinkingLevel(tabId, level));
	ipcMain.handle(IPC.invoke.compact, (_e, tabId: string, customInstructions?: string) => sessionHost.compact(tabId, customInstructions));
	ipcMain.handle(IPC.invoke.abortCompaction, (_e, tabId: string) => sessionHost.abortCompaction(tabId));
	ipcMain.handle(IPC.invoke.setAutoCompaction, (_e, tabId: string, enabled: boolean) => sessionHost.setAutoCompaction(tabId, enabled));
	ipcMain.handle(IPC.invoke.clone, (_e, tabId: string) => sessionHost.clone(tabId));
	ipcMain.handle(IPC.invoke.cd, (_e, tabId: string, dirPath: string) => sessionHost.cd(tabId, dirPath));
	ipcMain.handle(IPC.invoke.listForkTargets, (_e, tabId: string) => sessionHost.listForkTargets(tabId));
	ipcMain.handle(IPC.invoke.forkFromMessage, (_e, tabId: string, entryId: string) => sessionHost.forkFromMessage(tabId, entryId));
	ipcMain.handle(IPC.invoke.rewind, (_e, tabId: string, entryId: string, summarize: boolean) => sessionHost.rewind(tabId, entryId, summarize));
	ipcMain.handle(IPC.invoke.renameSession, (_e, tabId: string, name: string) => sessionHost.renameSession(tabId, name));
	// Export/import (TUI /export · /import): main owns both file pickers, the
	// renderer only chooses the action. Errors come back as data, never a throw,
	// so the callers' notify path can show them.
	ipcMain.handle(IPC.invoke.exportSession, async (_e, tabId: string, outputPath?: string): Promise<SessionExportResultDTO> => {
		try {
			// "/export <path>" names its own target (the TUI's argument) — the
			// renderer types it, main resolves it against the tab's cwd. A typed
			// `~/…` is a home path, not a folder named "~" in the session cwd.
			if (outputPath) {
				const cwd = sessionHost.cwdFor(tabId) ?? process.cwd();
				const given = outputPath.trim();
				const target =
					given === "~" || given.startsWith("~/")
						? path.join(homedir(), given.slice(1))
						: path.isAbsolute(given)
							? given
							: path.resolve(cwd, given);
				return { cancelled: false, path: await sessionHost.exportSession(tabId, target) };
			}
			const defaultPath = await sessionHost.defaultSessionExportPath(tabId);
			if (!mainWindow) return { cancelled: true };
			const picked = await dialog.showSaveDialog(mainWindow, {
				title: t("native.export.title"),
				buttonLabel: t("native.export.confirm"),
				defaultPath,
				filters: [{ name: t("native.filter.session"), extensions: ["roam"] }],
				properties: ["createDirectory", "showOverwriteConfirmation"],
			});
			if (picked.canceled || !picked.filePath) return { cancelled: true };
			return { cancelled: false, path: await sessionHost.exportSession(tabId, picked.filePath) };
		} catch (err) {
			return { cancelled: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	// Load (history banner, TUI /import): pick a `.roam` archive to restore.
	ipcMain.handle(IPC.invoke.importSession, async (): Promise<SessionImportResultDTO> => {
		try {
			if (!mainWindow) return { cancelled: true };
			const picked = await dialog.showOpenDialog(mainWindow, {
				title: t("native.import.title"),
				buttonLabel: t("native.import.confirm"),
				properties: ["openFile"],
				filters: [{ name: t("native.filter.session"), extensions: ["roam"] }],
			});
			const filePath = picked.filePaths[0];
			if (picked.canceled || !filePath) return { cancelled: true };
			const imported = await sessionHost.importSession(filePath);
			// A transcript from another machine can name a folder this one lacks; the
			// renderer asks where to open it (resumeSession) before creating a tab.
			return { cancelled: false, ...imported };
		} catch (err) {
			return { cancelled: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	ipcMain.handle(IPC.invoke.clearQueue, (_e, tabId: string) => sessionHost.clearQueue(tabId));
	ipcMain.handle(IPC.invoke.listSkills, (_e, tabId: string) => sessionHost.listSkills(tabId));
	ipcMain.handle(IPC.invoke.listCommands, (_e, tabId: string) => sessionHost.listCommands(tabId));
	ipcMain.handle(IPC.invoke.listModels, (_e, tabId: string) => sessionHost.listModels(tabId));
	ipcMain.handle(IPC.invoke.setPermissionMode, (_e, tabId: string, mode: PermissionMode) => sessionHost.setPermissionMode(tabId, mode));

	ipcMain.handle(IPC.invoke.listProfiles, () => profileStore.list());
	ipcMain.handle(IPC.invoke.resolveProfileForDirectory, (_e, cwd: string) =>
		profileStore.resolveForDirectory(cwd),
	);
	ipcMain.handle(IPC.invoke.createProfile, (_e, name: string, profile: ProfileDTO) => profileStore.create(name, profile));
	ipcMain.handle(IPC.invoke.updateProfile, (_e, name: string, profile: ProfileDTO) => profileStore.update(name, profile));
	ipcMain.handle(IPC.invoke.removeProfile, (_e, name: string) => profileStore.remove(name));
	ipcMain.handle(IPC.invoke.renameProfile, (_e, oldName: string, newName: string) => profileStore.rename(oldName, newName));
	ipcMain.handle(IPC.invoke.setDefaultProfile, (_e, name: string) => profileStore.setDefault(name));
	ipcMain.handle(IPC.invoke.setDefaultModel, (_e, name: string, model: string) => profileStore.setDefaultModel(name, model));
	ipcMain.handle(IPC.invoke.addModel, (_e, name: string, model: string) => profileStore.addModel(name, model));
	ipcMain.handle(IPC.invoke.removeModel, (_e, name: string, model: string) => profileStore.removeModel(name, model));
	ipcMain.handle(IPC.invoke.listProfileModels, (_e, name: string | null, provider?: string) =>
		profileStore.availableModels(name, provider),
	);

	// Provider login (OAuth / interactive api-key setup) driven from the profile form.
	ipcMain.handle(IPC.invoke.loginProfile, (_e, name: string, provider?: string) => loginBridge.login(name, provider));
	ipcMain.handle(IPC.invoke.abortLogin, (_e, name: string) => loginBridge.cancel(name));
	ipcMain.handle(IPC.invoke.authStatus, (_e, name: string) => profileStore.authStatus(name));
	ipcMain.handle(IPC.invoke.cleanProfileDir, (_e, name: string) => profileStore.cleanProfileDir(name));

	ipcMain.handle(IPC.invoke.getSettings, () => ({
		theme: settings.theme,
		editor: settings.editor,
		sidebarWidth: settings.sidebarWidth,
		filetreeWidth: settings.filetreeWidth,
		sidebarCollapsed: settings.sidebarCollapsed,
		filetreeCollapsed: settings.filetreeCollapsed,
		pinnedSessions: settings.pinnedSessions,
		defaultPermissionMode: settings.defaultPermissionMode,
		packageTools: settings.packageTools,
		/**
		 * `auto` follows the OS's own dictation language; a locale id pins one. The
		 * picker lives in Settings → Language → Dictation, because macOS answers
		 * every locale it is asked for and quietly listens in English when it has no
		 * model — the language has to be something the user can see and change.
		 */
		dictationLocale: settings.dictationLocale,
		language: settings.language,
	}));
	ipcMain.handle(IPC.invoke.setPackageTools, async (_e, patch: Partial<PackageToolsSettingsDTO>) => {
		if (typeof patch === "object" && patch !== null) {
			settings.packageTools = patch;
			await settings.save();
		}
	});
	ipcMain.handle(IPC.invoke.setDefaultPermissionMode, async (_e, mode: PermissionMode) => {
		if (mode === "bypass" || mode === "acceptEdits" || mode === "auto" || mode === "plan") {
			settings.defaultPermissionMode = mode;
			await settings.save();
		}
	});
	ipcMain.handle(IPC.invoke.setTheme, async (_e, theme: ThemeMode) => {
		settings.theme = theme;
		await settings.save();
		// The renderer picks the new palette up via prefers-color-scheme.
		nativeTheme.themeSource = theme;
		// ...but prefers-color-scheme cannot distinguish "System" from a pinned
		// override that happens to match the OS, so the mode itself is pushed:
		// the rail glyph shows the mode (monitor = follows macOS).
		for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.themeChanged, theme);
	});
	ipcMain.handle(IPC.invoke.setLanguage, async (_e, language: string) => {
		// The preference is what the user picked ("system" included) — never the
		// resolved locale, or following the OS would be frozen on the first launch.
		if (isAppLanguage(language)) settings.language = language;
		await settings.save();
		// Order matters: switch the runtime first, so the rebuilt menu and the
		// pushed value both describe the language the app is now in.
		const locale = applyAppLanguage(settings.language);
		rebuildApplicationMenu();
		for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.localeChanged, locale);
	});
	ipcMain.handle(IPC.invoke.openSubWindow, async (_e, kind: "settings" | "about", pane?: string) => {
		if (kind === "about") openAboutWindow();
		else openSettingsWindow(pane ?? "");
	});
	ipcMain.handle(IPC.invoke.setFileTreeEnabled, (_e, enabled: boolean) => setFileTreeMenuEnabled(!!enabled));
	ipcMain.handle(IPC.invoke.setEditor, async (_e, command: string) => {
		settings.editor = command.trim();
		await settings.save();
	});
	ipcMain.handle(IPC.invoke.openInEditor, (_e, text: string) => openInEditor(settings.editor, text));
	ipcMain.handle(IPC.invoke.listEditors, () => listAvailableEditors());
	ipcMain.handle(IPC.invoke.setSidebarWidth, async (_e, width: number) => {
		if (Number.isFinite(width)) {
			settings.sidebarWidth = Math.round(width);
			await settings.save();
		}
	});
	ipcMain.handle(IPC.invoke.setFiletreeWidth, async (_e, width: number) => {
		if (Number.isFinite(width)) {
			settings.filetreeWidth = Math.round(width);
			await settings.save();
		}
	});
	// Panel fold state is remembered so both panels come back exactly as the
	// user left them; the renderer applies the flags at startup.
	ipcMain.handle(IPC.invoke.setSidebarCollapsed, async (_e, collapsed: boolean) => {
		if (typeof collapsed === "boolean") {
			settings.sidebarCollapsed = collapsed;
			await settings.save();
		}
	});
	ipcMain.handle(IPC.invoke.setPinnedSessions, async (_e, ids: string[]) => {
		if (Array.isArray(ids)) {
			settings.pinnedSessions = ids;
			await settings.save();
		}
	});
	ipcMain.handle(IPC.invoke.recentPrompts, async () => settings.recentPrompts);
	ipcMain.handle(IPC.invoke.setFiletreeCollapsed, async (_e, collapsed: boolean) => {
		if (typeof collapsed === "boolean") {
			settings.filetreeCollapsed = collapsed;
			await settings.save();
		}
	});

	ipcMain.handle(IPC.invoke.getCompaction, () => sessionHost.getCompactionSettings());
	ipcMain.handle(IPC.invoke.setCompaction, (_e, patch: CompactionPatch) => sessionHost.setCompactionSettings(patch));

	ipcMain.handle(IPC.invoke.pickDirectory, async (_e, opts?: { title?: string; buttonLabel?: string }) => {
		if (!mainWindow) return undefined;
		const result = await dialog.showOpenDialog(mainWindow, {
			title: opts?.title ?? t("native.pickFolder.title"),
			buttonLabel: opts?.buttonLabel ?? t("native.pickFolder.confirm"),
			properties: ["openDirectory", "createDirectory"],
		});
		return result.canceled ? undefined : result.filePaths[0];
	});

	// Session resume needs a folder that exists: a transcript can name one this
	// machine lacks (written elsewhere, or moved since).
	ipcMain.handle(IPC.invoke.folderExists, (_e, dir: string) => {
		try {
			return statSync(dir).isDirectory();
		} catch {
			return false;
		}
	});

	// A transcript snippet that names a file can be saved out of the chat, so the
	// renderer asks whether the path it read is really a file. Folders do not
	// qualify: there is nothing to copy out of one.
	ipcMain.handle(IPC.invoke.fileExists, (_e, target: string) => {
		if (!target) return false;
		try {
			return statSync(target).isFile();
		} catch {
			return false;
		}
	});

	// The blank state shows a working folder before any tab exists; with no
	// remembered session folder it falls back to home.
	ipcMain.handle(IPC.invoke.homeDirectory, () => homedir());

	ipcMain.handle(IPC.invoke.pickFiles, async () => {
		if (!mainWindow) return [];
		// macOS lets openFile + openDirectory coexist, so one panel picks either;
		// other platforms keep files-only (folders arrive via the @-menu).
		const properties: ("openFile" | "openDirectory" | "multiSelections")[] = ["openFile", "multiSelections"];
		if (process.platform === "darwin") properties.push("openDirectory");
		const result = await dialog.showOpenDialog(mainWindow, {
			title: t("native.attach.title"),
			buttonLabel: t("native.attach.confirm"),
			properties,
		});
		return result.canceled ? [] : result.filePaths;
	});

	// Reveal an absolute path in the system file explorer: Finder/Explorer open
	// the *parent* folder with the item selected (shell.showItemInFolder), which
	// is fire-and-forget and silently no-ops on a missing path — hence the
	// existence check so the caller gets a real error instead of nothing.
	ipcMain.handle(IPC.invoke.revealPath, async (_e, target: string) => {
		if (!target) return "No path given";
		if (!existsSync(target)) return `'${target}' does not exist`;
		try {
			shell.showItemInFolder(target);
			return "";
		} catch {
			// No file manager to reveal in (e.g. headless Linux): just open it.
			return shell.openPath(target);
		}
	});

	// Open an absolute path with the OS default application (diagram HTML cards
	// use this to land the standalone page in the default browser). shell.openPath
	// resolves to "" on success and an error string otherwise; a missing path
	// gets an explicit message like revealPath.
	ipcMain.handle(IPC.invoke.openPath, async (_e, target: string) => {
		if (!target) return "No path given";
		if (!existsSync(target)) return `'${target}' does not exist`;
		return shell.openPath(target);
	});

	// "Save as…" for a file shown in the transcript (a sent attachment). Ask where
	// first, then copy: the source is never moved, because the transcript knows a
	// file only by its path — taking it away would break the chip that was
	// clicked. A dismissed dialog is a cancel, not an error, so it resolves quietly
	// and the renderer leaves the button alone.
	ipcMain.handle(IPC.invoke.savePathAs, async (event, target: string) => {
		if (!target) return { canceled: true, error: "No path given" };
		if (!existsSync(target)) return { canceled: true, error: `'${target}' does not exist` };
		const name = path.basename(target);
		const ext = path.extname(name).slice(1);
		const parent = BrowserWindow.fromWebContents(event.sender);
		const options: SaveDialogOptions = {
			title: t("native.saveAs.title"),
			defaultPath: path.join(app.getPath("downloads"), name),
			buttonLabel: t("native.saveAs.confirm"),
			filters: ext
				? [
						{ name: t("native.saveAs.fileType", { ext: ext.toUpperCase() }), extensions: [ext] },
						{ name: t("native.filter.all"), extensions: ["*"] },
					]
				: undefined,
		};
		const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
		if (result.canceled || !result.filePath) return { canceled: true };
		try {
			await copyFile(target, result.filePath);
			return { canceled: false, path: result.filePath };
		} catch (e) {
			return { canceled: true, error: String((e as Error)?.message ?? e) };
		}
	});

	// Open a URL in a NEW tab of the OS default web browser. The renderer is
	// sandboxed and CSP-locked to 'self', so markdown links in chat messages
	// route through here; only http(s) may leave the app (same allowlist as
	// auth-bridge). macOS routes via AppleScript because bare openExternal lets
	// the browser reuse (i.e. replace) its active tab — see browser-link.ts.
	ipcMain.handle(IPC.invoke.openExternal, async (_e, url: string) => {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return `'${url}' is not a valid URL`;
		}
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
			return `'${parsed.protocol}' links cannot be opened`;
		}
		return (await openInNewTab(parsed.href)) ? "" : "Could not open the link in the default browser";
	});

	// One-segment directory listing for the composer's @-menu (tab-scoped: the
	// folder comes from the live session). See listDirIn for the semantics.
	ipcMain.handle(IPC.invoke.listDir, async (_e, tabId: string, subpath: string, prefixRaw?: string): Promise<ListDirResultDTO> => {
		let cwd: string;
		try {
			cwd = sessionHost.cwdFor(tabId);
		} catch {
			return { entries: [], truncated: false }; // unknown tab
		}
		return listDirIn(cwd, subpath, prefixRaw);
	});

	// Same listing for the startup card, which has no session (and so no tabId)
	// yet — the renderer hands in the folder the chat will open in.
	ipcMain.handle(IPC.invoke.listDirAt, async (_e, cwd: string, subpath: string, prefixRaw?: string): Promise<ListDirResultDTO> =>
		listDirIn(cwd, subpath, prefixRaw)
	);

	// Prompt templates + skills for the startup card's "/" menu. A session
	// would answer this from its live resource loader; before one exists the
	// same filesystem sources are scanned for the folder/profile the card
	// picked, so the menu lists what the new chat will actually have.
	ipcMain.handle(IPC.invoke.startupCommands, async (_e, cwd: string, profileName: string | null): Promise<CommandDTO[]> => {
		let agentDir: string;
		try {
			agentDir = profileStore.resolveAgentDir(profileName ?? null).agentDir;
		} catch {
			return [];
		}
		return listStartupCommands(cwd, agentDir);
	});


	// Image previews for the renderer's CSP ('self' + data: only): main reads the
	// file and hands back a data URL. Unreadable/too-large/missing -> undefined.
	ipcMain.handle(IPC.invoke.readImage, async (_e, filePath: string): Promise<string | undefined> => {
		if (typeof filePath !== "string" || !isImagePath(filePath)) return undefined;
		const mime = IMAGE_MIME_BY_EXT[path.extname(filePath).slice(1).toLowerCase()];
		if (!mime) return undefined;
		try {
			const info = await stat(filePath);
			if (!info.isFile() || info.size > MAX_PREVIEW_IMAGE_BYTES) return undefined;
			const data = await readFile(filePath);
			return `data:${mime};base64,${data.toString("base64")}`;
		} catch {
			return undefined;
		}
	});

	// Inbox for pasted/dropped payloads that carry no filesystem path
	// (clipboard images, files dragged out of a browser): save the bytes and
	// hand back an absolute path the attachment pipeline can reference.
	ipcMain.handle(IPC.invoke.saveAttachment, async (_e, name: string, dataUrl: string): Promise<string> => {
		if (typeof name !== "string" || typeof dataUrl !== "string") throw new Error("Invalid attachment payload.");
		const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl);
		if (!match?.[2]) throw new Error("Attachment must be a base64 data URL.");
		const bytes = Buffer.from(match[3] ?? "", "base64");
		if (bytes.byteLength === 0) throw new Error("Attachment is empty.");
		if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment too large (max ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB).`);
		// Keep only a safe basename; derive an extension from the mime type when
		// the payload name carries none ("image/png" → .png).
		const rawBase = path.basename(name).replace(/[^\w.()-]+/g, "_").replace(/^_+|_+$/g, "");
		const mimeExt = match[1]?.split("/")[1]?.replace(/\+.*$/, "");
		const ext = path.extname(rawBase) || (mimeExt ? `.${mimeExt}` : "");
		const base = rawBase || "attachment";
		const dir = path.join(app.getPath("userData"), "media-inbox");
		await mkdir(dir, { recursive: true });
		let candidate = path.join(dir, `${base}${ext}`);
		for (let n = 2; existsSync(candidate); n++) candidate = path.join(dir, `${base}-${n}${ext}`);
		await writeFile(candidate, bytes);
		return candidate;
	});

	// One-way channel — no menu refresh needed.
	ipcMain.on(IPC.invoke.respondDialog, (_e, requestId: string, value: unknown) => {
		dialogBridge.respond(requestId, value);
	});

	ipcMain.on(IPC.invoke.respondAuthPrompt, (_e, requestId: string, value: string | null) => {
		loginBridge.respond(requestId, value);
	});

	// The `open_session` tool's round trip: the window reports the tab it opened
	// (or why it could not), and the host resolves the promise the tool holds.
	ipcMain.on(IPC.invoke.openSessionAck, (_e, ack: OpenSessionAckDTO) => {
		sessionHost.resolveOpenSession(ack);
	});

	// Packages (Settings → Packages pane). Mutations resolve to the fresh list.
	ipcMain.handle(IPC.invoke.packagesList, () => packageStore.list());
	ipcMain.handle(IPC.invoke.packagesInstall, (_e, source: string) => packageStore.install(source));
	ipcMain.handle(IPC.invoke.packagesRemove, (_e, source: string) => packageStore.remove(source));
	ipcMain.handle(IPC.invoke.packagesUpdate, (_e, source?: string) => packageStore.update(source));
	ipcMain.handle(IPC.invoke.packagesCancel, () => packageStore.cancel());
	ipcMain.handle(IPC.invoke.packagesLog, () => packageStore.log());
	ipcMain.handle(IPC.invoke.packagesTools, () => packageStore.checkTools());

	// MCP (Settings → MCP pane). Reads resolve to a merged snapshot; every write
	// resolves to the snapshot as it now stands, so the pane never repaints stale.
	ipcMain.handle(IPC.invoke.mcpSnapshot, (_e, target: McpTargetDTO) => mcpStore.snapshot(target));
	ipcMain.handle(IPC.invoke.mcpCheck, (_e, target: McpTargetDTO) => mcpStore.check(target));
	ipcMain.handle(IPC.invoke.mcpAdd, (_e, name: string, config: unknown, target: McpTargetDTO) =>
		mcpStore.add(name, config, target),
	);
	ipcMain.handle(IPC.invoke.mcpRemove, (_e, name: string, target: McpTargetDTO) => mcpStore.remove(name, target));
	ipcMain.handle(
		IPC.invoke.mcpPatch,
		(_e, name: string, patch: { enabled?: boolean; exposure?: string }, scope: McpPatchScopeDTO, target: McpTargetDTO) =>
			mcpStore.patch(name, patch, scope, target),
	);
	ipcMain.handle(IPC.invoke.mcpValidate, (_e, name: string, config: unknown) => mcpStore.validate(name, config));
	ipcMain.handle(IPC.invoke.mcpLogin, (_e, name: string, target: McpTargetDTO) => mcpStore.login(name, target));
	ipcMain.handle(IPC.invoke.mcpLogout, (_e, name: string, target: McpTargetDTO) => mcpStore.logout(name, target));
	ipcMain.handle(IPC.invoke.mcpCredentials, (_e, target: McpTargetDTO) => mcpStore.credentials(target));

	// Dictation (composer mic + any dialog field). The OS owns the recognizer, so
	// every call here is a probe or a spawn; the words come back as pushed events.
	ipcMain.handle(IPC.invoke.dictationStatus, () => dictation.status());
	ipcMain.handle(IPC.invoke.dictationLocales, () => dictation.locales());
	ipcMain.handle(IPC.invoke.dictationSetLocale, (_e, locale: string) => {
		settings.dictationLocale = typeof locale === "string" ? locale : "auto";
		settings.save();
		// The probe remembered whether the *old* language had a speech model.
		dictation.refreshProbe();
		return dictation.resolvedLocale();
	});
	ipcMain.handle(IPC.invoke.dictationStart, (_e, owner: string, locale?: string) => dictation.start(owner, locale));
	ipcMain.handle(IPC.invoke.dictationStop, (_e, owner: string) => dictation.stop(owner));
	ipcMain.handle(IPC.invoke.dictationCancel, (_e, owner: string) => dictation.cancel(owner));
	ipcMain.handle(IPC.invoke.dictationSettings, (_e, which: "microphone" | "speech") => openDictationSettings(which));
}

// Dev runner (scripts/dev.mjs) signals renderer/preload rebuilds via SIGUSR1.
process.on("SIGUSR1", () => {
	for (const win of BrowserWindow.getAllWindows()) win.webContents.reload();
});

// Single-instance guard for the packaged app. Some SDK paths can relaunch the
// host binary (the plus-api session-runtime docstring warns that tool
// invocation candidates "can relaunch the host itself"), and package updates
// were observed spawning extra full app instances. A failed lock quits
// immediately; a second-instance activation focuses the running window.
// Dev runs (`npm run dev`) are exempt: the dev runner SIGTERMs the previous
// electron and respawns it, which can overlap the lock handoff.
const gotSingleInstanceLock = !app.isPackaged || app.requestSingleInstanceLock();
if (gotSingleInstanceLock) {
	app.on("second-instance", () => {
		if (mainWindow && !mainWindow.isDestroyed()) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.show();
			mainWindow.focus();
		}
	});
} else {
	// Duplicate launch — the running instance takes over; this one exits.
	app.quit();
}

app.whenReady().then(() => {
	if (!gotSingleInstanceLock) return;
	registerIpc();
	// The language is resolved before anything paints or builds: the menu's labels
	// and every window's `?lang=` come from this one answer.
	applyAppLanguage(settings.language);
	rebuildApplicationMenu();
	// Unpackaged runs get a generic Electron Dock icon; replace it with ours.
	if (process.platform === "darwin" && !app.isPackaged) {
		const icon = appIcon();
		if (icon) app.dock?.setIcon(icon);
	}
	createWindow();
	// Listen and beacon after the window exists: a pair request that lands
	// during launch has somewhere to draw its card.
	void remoteService.start();
	// A fresh machine (or a wiped profiles.json) has no profile, and a tab cannot
	// start without one: open the setup rather than leave the user in a window
	// whose Start button would only complain. Checked on every launch, because
	// "no profiles" is exactly the state that needs the question asked.
	if (Object.keys(profileStore.list().profiles).length === 0) openSettingsWindow("Profiles", true);

	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

// Runtime disposal is async (session_shutdown handlers may await), so quit is
// a two-phase dance: prevent the first pass, dispose with a timeout backstop,
// then hard-exit.
let quitting = false;
app.on("before-quit", (e) => {
	if (quitting) {
		e.preventDefault(); // block the re-entrant quit from app.exit until done
		return;
	}
	quitting = true;
	e.preventDefault();
	// The recognizer is a child process holding the microphone: kill it before the
	// app goes away, or the OS keeps a listening indicator alive after quit.
	dictation.dispose();
	void (async () => {
		try {
			// Close the beacon and the streams first: a peer must not see this
			// machine answering while its sessions are being torn down.
			await Promise.race([remoteService.stop(), new Promise((resolve) => setTimeout(resolve, 1500))]);
		} catch (err) {
			console.warn("[main] error stopping remote service", err);
		}
		try {
			await Promise.race([sessionHost.disposeAll(), new Promise((resolve) => setTimeout(resolve, 5000))]);
		} catch (err) {
			console.warn("[main] error disposing sessions", err);
		}
		try {
			profileStore.syncAllToSource();
		} catch (err) {
			console.warn("[main] error syncing profile dirs", err);
		}
		app.exit(0);
	})();
});
