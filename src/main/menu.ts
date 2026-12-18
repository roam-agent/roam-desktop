/**
 * Native application menu. Profile maintenance, theme and language management
 * live in the dedicated Settings window (opened via Roam > Settings… or Cmd+,),
 * which main creates directly; renderer-targeted actions (New Chat) are delegated
 * via the menu:action push channel to the main window's WebContents.
 *
 * Every row this file owns is labelled through `t()` at *build* time, so a locale
 * switch is a rebuild (`rebuildApplicationMenu()` in index.ts) — the same call the
 * boot path makes. Rows owned by the OS (Services, Hide/Quit, the Window menu, the
 * Close/Quit roles) stay roles on purpose: macOS localizes those itself, and
 * overriding them would say "Quit Roam" in Japanese while the item next to it says
 * it in English.
 */

import { BrowserWindow, Menu, type MenuItem, type MenuItemConstructorOptions, type WebContents } from "electron";
import { IPC, type MenuActionDTO } from "../shared/ipc-types.ts";
import { t } from "../shared/i18n/index.ts";

const isMac = process.platform === "darwin";

/**
 * The View › Toggle File Tree item, kept so the renderer can disable it (⌘⌥B
 * with it) while a cowork tab is in front — that tab has no folder to browse,
 * and a menu row that appears merely to do nothing reads as a bug.
 */
let fileTreeMenuItem: MenuItem | null = null;

/**
 * The state the renderer last asked for. A rebuild installs a *fresh* item, which
 * would come back enabled and quietly undo "this tab has no files" — so the
 * remembered value is re-applied on every build.
 */
let fileTreeEnabled = true;

/** Enable/disable the Files panel entry from the renderer (see `setFileTreeEnabled`). */
export function setFileTreeMenuEnabled(enabled: boolean): void {
	fileTreeEnabled = enabled;
	if (!fileTreeMenuItem || fileTreeMenuItem.enabled === enabled) return;
	fileTreeMenuItem.enabled = enabled;
}

