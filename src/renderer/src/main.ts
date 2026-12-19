/**
 * Renderer bootstrap: wires the store to UI modules and the window.pi IPC
 * surface, and owns tab-level actions (new tab, close tab, resume, prompt).
 */

import type {
	EnsureResult,
	OpenSessionRequestDTO,
	PermissionMode,
	RemoteStateDTO,
	SessionListItemDTO,
	TabKind,
	ThemeMode,
} from "../../shared/ipc-types.ts";
import "../styles.css";
import { ChatView } from "./chat-view.ts";
import { bootLocale } from "./i18n-boot.ts";
import { Composer, PERMISSION_ORDER, permissionUi, type TabActions } from "./composer.ts";
import { Dialogs } from "./dialogs.ts";
import { clampFiletreeWidth, FileTree } from "./filetree.ts";
import { formatKeyHints } from "./keyhints.ts";
import { NewChatForm, type NewChatContext } from "./new-chat.ts";
import { t, tn } from "../../shared/i18n/index.ts";
import { Palette, type PaletteRow } from "./palette.ts";
import { MessageSearch } from "./message-search.ts";
import { requestPair } from "./remote-pair.ts";
import { Rail } from "./rail.ts";
import { clampSidebarWidth, Sidebar } from "./sidebar.ts";
import { isRemoteTab, store, type TabState } from "./store.ts";
import { bindTabPortPrompt, tabPort } from "./tab-port.ts";
import { TabsBar } from "./tabs.ts";
import { installTooltip } from "./tooltip.ts";
import { installInlineCodeCopy, installSelectionCopy, setCodeBaseDir } from "./markdown.ts";
import { TodoStrip } from "./todo-strip.ts";

// Before anything paints or builds a row: the document's language, direction and
// every `data-i18n` label, plus the live-switch subscription.
bootLocale();

const $ = <T extends HTMLElement>(selector: string): T => {
	const node = document.querySelector<T>(selector);
	if (!node) throw new Error(`Missing element ${selector}`);
	return node;
};

/**
 * The profile a new session in `cwd` starts under: the directory's
 * remembered profile (the last session launched there — recorded by the SDK
 * at session creation and by the roam CLI at launch) beats the Settings
 * "Set Default" pick. Main-side guards both against deleted profiles.
 */
async function resolveProfileForDir(cwd: string): Promise<string | null> {
	return window.pi.resolveProfileForDirectory(cwd);
}

/** The app's default profile. A cowork tab has no folder to remember a profile
 *  for, so this is the one it always starts under. */
async function defaultProfileName(): Promise<string | null> {
	const data = await window.pi.listProfiles();
	return data.default ?? null;
}

// Visible text (a toast, not a `title`), so it is translated here — the
// tooltip manager only covers hover hints.
function noDefaultProfileMsg(): string {
	return formatKeyHints(t("app.noDefaultProfile"));
}

/** The message of a thrown value, for the `{error}` slot of a notice. */
function errText(err: unknown): string {
	return String((err as Error | undefined)?.message ?? err);
}

/** Kind → (project only) folder picker → tab → session. Optional text becomes
 *  the first prompt. */
async function newTab(firstPrompt?: string): Promise<boolean> {
	// Kind before folder, the same order the startup pane teaches: a cowork tab
	// never reaches the picker, so asking for a folder first would have to be
	// undone afterwards.
	// Kind first: it decides whether a folder is asked for at all, so the question
	// is a described pair (glyph, what each kind means, whether it owns a folder)
	// rather than a bare list of names.
	const kind = await dialogs.chooseLocal({
		icon: "plus",
		title: t("app.kindTitle"),
		message: t("app.kindMessage"),
		confirmLabel: t("app.kindContinue"),
		items: [
			{
				id: "project",
				label: t("app.kindProject"),
				icon: "folder",
				description: t("app.kindProjectDesc"),
				hint: t("app.kindProjectHint"),
			},
			{
				id: "cowork",
				label: t("app.kindCowork"),
				icon: "sparkle",
				description: t("app.kindCoworkDesc"),
				hint: t("app.kindCoworkHint"),
			},
		],
	});
	if (!kind) return false;
	if (kind === "cowork") {
		// A cowork tab owns a fresh scratch workspace every time, so there is no
		// folder whose remembered profile it could inherit: it starts under the app
		// default profile (Settings → Profiles → "Make default"), which is also what
		// the startup pane's profile card shows in cowork mode.
		const [profileName, settings] = await Promise.all([defaultProfileName(), window.pi.getSettings()]);
		if (!profileName) {
			dialogs.notify(noDefaultProfileMsg(), "error");
			return false;
		}
		try {
			await startSession({
				prompt: firstPrompt ?? "",
				attachments: [],
				cwd: await window.pi.homeDirectory(),
				kind: "cowork",
				profile: profileName,
				permission: settings.defaultPermissionMode,
			});
		} catch (err) {
			dialogs.notify(t("app.startFailed", { error: errText(err) }), "error");
			return false;
		}
		return true;
	}
	// macOS native open panels ignore the dialog title, so the reason for the
	// pick lives in a toast under the sheet (see main pickDirectory title too).
	dialogs.notify(t("app.pickCwd"), "info", 12000);
	// Cancelling the picker cancels the whole flow — silently reusing the live
	// tab's cwd would spawn a duplicate session in that folder.
	const dir = await window.pi.pickDirectory();
	if (!dir) return false;
	// The folder decides the profile: its remembered profile (the last
	// session launched there) beats the stored default.
	const profileName = await resolveProfileForDir(dir);
	if (!profileName) {
		dialogs.notify(noDefaultProfileMsg(), "error");
		return false;
	}
	const desc = await window.pi.createTab({ cwd: dir, profileName });
	const tab = store.addTab(desc);
	try {
		const result = await window.pi.ensureSession(tab.tabId);
		store.applyEnsure(tab, result);
	} catch (err) {
		dialogs.notify(t("app.startFailed", { error: errText(err) }), "error");
		return false;
	}
	if (firstPrompt) await sendPrompt(firstPrompt);
	return true;
}

/** Start a session from the startup pane, which already knows its folder and
 *  profile — no native picker, no folder→profile re-resolution (the pane's
 *  profile card is the user's answer to that question). */
async function startSession(opts: {
	prompt: string;
	attachments: string[];
	/** Ignored for a cowork tab — the host mints the workspace folder. */
	cwd: string;
	kind?: TabKind;
	profile: string | null;
	permission: string;
}): Promise<void> {
	const cowork = opts.kind === "cowork";
	const profileName = opts.profile ?? (await resolveProfileForDir(opts.cwd));
	if (!profileName) {
		dialogs.notify(noDefaultProfileMsg(), "error");
		return;
	}
	const desc = await window.pi.createTab(cowork ? { kind: "cowork", profileName } : { cwd: opts.cwd, profileName });
	const tab = store.addTab(desc);
	try {
		const result = await window.pi.ensureSession(tab.tabId);
		store.applyEnsure(tab, result);
	} catch (err) {
		dialogs.notify(t("app.startFailed", { error: errText(err) }), "error");
		return;
	}
	const applied = await window.pi.setPermissionMode(tab.tabId, opts.permission as PermissionMode);
	store.applyPermissionMode(tab.tabId, applied);
	if (opts.prompt || opts.attachments.length > 0) await sendPrompt(opts.prompt, opts.attachments);
}

