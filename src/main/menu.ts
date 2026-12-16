/**
 * Native application menu. Profile maintenance and theme management live in
 * the dedicated Settings window (opened via Roam > Settings… or Cmd+,), which
 * main creates directly; renderer-targeted actions (New Chat) are delegated
 * via the menu:action push channel to the main window's WebContents.
 */

import { BrowserWindow, Menu, type MenuItem, type MenuItemConstructorOptions, type WebContents } from "electron";
import { IPC, type MenuActionDTO } from "../shared/ipc-types.ts";

const isMac = process.platform === "darwin";

/**
 * The View › Toggle File Tree item, kept so the renderer can disable it (⌘⌥B
 * with it) while a cowork tab is in front — that tab has no folder to browse,
 * and a menu row that appears merely to do nothing reads as a bug. Set on every
 * menu build; a rebuilt menu replaces the reference.
 */
let fileTreeMenuItem: MenuItem | null = null;

/** Enable/disable the Files panel entry from the renderer (see `setFileTreeEnabled`). */
export function setFileTreeMenuEnabled(enabled: boolean): void {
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
						label: "Roam",
						submenu: [
							// Custom About (not the role's native panel) so the SDK version can be shown too.
						{ label: "About Roam", click: () => openAbout() },
							{ type: "separator" },
							{ label: "Settings…", accelerator: "Command+,", click: () => openSettings() },
						{ label: "Packages…", accelerator: "CmdOrCtrl+Shift+P", click: () => openPackages() },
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
			label: "File",
			submenu: [
				// ⌘N is the "new chat" chord.
				{ label: "New Chat", accelerator: "CmdOrCtrl+N", click: () => send({ action: "new-tab" }) },
				// ⌘W/⌃W closes the active session tab — but only on the main
				// window (the renderer owns tab state). On any other window
				// (Settings…) it behaves like a normal window close. The main
				// window itself keeps a Shift chord for closing.
				{
					label: "Close Tab",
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
						{ label: "Settings", accelerator: "CmdOrCtrl+,", click: () => openSettings() },
						{ label: "Packages", accelerator: "CmdOrCtrl+Shift+P", click: () => openPackages() },
						{ type: "separator" },
						{ label: "About Roam", click: () => openAbout() },
					] as MenuItemConstructorOptions[])
				: []),
				{ type: "separator" },
				{ role: "close", accelerator: "CmdOrCtrl+Shift+W" },
				...(!isMac ? ([{ role: "quit" }] as MenuItemConstructorOptions[]) : []),
			],
		},
		{ role: "editMenu" },
		{
			label: "View",
			submenu: [
				// No WebContents reload item — ⌘R belongs to the history list;
				// a renderer reload stays available via DevTools.
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ label: "Previous Tab", accelerator: "CmdOrCtrl+Shift+[", click: () => send({ action: "prev-tab" }) },
				{ label: "Next Tab", accelerator: "CmdOrCtrl+Shift+]", click: () => send({ action: "next-tab" }) },
				// ⌘K opens the command palette — the sidebar pill fires the same action.
				{ label: "Command Palette…", accelerator: "CmdOrCtrl+K", click: () => send({ action: "command-palette" }) },
				{ type: "separator" },
				{ label: "Toggle History", accelerator: "CmdOrCtrl+B", click: () => send({ action: "toggle-sidebar" }) },
				{ label: "Toggle File Tree", id: "view-toggle-filetree", accelerator: "CmdOrCtrl+Alt+B", click: () => send({ action: "toggle-filetree" }) },
				// ⌘⇧L cycles System → Daylight → Midnight — same as the rail's theme button.
				{ label: "Toggle Theme", accelerator: "CmdOrCtrl+Shift+L", click: () => send({ action: "toggle-theme" }) },
				// ⌘⇧H shows/hides the agent's work blocks (thinking + tool rows)
				// in the chat — the same toggle as the composer's ◫ Blocks chip.
				{ label: "Toggle Blocks", accelerator: "CmdOrCtrl+Shift+H", click: () => send({ action: "toggle-blocks" }) },
				{ label: "Reload History", accelerator: "CmdOrCtrl+R", click: () => send({ action: "reload-history" }) },
				{ label: "Edit Draft in External Editor", accelerator: "CmdOrCtrl+Alt+E", click: () => send({ action: "edit-externally" }) },
				// ⌘⌥C jumps the caret into the chat box from anywhere in the window
				// (chat list, panels, menus). No-op while no tab is open — the
				// composer textarea is disabled in that state.
				{ label: "Focus Chat Box", accelerator: "CmdOrCtrl+Alt+C", click: () => send({ action: "focus-composer" }) },
				{ label: "Search in Session", accelerator: "CmdOrCtrl+F", click: () => send({ action: "search-messages" }) },
				// ⌘⇧F focuses the history panel's search box (titles + transcript
				// content). Distinct from ⌘F, which searches inside the open session.
				{ label: "Search History", accelerator: "CmdOrCtrl+Shift+F", click: () => send({ action: "search-history" }) },
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{ role: "windowMenu" },
	];

	const menu = Menu.buildFromTemplate(template);
	fileTreeMenuItem = menu.getMenuItemById("view-toggle-filetree");
	Menu.setApplicationMenu(menu);
}