export function buildApplicationMenu(
	openSettings: () => void,
	openPackages: () => void,
	openAbout: () => void,
	getActionTarget: () => WebContents | undefined,
): void {
	const send = (action: MenuActionDTO): void => {
		const target = getActionTarget();
		if (target && !target.isDestroyed()) target.send(IPC.push.menuAction, action);
	};
	const template: MenuItemConstructorOptions[] = [
		// macOS app menu, expanded from the appMenu role so Settings… can be
		// inserted; the first menu's label renders as the app name.
		...(isMac
			? ([
					{
						label: t("app.name"),
						submenu: [
							// Custom About (not the role's native panel) so the SDK version can be shown too.
							{ label: t("menu.about"), click: () => openAbout() },
							{ type: "separator" },
							{ label: t("menu.settings"), accelerator: "Command+,", click: () => openSettings() },
							{ label: t("menu.packages"), accelerator: "CmdOrCtrl+Shift+P", click: () => openPackages() },
							{ type: "separator" },
							{ role: "services" },
							{ type: "separator" },
							{ role: "hide" },
							{ role: "hideOthers" },
							{ role: "unhide" },
							{ type: "separator" },
							{ role: "quit" },
						],
					},
				] as MenuItemConstructorOptions[])
			: []),
		{
			label: t("menu.file"),
			submenu: [
				// ⌘N is the "new chat" chord.
				{ label: t("menu.newChat"), accelerator: "CmdOrCtrl+N", click: () => send({ action: "new-tab" }) },
				// ⌘W/⌃W closes the active session tab — but only on the main
				// window (the renderer owns tab state). On any other window
				// (Settings…) it behaves like a normal window close. The main
				// window itself keeps a Shift chord for closing.
				{
					label: t("menu.closeTab"),
					accelerator: "CmdOrCtrl+W",
					click: (_item, focusedWindow) => {
						// BaseWindow typing on the click arg; tab chrome only
						// exists in our BrowserWindows.
						const win = focusedWindow instanceof BrowserWindow ? focusedWindow : undefined;
						const mainTarget = getActionTarget();
						if (win && win.webContents !== mainTarget) win.close();
						else send({ action: "close-active-tab" });
					},
				},
				// Off-macOS has no app menu; keep Settings reachable from File.
				...(!isMac
					? ([
							{ label: t("menu.settingsPlain"), accelerator: "CmdOrCtrl+,", click: () => openSettings() },
							{ label: t("menu.packagesPlain"), accelerator: "CmdOrCtrl+Shift+P", click: () => openPackages() },
							{ type: "separator" },
							{ label: t("menu.about"), click: () => openAbout() },
						] as MenuItemConstructorOptions[])
					: []),
				{ type: "separator" },
				{ role: "close", accelerator: "CmdOrCtrl+Shift+W" },
				...(!isMac ? ([{ role: "quit" }] as MenuItemConstructorOptions[]) : []),
			],
		},
		// The editMenu role is expanded by hand: its behaviour (selectors, undo
		// stack, native clipboard chords) comes from the roles, its wording from
		// this app's language instead of the OS's.
		{
			label: t("menu.edit"),
			submenu: [
				{ role: "undo", label: t("menu.undo") },
				{ role: "redo", label: t("menu.redo") },
				{ type: "separator" },
				{ role: "cut", label: t("menu.cut") },
				{ role: "copy", label: t("menu.copy") },
				{ role: "paste", label: t("menu.paste") },
				{ role: "selectAll", label: t("menu.selectAll") },
			],
		},
		{
			label: t("menu.view"),
			submenu: [
				// No WebContents reload item — ⌘R belongs to the history list;
				// a renderer reload stays available via DevTools.
				{ role: "toggleDevTools", label: t("menu.devtools") },
				{ type: "separator" },
				{ label: t("menu.previousTab"), accelerator: "CmdOrCtrl+Shift+[", click: () => send({ action: "prev-tab" }) },
				{ label: t("menu.nextTab"), accelerator: "CmdOrCtrl+Shift+]", click: () => send({ action: "next-tab" }) },
				// ⌘K opens the command palette — the sidebar pill fires the same action.
				{ label: t("menu.commandPalette"), accelerator: "CmdOrCtrl+K", click: () => send({ action: "command-palette" }) },
				{ type: "separator" },
				{ label: t("menu.toggleHistory"), accelerator: "CmdOrCtrl+B", click: () => send({ action: "toggle-sidebar" }) },
				{ label: t("menu.toggleFileTree"), id: "view-toggle-filetree", enabled: fileTreeEnabled, accelerator: "CmdOrCtrl+Alt+B", click: () => send({ action: "toggle-filetree" }) },
				// ⌘⇧L cycles System → Daylight → Midnight — same as the rail's theme button.
				{ label: t("menu.toggleTheme"), accelerator: "CmdOrCtrl+Shift+L", click: () => send({ action: "toggle-theme" }) },
				// ⌘⇧H shows/hides the agent's work blocks (thinking + tool rows)
				// in the chat — the same toggle as the composer's ◫ Blocks chip.
				{ label: t("menu.toggleBlocks"), accelerator: "CmdOrCtrl+Shift+H", click: () => send({ action: "toggle-blocks" }) },
				{ label: t("menu.reloadHistory"), accelerator: "CmdOrCtrl+R", click: () => send({ action: "reload-history" }) },
				{ label: t("menu.editDraft"), accelerator: "CmdOrCtrl+Alt+E", click: () => send({ action: "edit-externally" }) },
				// ⌘⌥C jumps the caret into the chat box from anywhere in the window
				// (chat list, panels, menus). No-op while no tab is open — the
				// composer textarea is disabled in that state.
				{ label: t("menu.focusComposer"), accelerator: "CmdOrCtrl+Alt+C", click: () => send({ action: "focus-composer" }) },
				{ label: t("menu.searchMessages"), accelerator: "CmdOrCtrl+F", click: () => send({ action: "search-messages" }) },
				// ⌘⇧F focuses the history panel's search box (titles + transcript
				// content). Distinct from ⌘F, which searches inside the open session.
				{ label: t("menu.searchHistory"), accelerator: "CmdOrCtrl+Shift+F", click: () => send({ action: "search-history" }) },
				{ type: "separator" },
				{ role: "resetZoom", label: t("menu.zoomReset") },
				{ role: "zoomIn", label: t("menu.zoomIn") },
				{ role: "zoomOut", label: t("menu.zoomOut") },
				{ type: "separator" },
				{ role: "togglefullscreen", label: t("menu.fullscreen") },
			],
		},
		{ role: "windowMenu" },
	];

	const menu = Menu.buildFromTemplate(template);
	fileTreeMenuItem = menu.getMenuItemById("view-toggle-filetree");
	Menu.setApplicationMenu(menu);
}