async function closeTab(tabId: string): Promise<void> {
	const remoteTab = store.tabs.get(tabId);
	if (isRemoteTab(remoteTab)) {
		// Nothing to confirm and nothing to abort: the run happens over there.
		// Main only drops the event stream.
		await window.pi.remoteDetach(tabId).catch(() => undefined);
		store.removeTab(tabId);
		return;
	}
	// A running tab must be confirmed first: closing disposes the runtime,
	// which aborts the in-flight turn.
	if (store.tabs.get(tabId)?.streaming) {
		const ok = await dialogs.confirmLocal(t("app.closeRunningTitle"), t("app.closeRunningBody"));
		if (!ok) return;
	}
	await window.pi.closeTab(tabId);
	store.removeTab(tabId);
}

/**
 * An agent asked for a new tab (its `open_session` tool — main/self-tool.ts).
 * The request goes through the very path a user action takes: folder→profile
 * resolution, createTab, ensureSession. So an agent-made tab is an ordinary
 * tab, and the answer reports it (or the reason it could not be opened). The
 * first prompt is sent after the ack: it is the long leg, and the agent's tool
 * call does not need to wait for a send to land.
 */
async function openSessionFromAgent(req: OpenSessionRequestDTO): Promise<void> {
	const answer = (payload: { ok: true; tabId: string; cwd: string } | { ok: false; error: string }): void =>
		window.pi.openSessionAck({ requestId: req.requestId, ...payload });
	const cowork = req.kind === "cowork" || !req.cwd?.trim();
	const cwd = cowork ? "" : req.cwd!.trim();
	try {
		// A cowork tab has no folder to check or resolve a profile for (the host
		// mints its workspace). No folder named means cowork: there is no default
		// project folder to fall back on.
		if (!cowork && !(await window.pi.folderExists(cwd))) {
			answer({ ok: false, error: `Folder ${cwd} does not exist.` });
			return;
		}
		// The same profile rule as a hand-opened tab: a folder remembers the
		// profile it was last launched with, a cowork workspace takes the app default.
		const profileName = cowork ? await defaultProfileName() : await resolveProfileForDir(cwd);
		if (!profileName) {
			answer({ ok: false, error: noDefaultProfileMsg() });
			return;
		}
		const desc = await window.pi.createTab(cowork ? { kind: "cowork", profileName } : { cwd, profileName });
		const tab = store.addTab(desc);
		try {
			store.applyEnsure(tab, await window.pi.ensureSession(tab.tabId));
		} catch (err) {
			store.removeTab(tab.tabId);
			await window.pi.closeTab(tab.tabId);
			answer({ ok: false, error: errText(err) });
			return;
		}
		answer({ ok: true, tabId: tab.tabId, cwd: tab.cwd });
		// The tab took the app's default permission mode host-side at creation, so
		// nothing stands between it and the prompt.
		if (req.prompt?.trim()) void sendPrompt(req.prompt, [], undefined, tab.tabId);
	} catch (err) {
		answer({ ok: false, error: errText(err) });
	}
}

/** Sidebar row ✕: confirm, then delete the transcript via the SDK. A session
 *  that is open in an idle tab gets that tab closed first; a session whose
 *  turn is still RUNNING may not be deleted at all — the main-side host
 *  keeps refusing live transcripts as a safety net either way. */
async function deleteHistorySession(item: SessionListItemDTO): Promise<void> {
	const tabId = store.liveSessions.get(item.id);
	const tab = tabId ? store.tabs.get(tabId) : undefined;
	if (tab?.streaming || tab?.compacting) {
		dialogs.notify(t("app.deleteRunning"), "error");
		return;
	}
	const title = (item.name || item.firstMessage || t("app.emptySessionTitle")).replace(/\s+/g, " ").trim();
	const ok = await dialogs.confirmLocal(
		t("app.deleteTitle"),
		tabId ? t("app.deleteBodyOpen", { title }) : t("app.deleteBody", { title })
	);
	if (!ok) return;
	if (tabId) {
		await closeTab(tabId);
		// The tab must actually be gone before the transcript is deleted.
		if (store.tabs.has(tabId)) return;
	}
	try {
		await window.pi.deleteSession(item.path);
	} catch (err) {
		dialogs.notify(t("app.deleteFailed", { error: errText(err) }), "error");
		return;
	}
	await sidebarRef?.refresh();
}

// ── Packages changed: restart open sessions ─────────────────────────────
// Extensions load and bind at session creation, so a package install/remove/
// update only reaches sessions started afterwards. Offer to restart every
// open tab: each is closed (its runtime disposed and transcript flushed),
// then reopened resuming the same session file, with its profile, permission
// mode and composer draft restored — the user lands back where they were.

let restartingSessions = false;

async function restartAllSessions(): Promise<void> {
	// Coalesce bursts (e.g. update-all fans out per-package events) and ignore
	// repeats while a restart is already running.
	if (restartingSessions) return;
	if (store.order.length === 0) return;
	restartingSessions = true;
	try {
		const count = store.order.length;
		const ok = await dialogs.confirmLocal(t("app.restartTitle"), tn("app.restartBody", count));
		if (!ok) {
			dialogs.notify(t("app.restartLater"), "info");
			return;
		}
		// Park the visible tab's textarea into its TabState before capture — the
		// normal switch-path park would find these tabs already gone.
		composerRef?.flushDraft();
		const activeIndex = Math.max(0, store.order.indexOf(store.activeTabId ?? ""));
		const snapshots = store.order.map((tabId, index) => {
			const t = store.tabs.get(tabId);
			return {
				index,
				tabId,
				cwd: t?.cwd ?? "",
				profileName: t?.profileName ?? null,
				permissionMode: t?.permissionMode,
				resumePath: t?.meta?.sessionFile,
				draft: t?.draft ?? "",
				draftAttachments: [...(t?.draftAttachments ?? [])],
				draftFolders: [...(t?.draftFolders ?? [])],
			};
		});
		const reopened: (string | null)[] = snapshots.map(() => null);
		for (const snap of snapshots) {
			// Close first: the runtime must flush and release the transcript
			// before we can resume the same session file in a new tab. The close
			// reports the transcript the tab actually owned, which beats the
			// renderer's mirrored meta (that copy is only as fresh as the last
			// meta push, and a tab that missed one would silently reopen empty —
			// i.e. come back as "New session").
			const closed = await window.pi.closeTab(snap.tabId);
			store.removeTab(snap.tabId);
			const resumePath = closed?.sessionFile ?? snap.resumePath;
			const desc = await window.pi.createTab({ cwd: snap.cwd, profileName: snap.profileName });
			const tab = store.addTab(desc);
			if (snap.permissionMode) tab.permissionMode = snap.permissionMode;
			tab.draft = snap.draft;
			tab.draftAttachments = snap.draftAttachments;
			tab.draftFolders = snap.draftFolders;
			if (resumePath) {
				try {
					const ensure = await window.pi.ensureSession(tab.tabId, resumePath);
					store.applyEnsure(tab, ensure);
				} catch (err) {
					// A folder that went away while the app was closed leaves a tab that
					// cannot run anything; History is where reopening asks for a folder.
					if (!(await window.pi.folderExists(snap.cwd))) {
						store.removeTab(tab.tabId);
						await window.pi.closeTab(tab.tabId);
						dialogs.notify(
							`Session folder ${snap.cwd} no longer exists — open the session from History to pick a folder.`,
							"error",
						);
						continue;
					}
					// Keep the fresh tab (same cwd/profile/draft) so one bad
					// transcript doesn't take the others down with it.
					dialogs.notify(t("app.resumeFailed", { error: errText(err) }), "error");
				}
			}
			reopened[snap.index] = tab.tabId;
		}
		const target = reopened[activeIndex] ?? reopened.find((id): id is string => !!id);
		if (target) store.setActive(target);
		else await newTab(); // every reopen failed — fall back to the zero-tab state
	} finally {
		restartingSessions = false;
	}
}

