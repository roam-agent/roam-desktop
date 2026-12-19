/**
 * Preload: exposes the typed PiApi surface on window.pi via contextBridge.
 * Sandboxed (CJS, electron-only imports) — the renderer has no Node access.
 */

import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import { IPC, type PiApi, type SessionListItemDTO } from "../shared/ipc-types.ts";

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
	const listener = (_event: IpcRendererEvent, payload: T) => cb(payload);
	ipcRenderer.on(channel, listener);
	return () => ipcRenderer.removeListener(channel, listener);
}

const api: PiApi = {
	// Sync value (no round-trip): the renderer formats keyboard hints for this
	// OS before its first paint. See src/renderer/src/keyhints.ts.
	platform: process.platform,
	createTab: (opts) => ipcRenderer.invoke(IPC.invoke.createTab, opts),
	// An agent tool's tab request: one push out, one notice back (main resolves
	// the promise it is holding, so this is `send`, not `invoke`).
	onOpenSessionRequest: (cb) => subscribe(IPC.push.openSession, cb),
	openSessionAck: (ack) => ipcRenderer.send(IPC.invoke.openSessionAck, ack),
	ensureSession: (tabId, resumePath, opts) => ipcRenderer.invoke(IPC.invoke.ensureSession, tabId, resumePath, opts),
	prompt: (tabId, text, attachments, mode) => ipcRenderer.invoke(IPC.invoke.prompt, tabId, text, attachments, mode),
	abort: (tabId) => ipcRenderer.invoke(IPC.invoke.abort, tabId),
	runBash: (tabId, requestId, command, excludeFromContext) => ipcRenderer.invoke(IPC.invoke.runBash, tabId, requestId, command, excludeFromContext),
	abortBash: (tabId) => ipcRenderer.invoke(IPC.invoke.abortBash, tabId),
	closeTab: (tabId) => ipcRenderer.invoke(IPC.invoke.closeTab, tabId),
	setTabProfile: (tabId, profileName) => ipcRenderer.invoke(IPC.invoke.setTabProfile, tabId, profileName),
	listSessions: () => ipcRenderer.invoke(IPC.invoke.listSessions),
	onSessionsRows: (cb) => {
		// Two positional args (rows, final), so not the single-payload helper.
		const listener = (_event: IpcRendererEvent, rows: SessionListItemDTO[], final: boolean) => cb(rows, final);
		ipcRenderer.on(IPC.push.sessionsRows, listener);
		return () => ipcRenderer.removeListener(IPC.push.sessionsRows, listener);
	},
	searchSessions: (query) => ipcRenderer.invoke(IPC.invoke.searchSessions, query),
	onSessionsSearch: (cb) => {
		// Three positional args (query, rows, final), so not the single-payload helper.
		const listener = (_event: IpcRendererEvent, query: string, rows: SessionListItemDTO[], final: boolean) =>
			cb(query, rows, final);
		ipcRenderer.on(IPC.push.sessionsSearch, listener);
		return () => ipcRenderer.removeListener(IPC.push.sessionsSearch, listener);
	},
	deleteSession: (path) => ipcRenderer.invoke(IPC.invoke.deleteSession, path),
	setModel: (tabId, modelRef) => ipcRenderer.invoke(IPC.invoke.setModel, tabId, modelRef),
	setThinkingLevel: (tabId, level) => ipcRenderer.invoke(IPC.invoke.setThinkingLevel, tabId, level),
	compact: (tabId, customInstructions) => ipcRenderer.invoke(IPC.invoke.compact, tabId, customInstructions),
	abortCompaction: (tabId) => ipcRenderer.invoke(IPC.invoke.abortCompaction, tabId),
	setAutoCompaction: (tabId, enabled) => ipcRenderer.invoke(IPC.invoke.setAutoCompaction, tabId, enabled),
	clone: (tabId) => ipcRenderer.invoke(IPC.invoke.clone, tabId),
	cd: (tabId, dirPath) => ipcRenderer.invoke(IPC.invoke.cd, tabId, dirPath),
	listForkTargets: (tabId) => ipcRenderer.invoke(IPC.invoke.listForkTargets, tabId),
	forkFromMessage: (tabId, entryId) => ipcRenderer.invoke(IPC.invoke.forkFromMessage, tabId, entryId),
	rewind: (tabId, entryId, summarize) => ipcRenderer.invoke(IPC.invoke.rewind, tabId, entryId, summarize),
	renameSession: (tabId, name) => ipcRenderer.invoke(IPC.invoke.renameSession, tabId, name),
	exportSession: (tabId, outputPath) => ipcRenderer.invoke(IPC.invoke.exportSession, tabId, outputPath),
	importSession: () => ipcRenderer.invoke(IPC.invoke.importSession),
	clearQueue: (tabId) => ipcRenderer.invoke(IPC.invoke.clearQueue, tabId),
	listSkills: (tabId) => ipcRenderer.invoke(IPC.invoke.listSkills, tabId),
	listCommands: (tabId) => ipcRenderer.invoke(IPC.invoke.listCommands, tabId),
	listModels: (tabId) => ipcRenderer.invoke(IPC.invoke.listModels, tabId),
	setPermissionMode: (tabId, mode) => ipcRenderer.invoke(IPC.invoke.setPermissionMode, tabId, mode),
	listProfiles: () => ipcRenderer.invoke(IPC.invoke.listProfiles),
	resolveProfileForDirectory: (cwd) => ipcRenderer.invoke(IPC.invoke.resolveProfileForDirectory, cwd),
	createProfile: (name, profile) => ipcRenderer.invoke(IPC.invoke.createProfile, name, profile),
	updateProfile: (name, profile) => ipcRenderer.invoke(IPC.invoke.updateProfile, name, profile),
	removeProfile: (name) => ipcRenderer.invoke(IPC.invoke.removeProfile, name),
	renameProfile: (oldName, newName) => ipcRenderer.invoke(IPC.invoke.renameProfile, oldName, newName),
	setDefaultProfile: (name) => ipcRenderer.invoke(IPC.invoke.setDefaultProfile, name),
	setProfileDefaultModel: (name, model) => ipcRenderer.invoke(IPC.invoke.setDefaultModel, name, model),
	addProfileModel: (name, model) => ipcRenderer.invoke(IPC.invoke.addModel, name, model),
	removeProfileModel: (name, model) => ipcRenderer.invoke(IPC.invoke.removeModel, name, model),
	listProfileModels: (name, provider) => ipcRenderer.invoke(IPC.invoke.listProfileModels, name, provider),
	loginProfile: (name, provider) => ipcRenderer.invoke(IPC.invoke.loginProfile, name, provider),
	abortLogin: (name) => ipcRenderer.invoke(IPC.invoke.abortLogin, name),
	getProfileAuthStatus: (name) => ipcRenderer.invoke(IPC.invoke.authStatus, name),
	cleanProfileDir: (name) => ipcRenderer.invoke(IPC.invoke.cleanProfileDir, name),
	getSettings: () => ipcRenderer.invoke(IPC.invoke.getSettings),
	setTheme: (theme) => ipcRenderer.invoke(IPC.invoke.setTheme, theme),
	setLanguage: (language) => ipcRenderer.invoke(IPC.invoke.setLanguage, language),
	openSubWindow: (kind, pane) => ipcRenderer.invoke(IPC.invoke.openSubWindow, kind, pane ?? ""),
	setEditor: (command) => ipcRenderer.invoke(IPC.invoke.setEditor, command),
	listEditors: () => ipcRenderer.invoke(IPC.invoke.listEditors),
	setSidebarWidth: (width) => ipcRenderer.invoke(IPC.invoke.setSidebarWidth, width),
	setFiletreeWidth: (width) => ipcRenderer.invoke(IPC.invoke.setFiletreeWidth, width),
	setFileTreeEnabled: (enabled) => ipcRenderer.invoke(IPC.invoke.setFileTreeEnabled, enabled),
	setSidebarCollapsed: (collapsed) => ipcRenderer.invoke(IPC.invoke.setSidebarCollapsed, collapsed),
	setPinnedSessions: (ids) => ipcRenderer.invoke(IPC.invoke.setPinnedSessions, ids),
	recentPrompts: () => ipcRenderer.invoke(IPC.invoke.recentPrompts),
	setFiletreeCollapsed: (collapsed) => ipcRenderer.invoke(IPC.invoke.setFiletreeCollapsed, collapsed),
	setDefaultPermissionMode: (mode) => ipcRenderer.invoke(IPC.invoke.setDefaultPermissionMode, mode),
	setPackageTools: (patch) => ipcRenderer.invoke(IPC.invoke.setPackageTools, patch),
	openInEditor: (text) => ipcRenderer.invoke(IPC.invoke.openInEditor, text),
	getCompactionSettings: () => ipcRenderer.invoke(IPC.invoke.getCompaction),
	setCompactionSettings: (patch) => ipcRenderer.invoke(IPC.invoke.setCompaction, patch),
	pickDirectory: (opts) => ipcRenderer.invoke(IPC.invoke.pickDirectory, opts),
	pickFiles: () => ipcRenderer.invoke(IPC.invoke.pickFiles),
	readImage: (path) => ipcRenderer.invoke(IPC.invoke.readImage, path),
	saveAttachment: (name, dataUrl) => ipcRenderer.invoke(IPC.invoke.saveAttachment, name, dataUrl),
	getPathForFile: (file) => {
		try {
			return webUtils.getPathForFile(file);
		} catch {
			return "";
		}
	},
	listDir: (tabId, subpath, prefix) => ipcRenderer.invoke(IPC.invoke.listDir, tabId, subpath, prefix),
	listDirAt: (cwd, subpath, prefix) => ipcRenderer.invoke(IPC.invoke.listDirAt, cwd, subpath, prefix),
	startupCommands: (cwd, profileName) => ipcRenderer.invoke(IPC.invoke.startupCommands, cwd, profileName),
	folderExists: (dir) => ipcRenderer.invoke(IPC.invoke.folderExists, dir),
	fileExists: (path) => ipcRenderer.invoke(IPC.invoke.fileExists, path),
	homeDirectory: () => ipcRenderer.invoke(IPC.invoke.homeDirectory),
	revealPath: (path) => ipcRenderer.invoke(IPC.invoke.revealPath, path),
	openPath: (path) => ipcRenderer.invoke(IPC.invoke.openPath, path),
	savePathAs: (path) => ipcRenderer.invoke(IPC.invoke.savePathAs, path),
	openExternal: (url) => ipcRenderer.invoke(IPC.invoke.openExternal, url),
	respondDialog: (requestId, value) => ipcRenderer.send(IPC.invoke.respondDialog, requestId, value),
	respondAuthPrompt: (requestId, value) => ipcRenderer.send(IPC.invoke.respondAuthPrompt, requestId, value),
	listPackages: () => ipcRenderer.invoke(IPC.invoke.packagesList),
	checkPackageTools: () => ipcRenderer.invoke(IPC.invoke.packagesTools),
	installPackage: (source) => ipcRenderer.invoke(IPC.invoke.packagesInstall, source),
	removePackage: (source) => ipcRenderer.invoke(IPC.invoke.packagesRemove, source),
	updatePackages: (source) => ipcRenderer.invoke(IPC.invoke.packagesUpdate, source),
	cancelPackageOp: () => ipcRenderer.invoke(IPC.invoke.packagesCancel),
	packageLog: () => ipcRenderer.invoke(IPC.invoke.packagesLog),
	mcpSnapshot: (target) => ipcRenderer.invoke(IPC.invoke.mcpSnapshot, target),
	mcpCheck: (target) => ipcRenderer.invoke(IPC.invoke.mcpCheck, target),
	mcpAdd: (name, config, target) => ipcRenderer.invoke(IPC.invoke.mcpAdd, name, config, target),
	mcpRemove: (name, target) => ipcRenderer.invoke(IPC.invoke.mcpRemove, name, target),
	mcpPatch: (name, patch, scope, target) => ipcRenderer.invoke(IPC.invoke.mcpPatch, name, patch, scope, target),
	mcpValidate: (name, config) => ipcRenderer.invoke(IPC.invoke.mcpValidate, name, config),
	mcpLogin: (name, target) => ipcRenderer.invoke(IPC.invoke.mcpLogin, name, target),
	mcpLogout: (name, target) => ipcRenderer.invoke(IPC.invoke.mcpLogout, name, target),
	mcpCredentials: (target) => ipcRenderer.invoke(IPC.invoke.mcpCredentials, target),
	dictationStatus: () => ipcRenderer.invoke(IPC.invoke.dictationStatus),
	dictationLocales: () => ipcRenderer.invoke(IPC.invoke.dictationLocales),
	dictationSetLocale: (locale) => ipcRenderer.invoke(IPC.invoke.dictationSetLocale, locale),
	dictationStart: (owner, locale) => ipcRenderer.invoke(IPC.invoke.dictationStart, owner, locale),
	dictationStop: (owner) => ipcRenderer.invoke(IPC.invoke.dictationStop, owner),
	dictationCancel: (owner) => ipcRenderer.invoke(IPC.invoke.dictationCancel, owner),
	openDictationSettings: (which) => ipcRenderer.invoke(IPC.invoke.dictationSettings, which),
	onDictationEvent: (cb) => subscribe(IPC.push.dictationEvent, cb),
	// ---- remote control (main/remote/*) ----
	remoteState: () => ipcRenderer.invoke(IPC.invoke.remoteState),
	onRemoteState: (cb) => subscribe(IPC.push.remoteState, cb),
	remoteSetEnabled: (enabled) => ipcRenderer.invoke(IPC.invoke.remoteSetEnabled, enabled),
	remoteSetName: (name) => ipcRenderer.invoke(IPC.invoke.remoteSetName, name),
	remoteSetPorts: (port, discoverPort) => ipcRenderer.invoke(IPC.invoke.remoteSetPorts, port, discoverPort),
	remoteRescan: () => ipcRenderer.invoke(IPC.invoke.remoteRescan),
	remoteAnswerPairing: (pairingId, answer) => ipcRenderer.invoke(IPC.invoke.remoteAnswerPairing, pairingId, answer),
	remoteRevoke: (deviceId) => ipcRenderer.invoke(IPC.invoke.remoteRevoke, deviceId),
	remoteRevokeAll: () => ipcRenderer.invoke(IPC.invoke.remoteRevokeAll),
	remoteUnblock: (deviceId) => ipcRenderer.invoke(IPC.invoke.remoteUnblock, deviceId),
	remotePair: (deviceId) => ipcRenderer.invoke(IPC.invoke.remotePair, deviceId),
	remoteForgetDevice: (deviceId) => ipcRenderer.invoke(IPC.invoke.remoteForgetDevice, deviceId),
	remoteRefreshTabs: (deviceId) => ipcRenderer.invoke(IPC.invoke.remoteRefreshTabs, deviceId),
	remoteAttach: (tabId, deviceId, remoteTabId) => ipcRenderer.invoke(IPC.invoke.remoteAttach, tabId, deviceId, remoteTabId),
	remoteDetach: (tabId) => ipcRenderer.invoke(IPC.invoke.remoteDetach, tabId),
	remotePrompt: (tabId, text) => ipcRenderer.invoke(IPC.invoke.remotePrompt, tabId, text),
	remoteAbort: (tabId) => ipcRenderer.invoke(IPC.invoke.remoteAbort, tabId),
	remotePromptDevice: (deviceId, text) => ipcRenderer.invoke(IPC.invoke.remotePromptDevice, deviceId, text),
	remoteListDir: (tabId, subpath, prefix) => ipcRenderer.invoke(IPC.invoke.remoteListDir, tabId, subpath, prefix),
	remoteSkills: (tabId) => ipcRenderer.invoke(IPC.invoke.remoteSkills, tabId),
	remoteRename: (tabId, name) => ipcRenderer.invoke(IPC.invoke.remoteRename, tabId, name),
	remoteClone: (tabId) => ipcRenderer.invoke(IPC.invoke.remoteClone, tabId),
	remoteCd: (tabId, dirPath) => ipcRenderer.invoke(IPC.invoke.remoteCd, tabId, dirPath),
	remoteExport: (tabId, outputPath) => ipcRenderer.invoke(IPC.invoke.remoteExport, tabId, outputPath),
	onSessionEvent: (cb) => subscribe(IPC.push.sessionEvent, cb),
	onSessionStatus: (cb) => subscribe(IPC.push.sessionStatus, cb),
	onSessionMeta: (cb) => subscribe(IPC.push.sessionMeta, cb),
	onSessionTasks: (cb) => subscribe(IPC.push.sessionTasks, cb),
	onDialogRequest: (cb) => subscribe(IPC.push.dialogRequest, cb),
	onDialogNotify: (cb) => subscribe(IPC.push.dialogNotify, cb),
	onPanelShow: (cb) => subscribe(IPC.push.panelShow, cb),
	applyPanel: (tabId, request) => ipcRenderer.invoke(IPC.invoke.panelApply, tabId, request),
	onProfilesChanged: (cb) => subscribe(IPC.push.profilesChanged, cb),
	onSettingsPane: (cb) => subscribe(IPC.push.settingsPane, cb),
	onThemeChanged: (cb) => subscribe(IPC.push.themeChanged, cb),
	onLocaleChanged: (cb) => subscribe(IPC.push.localeChanged, cb),
	onMenuAction: (cb) => subscribe(IPC.push.menuAction, cb),
	onAuthPrompt: (cb) => subscribe(IPC.push.authPrompt, cb),
	onAuthPromptCancel: (cb) => subscribe(IPC.push.authPromptCancel, cb),
	onAuthNotify: (cb) => subscribe(IPC.push.authNotify, cb),
	onPackagesLog: (cb) => subscribe(IPC.push.packagesLog, cb),
	onPackagesLogClear: (cb) => subscribe(IPC.push.packagesLogClear, cb),
	onPackagesChanged: (cb) => subscribe(IPC.push.packagesChanged, cb),
};

contextBridge.exposeInMainWorld("pi", api);