/** ⌘⇧[ / ⌘⇧] — move active-tab focus with wrap-around. */
function selectTabByOffset(offset: number): void {
	const { order, activeTabId } = store;
	if (order.length < 2) return;
	const index = order.indexOf(activeTabId ?? "");
	const next = ((((index === -1 ? 0 : index + offset) % order.length) + order.length) % order.length);
	const target = order[next];
	if (target) store.setActive(target);
}

/** Folder choice for a transcript whose stored folder is gone, mirroring the
 *  CLI's continue/fork prompt (session-cwd there). The CLI can offer its own
 *  process cwd as the target; the desktop has no equivalent, so both choices
 *  ask for a folder with the native folder chooser. Null means the user
 *  cancelled — nothing is opened. */
async function pickResumeFolder(
	missingCwd: string,
): Promise<{ cwd: string; mode: "relocate" | "fork" } | null> {
	const choice = await dialogs.selectLocal(
		t("app.folderMissingTitle"),
		[
			{ id: "continue", label: t("app.folderMissingContinue") },
			{ id: "fork", label: t("app.folderMissingFork") },
		],
		t("app.folderMissingBody", { cwd: missingCwd }),
	);
	if (!choice) return null;
	const cwd = await window.pi.pickDirectory({
		title: t("app.openSessionTitle"),
		buttonLabel: t("app.openHere"),
	});
	return cwd ? { cwd, mode: choice === "fork" ? "fork" : "relocate" } : null;
}

async function resumeSession(
	item: Pick<SessionListItemDTO, "id" | "cwd" | "path">,
): Promise<"opened" | "cancelled" | "failed"> {
	// Already open: bring that tab to front instead of duplicating the session.
	const liveTabId = store.liveSessions.get(item.id);
	if (liveTabId && store.tabs.has(liveTabId)) {
		store.setActive(liveTabId);
		return "opened";
	}
	// A transcript can name a folder this machine lacks (written on another
	// machine, or the folder moved since). The SDK refuses to build a runtime
	// around a missing cwd; resolve it into a real folder before the tab exists.
	const current = await window.pi.folderExists(item.cwd);
	const target: { cwd: string; mode?: "fork" | "relocate" } | null = current
		? { cwd: item.cwd }
		: await pickResumeFolder(item.cwd);
	if (!target) return "cancelled";
	// Resume into a new tab so the history entry keeps its own context.
	// Sessions are shared across profile agent dirs, so the default profile
	// can load any listed session.
	const profileName = await resolveProfileForDir(target.cwd);
	if (!profileName) {
		dialogs.notify(noDefaultProfileMsg(), "error");
		return "failed";
	}
	const desc = await window.pi.createTab({ cwd: target.cwd, profileName });
	const tab = store.addTab(desc);
	try {
		const result = await window.pi.ensureSession(tab.tabId, item.path, { mode: target.mode });
		store.applyEnsure(tab, result);
	} catch (err) {
		store.removeTab(tab.tabId);
		await window.pi.closeTab(tab.tabId);
		dialogs.notify(t("app.resumeFailed", { error: errText(err) }), "error");
		return "failed";
	}
	if (target.mode === "fork") dialogs.notify(t("app.forkedInto", { cwd: target.cwd }), "info");
	if (target.mode === "relocate") dialogs.notify(t("app.movedTo", { cwd: target.cwd }), "info");
	return "opened";
}

/** History banner's Load button: restore a `.roam` archive (the TUI's
 *  /import) and open it through the same resume path a history row uses, so
 *  there is only one way a stored transcript becomes a tab. */
async function loadSession(): Promise<void> {
	try {
		const result = await window.pi.importSession();
		if (result.cancelled) return;
		if (result.error) {
			dialogs.notify(t("app.loadFailed", { error: result.error }), "error");
			return;
		}
		if (!result.id || !result.cwd || !result.path) return;
		const outcome = await resumeSession({ id: result.id, cwd: result.cwd, path: result.path });
		sidebarRef?.refresh();
		// A cancelled folder choice is not a failure: the archive is already in
		// History, so the user can open it there when they know where it goes.
		if (outcome === "opened") dialogs.notify(t("app.loadOpened"), "info");
		if (outcome === "cancelled") dialogs.notify(t("app.loadUnopened"), "info");
	} catch (err) {
		dialogs.notify(t("app.loadFailed", { error: errText(err) }), "error");
	}
}

let composerRef: Composer | null = null;
let messageSearchRef: MessageSearch | null = null;
let todoStripRef: TodoStrip | null = null;
let sidebarRef: Sidebar | null = null;
let fileTreeRef: FileTree | null = null;
let railRef: Rail | null = null;
/** Persisted theme mode ("system" follows macOS). The rail glyph shows it. */
let themeMode: ThemeMode = "system";
/** ⌘⇧L / rail click walks this cycle; System is IN it, so a pinned override is
 *  always one click away from following the OS again. */
const THEME_CYCLE: ThemeMode[] = ["system", "light", "dark"];
/** Single writer for the rail's theme glyph — the settings replay, ⌘⇧L and the
 *  main process push (Settings › Appearance) all funnel through here. */
function applyThemeMode(mode: ThemeMode): void {
	themeMode = mode;
	railRef?.setThemeMode(mode);
}
/** Pinned session ids, oldest pin first — the Sidebar's Pinned group. */
let pinnedIds: string[] = [];
/** The live tab rendering a history row, if that transcript is open. */
function liveTabFor(item: { id: string }): TabState | undefined {
	const tabId = store.liveSessions.get(item.id);
	return tabId ? store.tabs.get(tabId) : undefined;
}

/**
 * Every action that only a *local* session can answer goes through this first.
 * A remote tab exists in this window only: the session (and its cwd, files,
 * model and transcript) live on the other machine, so the honest answer is a
 * notice, not a failed IPC call to a tab main has never heard of.
 */
function refuseRemote(tab: TabState | undefined): boolean {
	if (!isRemoteTab(tab)) return false;
	dialogs.notify(t("remote.localOnly", { device: tab.remote.deviceName }), "info", 5000);
	return true;
}

/**
 * Open (or re-focus) a tab showing a session that lives on another machine.
 * The tab is renderer-only: main replays the far branch and opens the event
 * stream under this tab id, and closing it touches nothing there.
 */
async function openRemoteTab(deviceId: string, deviceName: string, remoteTabId: string, title?: string): Promise<void> {
	const existing = store.remoteTabFor(deviceId, remoteTabId);
	if (existing) {
		store.setActive(existing.tabId);
		return;
	}
	const tab = store.addRemoteTab(deviceId, deviceName, remoteTabId);
	if (title) tab.sessionName = title;
	store.setActive(tab.tabId);
	try {
		store.applyRemoteEnsure(tab.tabId, await window.pi.remoteAttach(tab.tabId, deviceId, remoteTabId));
	} catch (err) {
		store.removeTab(tab.tabId);
		await window.pi.remoteDetach(tab.tabId).catch(() => undefined);
		dialogs.notify(t("remote.disconnected", { device: deviceName }), "error");
		console.warn("[remote] attach failed", err);
	}
}

async function sendPrompt(
	text: string,
	attachments: string[] = [],
	mode?: "steer" | "followUp",
	/** Defaults to the active tab; an agent-opened tab names itself. */
	tabId: string | undefined = store.activeTabId,
): Promise<void> {
	if (!tabId) return;
	// Local echo: the SDK emits no event for user messages. A mode means the
	// prompt goes to the steering/follow-up queue, so the echo starts out
	// "pending" — invisible to queue reconciliation until the main process
	// confirms the send (a prompt racing auto-compaction is retried there and can
	// legitimately miss the queue for seconds), then "queued" under the expanded
	// text, "delivered" on consumption, or "dropped" if an abort discards it.
	if (isRemoteTab(store.tabs.get(tabId))) {
		// The remote tab is prompt-only: attachments and steer/follow-up queues
		// belong to the machine that owns the session, so a remote send is always
		// one plain prompt (the host there runs it exactly like `roam -p`).
		const { echoId } = store.appendUserItem(tabId, text);
		try {
			await window.pi.remotePrompt(tabId, text);
			store.resolveEcho(tabId, echoId);
		} catch (err) {
			store.removeEcho(tabId, echoId);
			composerRef?.restoreAttachments(attachments);
			dialogs.notify(t("app.sendFailed", { message: errText(err) }), "error");
		}
		return;
	}
	const { echoId } = store.appendUserItem(tabId, text, attachments, mode);
	try {
		const result = await window.pi.prompt(tabId, text, attachments, mode);
		store.resolveEcho(tabId, echoId, result);
	} catch (err) {
		const message = String((err as Error).message ?? err);
		if (message.includes("send stalled")) {
			// The host gave up waiting, but the send may still land late. Enrol the
			// echo on the raw text; agent_end reconciliation flips it to dropped only
			// if delivery truly never happens.
			store.resolveEcho(tabId, echoId);
			dialogs.notify(t("app.sendUncertain", { message }), "error");
			return;
		}
		store.removeEcho(tabId, echoId);
		composerRef?.restoreAttachments(attachments);
		dialogs.notify(t("app.sendFailed", { message }), "error");
	}
}

/** Apply the snapshot a session-replacing capability returns. */
function applyCapability(tabId: string, result: EnsureResult, action: string): void {
	if (result.cancelled) {
		dialogs.notify(t("app.actionCancelled", { action }), "info");
		return;
	}
	store.replaceSnapshot(tabId, result);
	if (result.editorText) composerRef?.loadText(result.editorText);
}

async function runCapability(tabId: string, action: string, fn: () => Promise<EnsureResult>): Promise<void> {
	try {
		applyCapability(tabId, await fn(), action);
	} catch (err) {
		dialogs.notify(t("app.actionFailed", { action, error: errText(err) }), "error");
	}
}

/**
 * What a message picker is for. Fork branches off *before* the pick, rewind drops
 * everything after it — one transcript list, two different promises, so each one
 * says its own sentence instead of asking a bare "which message?".
 */
interface MessagePickerIntent {
	title: string;
	icon: string;
	message: string;
	confirmLabel: string;
}

/** Where a row's name ends and its sub-line begins: the opening words of a prompt
 *  are what a person recognizes it by, so the name keeps them and the rest of the
 *  preview drops below as the description. */
const PICKER_NAME_CHARS = 72;
const PICKER_DESC_CHARS = 200;

/**
 * Cut a preview in two at a word boundary. A row that breaks mid-word reads like a
 * machine cut it, and the two halves are read as sentences — so the name gives way
 * at the last space that still leaves it most of its width, and only a run with no
 * space in reach (a path, a hash, a base64 blob) is cut hard.
 */
function splitPreview(text: string, max: number): [string, string] {
	if (text.length <= max) return [text, ""];
	const space = text.lastIndexOf(" ", max);
	const cut = space > max * 0.6 ? space : max;
	return [text.slice(0, cut).trimEnd(), text.slice(cut).trim()];
}

function clipText(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/**
 * Shared message picker for fork/rewind (user messages of the active transcript),
 * drawn as the described-choice card: a fork tile, the sentence that says what
 * picking a row will do, and one described row per user message — its opening
 * words, the remainder of the prompt beneath, and the turn it sits at — so the
 * list reads like the transcript it is a handle on rather than a wall of text.
 */
async function pickMessageTarget(tab: TabState, intent: MessagePickerIntent): Promise<string | undefined> {
	const targets = await window.pi.listForkTargets(tab.tabId);
	if (targets.length === 0) {
		dialogs.notify(t("app.noUserMessages"), "info");
		return undefined;
	}
	const items = targets.map((target, index) => {
		// A prompt is often several lines (a pasted stack trace, a bullet list):
		// collapse it to one run of words before splitting it across the two lines.
		const text = target.text.replace(/\s+/g, " ").trim();
		const [head, tail] = splitPreview(text || t("app.emptyMessage"), PICKER_NAME_CHARS);
		return {
			id: target.entryId,
			label: tail ? `${head}…` : head,
			// No per-row glyph: every row is a user message, so a repeated bubble says
			// nothing — and an outline drawn in each row's gutter reads as an unticked
			// radio, which this list does not have.
			description: tail ? clipText(tail, PICKER_DESC_CHARS) : undefined,
			// Turn number, not a rank: the rows are in transcript order, so the chip
			// says where in the conversation the message sits.
			hint: `#${index + 1}`,
		};
	});
	return dialogs.chooseLocal({
		title: intent.title,
		icon: intent.icon,
		message: intent.message,
		confirmLabel: intent.confirmLabel,
		// Open on the newest message: forking to retry the prompt you just sent is the
		// common case, so Enter alone should land there. ↑ walks back up the list.
		selectedId: targets[targets.length - 1]!.entryId,
		items,
	});
}

const tabActions: TabActions = {
	rename(tab: TabState): void {
		// The name is a property of whichever machine holds the session: the port
		// writes it there and that machine's own snapshot brings the label back.
		const port = tabPort(tab);
		if (!port) return;
		void (async () => {
			const name = await dialogs.promptLocal(t("app.sessionName"), tab.meta?.sessionName ?? "", t("app.sessionNamePlaceholder"));
			if (name === undefined) return;
			try {
				await port.rename(name);
			} catch (err) {
				dialogs.notify(t("app.renameFailed", { error: errText(err) }), "error");
			}
		})();
	},
	clone(tab: TabState): void {
		// One path, two meanings: a local clone replaces this tab's session with the
		// fork, so the port hands back the snapshot to apply; a remote fork is a new
		// tab **on that machine** — it never crosses the wire, so the confirmation
		// names where it landed instead of switching this window to it.
		const port = tabPort(tab);
		if (!port) return;
		void (async () => {
			try {
				const snapshot = await port.clone();
				if (snapshot) {
					applyCapability(tab.tabId, snapshot, t("app.actClone"));
					return;
				}
				dialogs.notify(t("remote.cloned", { device: port.deviceName }), "ok", 6000);
			} catch (err) {
				dialogs.notify(t("app.actionFailed", { action: t("app.actClone"), error: errText(err) }), "error");
			}
		})();
	},
	changeFolder(tab: TabState): void {
		// The workspace is the point of a cowork tab, and the host refuses /cd there
		// anyway; asking for a folder first would only throw away the user's pick.
		if (tab.kind === "cowork") {
			dialogs.notify(t("app.noFolderCowork"), "info", 5000);
			return;
		}
		const port = tabPort(tab);
		if (!port) return;
		void (async () => {
			// A local port opens the native folder panel; a remote one has no panel to
			// show (no such dialog can browse that disk), so it asks for a typed path
			// instead. Either way the port answers with the folder to move to.
			const dir = await port.chooseFolder();
			if (!dir) return;
			try {
				const change = await port.cd(dir);
				// Only this machine gets a snapshot to apply: a remote /cd replaces the
				// session over there and its own push brings the new cwd and title back.
				if (change.apply) {
					applyCapability(tab.tabId, change.apply, t("app.actChangeFolder"));
					return;
				}
				dialogs.notify(t("remote.cdDone", { path: change.reached }), "ok", 5000);
			} catch (err) {
				dialogs.notify(t("remote.cdFailed", { error: errText(err) }), "error");
			}
		})();
	},
	forkMessage(tab: TabState): void {
		if (refuseRemote(tab)) return;
		void (async () => {
			try {
				const entryId = await pickMessageTarget(tab, {
					title: t("app.forkCardTitle"),
					icon: "fork",
					message: t("app.forkCardDesc"),
					confirmLabel: t("app.forkCardConfirm"),
				});
				if (!entryId) return;
				await runCapability(tab.tabId, t("app.actFork"), () => window.pi.forkFromMessage(tab.tabId, entryId));
			} catch (err) {
				dialogs.notify(t("app.forkFailed", { error: errText(err) }), "error");
			}
		})();
	},
	rewind(tab: TabState): void {
		if (refuseRemote(tab)) return;
		void (async () => {
			try {
				const entryId = await pickMessageTarget(tab, {
					title: t("app.rewindCardTitle"),
					icon: "refresh",
					message: t("app.rewindCardDesc"),
					confirmLabel: t("app.rewindCardConfirm"),
				});
				if (!entryId) return;
				const summarize = await dialogs.confirmLocal(
					t("app.rewindSummarizeTitle"),
					t("app.rewindSummarizeBody"),
				);
				await runCapability(tab.tabId, t("app.actRewind"), () =>
					window.pi.rewind(tab.tabId, entryId, summarize),
				);
			} catch (err) {
				dialogs.notify(t("app.rewindFailed", { error: errText(err) }), "error");
			}
		})();
	},
	createAgentsMd(tab: TabState): void {
		// `/init` is a prompt, so a remote tab runs it over there like any other.
		store.setActive(tab.tabId);
		void sendPrompt("/init", [], undefined, tab.tabId);
	},
	exportSession(tab: TabState, outputPath?: string): void {
		// Both ports write the archive on the machine that holds the transcript and
		// report the path they wrote: here that path is a file this app just made,
		// over there it is a file on that disk (nothing is chosen here — no dialog
		// can browse it — so the target picks its own default export path).
		const port = tabPort(tab);
		if (!port) return;
		void (async () => {
			try {
				const result = await port.exportSession(outputPath);
				if (result.cancelled) return;
				if (result.error) {
					dialogs.notify(t("app.exportFailed", { error: result.error }), "error");
					return;
				}
				// TUI parity (/export prints into the transcript): the confirmation
				// is a chat notice with the dumped path as a copyable snippet.
				store.addNotice(tab.tabId, `Exported session to \`${result.path}\``);
			} catch (err) {
				dialogs.notify(t("app.exportFailed", { error: errText(err) }), "error");
			}
		})();
	},
	search(): void {
		messageSearchRef?.open();
	},
};

function init(): void {
	installTooltip();
	installInlineCodeCopy();
	installSelectionCopy();
	// A transcript snippet names a path the agent used *in this session's folder*,
	// so that folder is what a relative path in a snippet resolves against. The
	// active tab can change (and a cowork tab has a folder of its own), hence a
	// reader rather than a value.
	setCodeBaseDir(() => store.active?.cwd);
	// Drag-resized history width (CSS clamps 180–520px live in the Sidebar) and
	// the panels' remembered fold state, replayed as soon as the settings land
	// (both panels ignore a replay once the user has toggled by hand).
	void window.pi
		.getSettings()
		.then((s) => {
			document.documentElement.style.setProperty("--sidebar-w", `${clampSidebarWidth(s.sidebarWidth)}px`);
			document.documentElement.style.setProperty("--filetree-w", `${clampFiletreeWidth(s.filetreeWidth)}px`);
			sidebarRef?.applyCollapsed(s.sidebarCollapsed);
			fileTreeRef?.applyCollapsed(s.filetreeCollapsed);
			pinnedIds = [...(s.pinnedSessions ?? [])];
			sidebarRef?.setPinned(pinnedIds);
			applyThemeMode(s.theme);
		})
		.catch(() => undefined);
	const sidebar = new Sidebar(
		$("#sidebar"),
		// A resume that moves the transcript (folder choice for a missing cwd)
		// changes what History lists, so refresh once the tab is up.
		(item) => void resumeSession(item).finally(() => sidebar.refresh()),
		(item) => void deleteHistorySession(item),
		() => void loadSession(),
	);
	sidebarRef = sidebar;
	// The host sweeps the session store in the background (session-list.ts); its
	// rows land here so the list fills in progressively instead of the window
	// waiting on a multi-second parse. The startup refresh below is cache-first.
	window.pi.onSessionsRows((rows) => sidebar.applyPushedRows(rows));
	// Search sweeps stream their matches the same way, so results appear while the
	// sweep is still reading transcripts instead of after the whole pass.
	window.pi.onSessionsSearch((query, rows) => sidebar.applyPushedSearch(query, rows));
	// Pinned sessions live in settings so the group survives a relaunch. The
	// list is replayed by getSettings() above and rewritten on every toggle.
	sidebar.onTogglePin = (item) => {
		pinnedIds = pinnedIds.includes(item.id) ? pinnedIds.filter((id) => id !== item.id) : [...pinnedIds, item.id];
		sidebar.setPinned(pinnedIds);
		void window.pi.setPinnedSessions(pinnedIds).catch(() => undefined);
	};
	// Rename / export are tab capabilities, so they run on the row's live tab (the
	// ⋯ menu disables them when the transcript is not open). Forking a session by
	// message lives in the session's own menu and palette: a history row can name a
	// transcript, but a fork asks *which* message, which needs the open session.
	sidebar.onRename = (item) => {
		const tab = liveTabFor(item);
		if (tab) tabActions.rename(tab);
	};
	sidebar.onExport = (item) => {
		const tab = liveTabFor(item);
		if (tab) tabActions.exportSession(tab);
	};
	const fileTree = new FileTree($("#filetree"));
	fileTreeRef = fileTree;
	// 64px rail: app-wide surfaces only. Files mirrors the tree's real
	// visibility; the sub windows open through the main process.
	const toggleTheme = (): void => {
		// System → Daylight → Midnight → System (see THEME_CYCLE).
		const next = THEME_CYCLE[(THEME_CYCLE.indexOf(themeMode) + 1) % THEME_CYCLE.length];
		if (!next) return;
		applyThemeMode(next);
		void window.pi.setTheme(next);
	};
	const rail = new Rail($("#rail"), {
		files: () => fileTree.toggle(),
		// Packages is a pane inside Settings now (Extensions › Packages).
		packages: () => void window.pi.openSubWindow("settings", "Packages"),
		theme: toggleTheme,
		settings: () => void window.pi.openSubWindow("settings"),
		about: () => void window.pi.openSubWindow("about"),
	});
	railRef = rail;
	applyThemeMode(themeMode);
	// One source of truth for the rail's Files state: the tree's own
	// visibility, pushed after every render (open tab + not folded). Synced once
	// up front so the first frame already agrees with the panel. The same push
	// carries availability: a cowork tab has no folder to browse, so the button
	// goes flat and the View menu item (⌘⌥B) is disabled main-side — the rule
	// lives in the renderer because only it knows which tab is in front.
	const syncRailFiles = (): void => {
		rail.setFilesActive(fileTree.isOpen());
		rail.setFilesEnabled(!fileTree.isBlocked());
		void window.pi.setFileTreeEnabled(!fileTree.isBlocked()).catch((err) => console.warn("[files] sync menu state failed", err));
	};
	fileTree.onStateChange(syncRailFiles);
	syncRailFiles();
	const tabsBar = new TabsBar($("#tabbar"));

	// A profile switch is a session-replacing capability. The transcript survives
	// the switch: the main host resumes the same session file under the new
	// profile and enforceProfileModel settles the model into the profile's scope,
	// so the returned snapshot carries the resumed messages (plus a notice line
	// when the model changed).
	const switchProfile = (tab: TabState, profileName: string): void => {
		if (refuseRemote(tab)) return;
		void (async () => {
		try {
			const result = await window.pi.setTabProfile(tab.tabId, profileName);
			tab.profileName = profileName; // before the "tabs" render inside
			applyCapability(tab.tabId, result, t("app.actProfileSwitch"));
			dialogs.notify(t("app.profileSwitched", { name: profileName }), "info");
		} catch (err) {
			tab.profileName = profileName; // main-side switch already landed
			tabsBar.render();
			dialogs.notify(t("app.profileSwitchFailed", { name: profileName, error: errText(err) }), "error");
		}
		})();
	};
	const chatView = new ChatView($("#chat"));
	dialogs = new Dialogs($("#modal-root"), () => store.activeTabId);
	// The tab ports ask the user for a folder when the session's own machine has no
	// panel this window can show (a remote /cd names a path over there).
	bindTabPortPrompt((title, prefill, placeholder) => dialogs.promptLocal(title, prefill, placeholder));
	const composer = new Composer($("#composer"), (text, attachments, mode) => void sendPrompt(text, attachments, mode), dialogs);
	composer.setActions(tabActions);
	composer.onPickProfile(switchProfile);
	composerRef = composer;
	// The Files panel's row menu hands a path to the composer as an attachment.
	fileTree.onAttach = (entry) => composer.attachFromTree(entry);
	// Read-only pinned todo glance above the status strip, stacked vertically.
	const todoStrip = new TodoStrip($("#composer"));
	todoStripRef = todoStrip;
	const mainEl = $("#main");
	// In-session transcript find bar: floats over the chat pane's top-right
	// corner (#main is the positioning ancestor) and walks the active tab's rows.
	const messageSearch = new MessageSearch($("#chat"), { onFocusClose: () => composerRef?.focus() });
	messageSearchRef = messageSearch;

	// ⌘K command palette: the sidebar pill and the menu item both land here.
	// Rows are rebuilt per open against the active tab, so a command that needs
	// a session disappears when there is none instead of failing when run.
	const palette = new Palette(document.body, () => {
		const tab = store.activeTabId ? store.tabs.get(store.activeTabId) : undefined;
		const rows: PaletteRow[] = [
			{ group: t("palette.groupStart"), icon: "plus", label: t("palette.newTab"), kbd: "⌘N", run: () => void newTab() },
			{ group: t("palette.groupSession"), icon: "search", label: t("palette.searchSession"), kbd: "⌘F", run: () => messageSearch.open() },
			// A cowork tab's workspace is the point of the kind, so there is no folder
			// to change: the row is absent instead of present-and-refused.
			...(tab?.kind === "cowork"
				? []
				: [{ group: t("palette.groupSession"), icon: "folder", label: t("palette.changeFolder"), sub: "/cd", run: () => tab && tabActions.changeFolder(tab) }]),
			{ group: t("palette.groupSession"), icon: "fork", label: t("palette.cloneSession"), sub: t("palette.cloneSub"), run: () => tab && tabActions.clone(tab) },
			{ group: t("palette.groupSession"), icon: "fork", label: t("palette.forkMessage"), run: () => tab && tabActions.forkMessage(tab) },
			{ group: t("palette.groupSession"), icon: "fork", label: t("palette.rewind"), run: () => tab && tabActions.rewind(tab) },
			{ group: t("palette.groupSession"), icon: "export", label: t("palette.exportSession"), sub: "/export", run: () => tab && tabActions.exportSession(tab) },
			{ group: t("palette.groupSession"), icon: "import", label: t("palette.loadSession"), run: () => void loadSession() },
			{ group: t("palette.groupView"), icon: "panel", label: t("palette.toggleHistory"), kbd: "⌘B", run: () => sidebar.toggle() },
			// Only a cowork tab has no folder to show: its workspace is minted and the
			// kind is the point of it. A remote tab's Files panel browses the folder on
			// the machine that owns the session, so the row stays.
			...(tab?.kind === "cowork"
				? []
				: [{ group: t("palette.groupView"), icon: "panel", label: t("palette.toggleFiles"), kbd: "⌘⌥B", run: () => fileTree.toggle() }]),
			{ group: t("palette.groupView"), icon: "dot", label: t("palette.toggleBlocks"), kbd: "⌘⇧H", run: () => composer.toggleBlocks() },
			{ group: t("palette.groupView"), icon: "sun", label: t("palette.toggleTheme"), kbd: "⌘⇧L", run: () => toggleTheme() },
			{ group: t("palette.groupView"), icon: "search", label: t("palette.searchHistory"), kbd: "⌘⇧F", run: () => sidebar.focusSearch() },
			{ group: t("palette.groupGo"), icon: "gear", label: t("palette.settings"), kbd: "⌘,", run: () => void window.pi.openSubWindow("settings") },
			{ group: t("palette.groupGo"), icon: "cube", label: t("palette.packages"), kbd: "⌘⇧P", run: () => void window.pi.openSubWindow("settings", "Packages") },
			{ group: t("palette.groupGo"), icon: "info", label: t("palette.about"), run: () => void window.pi.openSubWindow("about") },
		];
		for (const item of store.history.slice(0, 6)) {
			rows.push({
				group: t("palette.groupHistory"),
				icon: "import",
				label: item.name || item.cwd.split("/").pop() || item.cwd,
				sub: item.cwd,
				run: () => void resumeSession(item).finally(() => sidebar.refresh()),
			});
		}
		return rows;
	});
	sidebar.onPalette = () => palette.toggle();

	// ---- Remote group (sidebar.ts) -----------------------------------------
	sidebar.onOpenRemote = (device, remoteTab) => void openRemoteTab(device.deviceId, device.name, remoteTab.remoteTabId, remoteTab.title);

	// `roam -p`: one prompt, answered by the machine itself. No tab is named and
	// none opens over there — the target runs it silently, so all this side gets
	// back is whether it accepted the prompt.
	sidebar.onPromptDevice = (device) => {
		void dialogs
			.promptLocal(t("remote.sendPrompt"), "", t("remote.sendPromptSub", { device: device.name }))
			.then(async (text) => {
				const prompt = text?.trim();
				if (!prompt) return;
				try {
					const ok = await window.pi.remotePromptDevice(device.deviceId, prompt);
					if (!ok) {
						dialogs.notify(
							t("app.sendFailed", { message: t("remote.pairUnreachable", { device: device.name }) }),
							"error",
						);
						return;
					}
					dialogs.notify(t("remote.promptSent", { device: device.name }), "ok", 5000);
				} catch (err) {
					dialogs.notify(t("app.sendFailed", { message: errText(err) }), "error");
				}
			});
	};

	// Pairing is started here (this is the machine that wants control) and the
	// other side shows the approval. The request waits up to 3 minutes there.
	sidebar.onPair = (deviceId) => {
		const name = store.remoteState?.peers.find((peer) => peer.deviceId === deviceId)?.name ?? t("remote.device");
		requestPair(deviceId, name);
	};

	// Blank launch state: the centered new-chat form replaces chat + composer
	// until a tab exists. Typed text is sent as the session's first prompt.
	// The blank state's own choices. Kept beside the pane (not in the store):
	// they describe the *next* session, not any open one. They are re-resolved
	// every time the pane appears (see refreshStartupDefaults below).
	let startupCwd = "";
	let startupProfile: string | null = null;
	let startupModel: string | null = null;
	let startupPermission: PermissionMode = "acceptEdits";
	const startupContext = (): NewChatContext => ({
		cwd: startupCwd,
		profile: startupProfile,
		model: startupModel,
		permission: startupPermission,
	});
	const profileEntries = async (): Promise<{ name: string; model: string | null }[]> => {
		const data = await window.pi.listProfiles();
		return Object.entries(data.profiles).map(([name, entry]) => ({ name, model: entry.model ?? null }));
	};
	const newChat = new NewChatForm($("#newchat"), {
		getContext: startupContext,
		pickFolder: async () => {
			const dir = await window.pi.pickDirectory();
			if (!dir) return null;
			// Profiles bind to directories: a new folder means a new profile.
			startupProfile = await resolveProfileForDir(dir);
			startupModel = (await profileEntries()).find((p) => p.name === startupProfile)?.model ?? null;
			return dir;
		},
		profiles: profileEntries,
		permissions: () =>
			PERMISSION_ORDER.map((mode) => {
				const ui = permissionUi(mode);
				return { mode, label: ui.chip, hint: ui.hint };
			}),
		start: (opts) => {
			startupProfile = opts.profile;
			startupPermission = opts.permission as PermissionMode;
			void startSession({ ...opts, kind: opts.kind }).then(() => newChat.clear());
		},
		// Shift+Tab / the card's menu cycle the permission themselves (there is no
		// tab to read); the host keeps the pick so a refresh within this appearance
		// does not snap the card back to the default mode.
		onPermission: (mode) => {
			startupPermission = mode as PermissionMode;
		},
		// Kind decides the profile. A cowork tab has no folder that could remember
		// one, so it runs under the app default (Settings → Profiles → "Make
		// default"); a project tab takes its folder's memory, which is what the
		// card showed before the switch.
		onKind: (kind) => {
			void (async () => {
				const profile = kind === "cowork" ? await defaultProfileName() : await resolveProfileForDir(startupCwd);
				startupProfile = profile;
				startupModel = (await profileEntries()).find((p) => p.name === profile)?.model ?? null;
				newChat.refresh();
			})();
		},
	});
	// A blank launch has no tab to read defaults from, so they come from the
	// host: the newest session's folder (else home), that folder's profile and
	// model, and the configured default permission mode. The pane keeps its own
	// kind across appearances, and the kind is what picks the profile — a pane
	// left on Cowork must come back under the app default, not the folder's
	// remembered profile (`startupCwd` means nothing to a cowork tab).
	async function refreshStartupDefaults(): Promise<void> {
		const [sessions, settings] = await Promise.all([window.pi.listSessions(), window.pi.getSettings()]);
		startupCwd = sessions[0]?.cwd ?? (await window.pi.homeDirectory());
		startupPermission = settings.defaultPermissionMode;
		const [profile, entries] = await Promise.all([
			newChat.currentKind === "cowork" ? defaultProfileName() : resolveProfileForDir(startupCwd),
			profileEntries(),
		]);
		startupProfile = profile;
		startupModel = entries.find((p) => p.name === profile)?.model ?? null;
		newChat.refresh();
	}
	function syncEmptyState(): void {
		const empty = store.order.length === 0;
		mainEl.classList.toggle("no-tabs", empty);
		if (empty) void refreshStartupDefaults();
		newChat.setVisible(empty);
		if (empty) newChat.focus();
	}

	store.on((event) => {
		switch (event.type) {
			case "tabs":
				tabsBar.render();
				chatView.showTab(store.activeTabId);
				composer.sync();
				syncEmptyState();
				// History rows carry the live/active highlight.
				sidebar.render();
				// The file tree follows the active tab (and its cwd after /cd).
				fileTree.sync();
				// Drop overlays of closed tabs, show the active tab's dialog.
				for (const tabId of dialogs.openTabIds()) {
					if (!store.tabs.has(tabId)) dialogs.removeTab(tabId);
				}
				dialogs.setActiveTab(store.activeTabId);
				break;
			case "active":
				tabsBar.render();
				chatView.showTab(store.activeTabId);
				composer.sync();
				syncEmptyState();
				sidebar.render();
				fileTree.sync();
				todoStrip.sync();
				// Focus the composer *before* activating the tab's dialog: a dialog's
				// activator puts focus on its own control, so doing this the other way
				// round handed the keyboard back to the composer and a visible question
				// took no keys.
				if (store.activeTabId) composer.focus();
				dialogs.setActiveTab(store.activeTabId);
				break;
			case "chat": {
				const tab = store.tabs.get(event.tabId);
				// Every chat render jumps to the transcript end (chat-view owns
				// the always-scroll-to-bottom policy).
				if (tab) chatView.refreshTools(tab);
				// Finalized messages carry usage/cost — refresh the status strip.
				if (event.tabId === store.activeTabId) composer.sync();
				// Agent tool calls create/edit/delete files — refresh the tree.
				if (event.tabId === store.activeTabId) fileTree.scheduleRefresh();
				break;
			}
			case "stream": {
				const tab = store.tabs.get(event.tabId);
				if (tab) chatView.renderStream(tab);
				break;
			}
			case "status":
			case "meta": {
				tabsBar.render();
				composer.sync();
				// status flips tab.streaming — the bash fold policy keys on it, so
				// the tool rows must rebuild when a turn starts or settles.
				if (event.type === "status") {
					const tab = store.tabs.get(event.tabId);
					if (tab) chatView.refreshTools(tab);
				}
				// meta keeps liveSessions (dots + active highlight) current.
				sidebar.render();
				// /cd and profile switches replace the session and its cwd.
				fileTree.sync();
				break;
			}
			case "tasks":
				todoStrip.sync();
				break;
			case "remote":
				// Peers, devices and the pending count live in the sidebar; the pane
				// (another window) subscribes to the same push on its own.
				sidebar.render();
				break;
			case "history":
				sidebar.scheduleRefresh();
				break;
		}
		// ChatView rebuilds rows on every transcript change, which drops the search
		// decoration; the find bar repaints (no-op while it is closed).
		messageSearch.schedule();
	});

	window.pi.onOpenSessionRequest((req) => void openSessionFromAgent(req));
	// A remote tab's frames come down the same channel as a local tab's; the
	// reducer that applies them differs only in what it does with `remote_prompt`.
	window.pi.onSessionEvent(({ tabId, event }) => {
		if (store.tabs.get(tabId)?.remote) store.applyRemoteEvent(tabId, event);
		else store.applyEvent(tabId, event);
	});
	// One snapshot per change: peers, controlled devices, pending asks, audit.
	// The approval card is derived from it too, so it is the single source of
	// truth for "is somebody waiting on me right now" — no separate channel.
	const applyRemote = (state: RemoteStateDTO): void => {
		store.applyRemoteState(state);
		dialogs.showPairing(state.pending[0]);
	};
	window.pi.onRemoteState(applyRemote);
	void window.pi
		.remoteState()
		.then(applyRemote)
		.catch((err) => console.warn("[remote] state unavailable", err));
	window.pi.onSessionStatus(({ tabId, isStreaming }) => store.applyStatus(tabId, isStreaming));
	window.pi.onSessionMeta(({ tabId, meta }) => store.applyMeta(tabId, meta));
	window.pi.onSessionTasks(({ tabId, tasks }) => store.applyTasks(tabId, tasks));
	window.pi.onDialogRequest((req) => dialogs.handleRequest(req));
	window.pi.onDialogNotify(({ message, type }) => dialogs.notify(message, type));
	// A TUI "panel" arrives as a card instead of a toast or a centred modal:
	// a command's config dump becomes an editable form, its row/status dump a
	// read-only list, and `ctx.ui.select` a picker whose answer resolves it.
	window.pi.onPanelShow(({ tabId, panel }) => store.addPanel(tabId, panel));
	window.pi.onProfilesChanged((data) => composer.setProfiles(data));
	// Theme changes anywhere (this window's rail/⌘⇧L, or Settings › Appearance)
	// re-sync the rail glyph — prefers-color-scheme alone cannot tell "System"
	// from a pinned override that matches the OS.
	window.pi.onThemeChanged((mode) => applyThemeMode(mode));
	// A package install/remove/update succeeded (main already dropped the
	// cached extension factories); offer to restart every open session so the
	// change takes effect.
	window.pi.onPackagesChanged(() => void restartAllSessions());
	window.pi.onMenuAction((action) => {
		switch (action.action) {
			case "new-tab":
				void newTab();
				break;
			case "command-palette":
				palette.toggle();
				break;
			case "close-active-tab": {
				const active = store.activeTabId;
				if (active) void closeTab(active);
				break;
			}
			case "prev-tab":
				selectTabByOffset(-1);
				break;
			case "next-tab":
				selectTabByOffset(1);
				break;
			case "toggle-sidebar":
				sidebarRef?.toggle();
				break;
			case "toggle-filetree":
				fileTreeRef?.toggle();
				break;
			case "toggle-theme":
				// ⌘⇧L is the rail's theme button: System → Daylight → Midnight.
				toggleTheme();
				break;
			case "toggle-blocks":
				composerRef?.toggleBlocks();
				break;
			case "edit-externally":
				// ⌘⌥E only acts while the chat box is focused — pressed anywhere
				// else (search bar, file tree, history panel) it is a no-op. The blank
				// launch pane has no tab, so its card is the box in question there.
				if (composerRef?.isFocused()) void composerRef.editExternally();
				else if (newChat.isFocused()) void newChat.editExternally();
				break;
			case "reload-history":
				void sidebarRef?.refresh();
				break;
			case "focus-composer":
				// With no tab open the composer is off screen and its focus() is a
				// no-op, so the chord lands on the blank launch card instead.
				if (newChat.isVisible()) newChat.focus();
				else composerRef?.focus();
				break;
			case "search-messages":
				messageSearch.open();
				break;
			case "search-history":
				sidebarRef?.focusSearch();
				break;
		}
	});

	window.addEventListener("pi:close-tab", ((e: Event) => {
		void closeTab((e as CustomEvent<{ tabId: string }>).detail.tabId);
	}) as EventListener);
	window.addEventListener("pi:new-tab", () => void newTab());
	window.addEventListener("pi:rename-tab", ((e: Event) => {
		const { tabId } = (e as CustomEvent<{ tabId: string }>).detail;
		const tab = store.tabs.get(tabId);
		if (tab) tabActions.rename(tab);
	}) as EventListener);
	window.addEventListener("focus", () => {
		void sidebar.refresh();
		void fileTreeRef?.refresh();
	});

	// Launches start blank: no tabs, no dialogs. Chats begin from the
	// new-chat form or File > New Chat (Cmd+N), which is where the folder
	// picker lives.
	void window.pi.listProfiles().then((data) => composer.setProfiles(data));
	void sidebar.refresh();
	fileTree.sync(); // starts hidden: no tabs at launch
	syncEmptyState();

	// Debug/automation hook: lets external drivers (CDP smoke) replicate the
	// newTab() flow (create tab + init store + ensure session) without the
	// native folder picker.
	(window as unknown as { __pi: { store: typeof store; search: MessageSearch } }).__pi = { store, search: messageSearch };
}

let dialogs: Dialogs;

init();
