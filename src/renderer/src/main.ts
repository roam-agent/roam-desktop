/**
 * Renderer bootstrap: wires the store to UI modules and the window.pi IPC
 * surface, and owns tab-level actions (new tab, close tab, resume, prompt).
 */

import type { EnsureResult, PermissionMode, SessionListItemDTO, TabKind, ThemeMode } from "../../shared/ipc-types.ts";
import "../styles.css";
import { ChatView } from "./chat-view.ts";
import { Composer, PERMISSION_ORDER, PERMISSION_UI, type TabActions } from "./composer.ts";
import { Dialogs } from "./dialogs.ts";
import { clampFiletreeWidth, FileTree } from "./filetree.ts";
import { formatKeyHints } from "./keyhints.ts";
import { NewChatForm, type NewChatContext } from "./new-chat.ts";
import { Palette, type PaletteRow } from "./palette.ts";
import { MessageSearch } from "./message-search.ts";
import { Rail } from "./rail.ts";
import { clampSidebarWidth, Sidebar } from "./sidebar.ts";
import { store, type TabState } from "./store.ts";
import { TabsBar } from "./tabs.ts";
import { installTooltip } from "./tooltip.ts";
import { installInlineCodeCopy, installSelectionCopy, setCodeBaseDir } from "./markdown.ts";
import { TodoStrip } from "./todo-strip.ts";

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
const NO_DEFAULT_PROFILE_MSG = formatKeyHints("No default profile — create one in Settings (⌘,) and click Set Default.");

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
		title: "New tab",
		message: "Pick the kind first — it decides whether there is a folder to choose at all.",
		confirmLabel: "Continue",
		items: [
			{
				id: "project",
				label: "Project tab",
				icon: "folder",
				description: "Works inside one folder. You pick the CWD next, and tools run there.",
				hint: "Folder",
			},
			{
				id: "cowork",
				label: "Cowork tab",
				icon: "sparkle",
				description: "No CWD to choose. Roam gives the tab a scratch workspace of its own.",
				hint: "No folder",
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
			dialogs.notify(NO_DEFAULT_PROFILE_MSG, "error");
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
			dialogs.notify(`Failed to start session: ${String((err as Error).message ?? err)}`, "error");
			return false;
		}
		return true;
	}
	// macOS native open panels ignore the dialog title, so the reason for the
	// pick lives in a toast under the sheet (see main pickDirectory title too).
	dialogs.notify("Select a folder for CWD — the chat will work inside it.", "info", 12000);
	// Cancelling the picker cancels the whole flow — silently reusing the live
	// tab's cwd would spawn a duplicate session in that folder.
	const dir = await window.pi.pickDirectory();
	if (!dir) return false;
	// The folder decides the profile: its remembered profile (the last
	// session launched there) beats the stored default.
	const profileName = await resolveProfileForDir(dir);
	if (!profileName) {
		dialogs.notify(NO_DEFAULT_PROFILE_MSG, "error");
		return false;
	}
	const desc = await window.pi.createTab({ cwd: dir, profileName });
	const tab = store.addTab(desc);
	try {
		const result = await window.pi.ensureSession(tab.tabId);
		store.applyEnsure(tab, result);
	} catch (err) {
		dialogs.notify(`Failed to start session: ${String((err as Error).message ?? err)}`, "error");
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
		dialogs.notify(NO_DEFAULT_PROFILE_MSG, "error");
		return;
	}
	const desc = await window.pi.createTab(cowork ? { kind: "cowork", profileName } : { cwd: opts.cwd, profileName });
	const tab = store.addTab(desc);
	try {
		const result = await window.pi.ensureSession(tab.tabId);
		store.applyEnsure(tab, result);
	} catch (err) {
		dialogs.notify(`Failed to start session: ${String((err as Error).message ?? err)}`, "error");
		return;
	}
	const applied = await window.pi.setPermissionMode(tab.tabId, opts.permission as PermissionMode);
	store.applyPermissionMode(tab.tabId, applied);
	if (opts.prompt || opts.attachments.length > 0) await sendPrompt(opts.prompt, opts.attachments);
}

async function closeTab(tabId: string): Promise<void> {
	// A running tab must be confirmed first: closing disposes the runtime,
	// which aborts the in-flight turn.
	if (store.tabs.get(tabId)?.streaming) {
		const ok = await dialogs.confirmLocal(
			"Close tab?",
			"The agent is still running in this tab. Closing it will abort the current turn."
		);
		if (!ok) return;
	}
	await window.pi.closeTab(tabId);
	store.removeTab(tabId);
}

/** Sidebar row ✕: confirm, then delete the transcript via the SDK. A session
 *  that is open in an idle tab gets that tab closed first; a session whose
 *  turn is still RUNNING may not be deleted at all — the main-side host
 *  keeps refusing live transcripts as a safety net either way. */
async function deleteHistorySession(item: SessionListItemDTO): Promise<void> {
	const tabId = store.liveSessions.get(item.id);
	const tab = tabId ? store.tabs.get(tabId) : undefined;
	if (tab?.streaming || tab?.compacting) {
		dialogs.notify("This session is still running — stop the agent before deleting it.", "error");
		return;
	}
	const title = (item.name || item.firstMessage || "(empty session)").replace(/\s+/g, " ").trim();
	const ok = await dialogs.confirmLocal(
		"Delete session?",
		tabId
			? `Delete "${title}"?\nThe open tab will be closed and the transcript removed permanently — this cannot be undone.`
			: `Delete "${title}"?\nThe transcript file is removed permanently — this cannot be undone.`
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
		dialogs.notify(`Delete failed: ${String((err as Error).message ?? err)}`, "error");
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
		const ok = await dialogs.confirmLocal(
			"Restart sessions?",
			`Packages changed. Restart ${count} open session${count === 1 ? "" : "s"} so the changes take effect?\nEach session resumes where it left off and drafts are kept; any running turn is aborted.`
		);
		if (!ok) {
			dialogs.notify("Package changes will take effect when a new session starts.", "info");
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
					dialogs.notify(`Failed to resume session: ${String((err as Error).message ?? err)}`, "error");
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
		"Session folder not found",
		[
			{ id: "continue", label: "Continue in a chosen folder… (the session moves there)" },
			{ id: "fork", label: "Fork into a chosen folder… (new session ID, original kept)" },
		],
		`Stored session working directory does not exist: ${missingCwd}`,
	);
	if (!choice) return null;
	const cwd = await window.pi.pickDirectory({ title: "Open session in", buttonLabel: "Open here" });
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
		dialogs.notify(NO_DEFAULT_PROFILE_MSG, "error");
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
		dialogs.notify(`Failed to resume session: ${String((err as Error).message ?? err)}`, "error");
		return "failed";
	}
	if (target.mode === "fork") dialogs.notify(`Forked into ${target.cwd}.`, "info");
	if (target.mode === "relocate") dialogs.notify(`Session moved to ${target.cwd}.`, "info");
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
			dialogs.notify(`Load failed: ${result.error}`, "error");
			return;
		}
		if (!result.id || !result.cwd || !result.path) return;
		const outcome = await resumeSession({ id: result.id, cwd: result.cwd, path: result.path });
		sidebarRef?.refresh();
		// A cancelled folder choice is not a failure: the archive is already in
		// History, so the user can open it there when they know where it goes.
		if (outcome === "opened") dialogs.notify("Session loaded and opened in a new tab.", "info");
		if (outcome === "cancelled") dialogs.notify("Session added to History; not opened.", "info");
	} catch (err) {
		dialogs.notify(`Load failed: ${String((err as Error).message ?? err)}`, "error");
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

async function sendPrompt(text: string, attachments: string[] = [], mode?: "steer" | "followUp"): Promise<void> {
	const tabId = store.activeTabId;
	if (!tabId) return;
	// Local echo: the SDK emits no event for user messages. A mode means the
	// prompt goes to the steering/follow-up queue, so the echo starts out
	// "pending" — invisible to queue reconciliation until the main process
	// confirms the send (a prompt racing auto-compaction is retried there and can
	// legitimately miss the queue for seconds), then "queued" under the expanded
	// text, "delivered" on consumption, or "dropped" if an abort discards it.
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
			dialogs.notify(`Send uncertain: ${message}`, "error");
			return;
		}
		store.removeEcho(tabId, echoId);
		composerRef?.restoreAttachments(attachments);
		dialogs.notify(`Send failed: ${message}`, "error");
	}
}

/** Apply the snapshot a session-replacing capability returns. */
function applyCapability(tabId: string, result: EnsureResult, action: string): void {
	if (result.cancelled) {
		dialogs.notify(`${action}: cancelled.`, "info");
		return;
	}
	store.replaceSnapshot(tabId, result);
	if (result.editorText) composerRef?.loadText(result.editorText);
}

async function runCapability(tabId: string, action: string, fn: () => Promise<EnsureResult>): Promise<void> {
	try {
		applyCapability(tabId, await fn(), action);
	} catch (err) {
		dialogs.notify(`${action} failed: ${String((err as Error).message ?? err)}`, "error");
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
		dialogs.notify("No user messages in this session yet.", "info");
		return undefined;
	}
	const items = targets.map((target, index) => {
		// A prompt is often several lines (a pasted stack trace, a bullet list):
		// collapse it to one run of words before splitting it across the two lines.
		const text = target.text.replace(/\s+/g, " ").trim();
		const [head, tail] = splitPreview(text || "(empty message)", PICKER_NAME_CHARS);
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
		void (async () => {
			const name = await dialogs.promptLocal("Session name", tab.meta?.sessionName ?? "", "e.g. refactor auth flow");
			if (name === undefined) return;
			try {
				await window.pi.renameSession(tab.tabId, name);
			} catch (err) {
				dialogs.notify(`Rename failed: ${String((err as Error).message ?? err)}`, "error");
			}
		})();
	},
	clone(tab: TabState): void {
		void runCapability(tab.tabId, "Clone", () => window.pi.clone(tab.tabId));
	},
	changeFolder(tab: TabState): void {
		// The workspace is the point of a cowork tab, and the host refuses /cd there
		// anyway; asking for a folder first would only throw away the user's pick.
		if (tab.kind === "cowork") {
			dialogs.notify("No folder to change — a cowork tab works in its own scratch workspace. Open a project tab to pick one.", "info", 5000);
			return;
		}
		void (async () => {
			const dir = await window.pi.pickDirectory();
			if (!dir) return;
			await runCapability(tab.tabId, "Change folder", () => window.pi.cd(tab.tabId, dir));
		})();
	},
	forkMessage(tab: TabState): void {
		void (async () => {
			try {
				const entryId = await pickMessageTarget(tab, {
					title: "Fork from a message",
					icon: "fork",
					message:
						"This tab switches to a branch that ends just before the message you pick — that message comes back to the composer, ready to edit and send again. The original session stays in your history.",
					confirmLabel: "Fork",
				});
				if (!entryId) return;
				await runCapability(tab.tabId, "Fork", () => window.pi.forkFromMessage(tab.tabId, entryId));
			} catch (err) {
				dialogs.notify(`Fork failed: ${String((err as Error).message ?? err)}`, "error");
			}
		})();
	},
	rewind(tab: TabState): void {
		void (async () => {
			try {
				const entryId = await pickMessageTarget(tab, {
					title: "Rewind to a message",
					icon: "refresh",
					message:
						"The session goes back to just before the message you pick and everything after it is dropped. The message comes back to the composer, ready to edit and send again.",
					confirmLabel: "Rewind",
				});
				if (!entryId) return;
				const summarize = await dialogs.confirmLocal("Rewind session", "Summarize the dropped messages into a branch summary? (Cancel = rewind without summarizing)");
				await runCapability(tab.tabId, "Rewind", () => window.pi.rewind(tab.tabId, entryId, summarize));
			} catch (err) {
				dialogs.notify(`Rewind failed: ${String((err as Error).message ?? err)}`, "error");
			}
		})();
	},
	createAgentsMd(tab: TabState): void {
		store.setActive(tab.tabId);
		void sendPrompt("/init");
	},
	exportSession(tab: TabState, outputPath?: string): void {
		void (async () => {
			try {
				const result = await window.pi.exportSession(tab.tabId, outputPath);
				if (result.cancelled) return;
				if (result.error) {
					dialogs.notify(`Export failed: ${result.error}`, "error");
					return;
				}
				// TUI parity (/export prints into the transcript): the confirmation
				// is a chat notice with the dumped path as a copyable snippet.
				store.addNotice(tab.tabId, `Exported session to \`${result.path}\``);
			} catch (err) {
				dialogs.notify(`Export failed: ${String((err as Error).message ?? err)}`, "error");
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
		void (async () => {
		try {
			const result = await window.pi.setTabProfile(tab.tabId, profileName);
			tab.profileName = profileName; // before the "tabs" render inside
			applyCapability(tab.tabId, result, "Profile switch");
			dialogs.notify(`Tab switched to profile '${profileName}'.`, "info");
		} catch (err) {
			tab.profileName = profileName; // main-side switch already landed
			tabsBar.render();
			dialogs.notify(`Switch to profile '${profileName}' failed: ${String((err as Error).message ?? err)}`, "error");
		}
		})();
	};
	const chatView = new ChatView($("#chat"));
	dialogs = new Dialogs($("#modal-root"), () => store.activeTabId);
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
			{ group: "Start", icon: "plus", label: "New session", kbd: "⌘N", run: () => void newTab() },
			{ group: "Session", icon: "search", label: "Search this session", kbd: "⌘F", run: () => messageSearch.open() },
			// A cowork tab's workspace is the point of the kind, so there is no folder
			// to change: the row is absent instead of present-and-refused.
			...(tab?.kind === "cowork"
				? []
				: [{ group: "Session", icon: "folder", label: "Change folder…", sub: "/cd", run: () => tab && tabActions.changeFolder(tab) }]),
			{ group: "Session", icon: "fork", label: "Clone session", sub: "branch copy", run: () => tab && tabActions.clone(tab) },
			{ group: "Session", icon: "fork", label: "Fork from message…", run: () => tab && tabActions.forkMessage(tab) },
			{ group: "Session", icon: "fork", label: "Rewind to message…", run: () => tab && tabActions.rewind(tab) },
			{ group: "Session", icon: "export", label: "Export session…", sub: "/export", run: () => tab && tabActions.exportSession(tab) },
			{ group: "Session", icon: "import", label: "Load session…", run: () => void loadSession() },
			{ group: "View", icon: "panel", label: "Toggle history", kbd: "⌘B", run: () => sidebar.toggle() },
			// Same rule as /cd next to it: the Files panel browses the tab's folder, and
			// a cowork tab has none, so the row is absent rather than dead.
			...(tab?.kind === "cowork"
				? []
				: [{ group: "View", icon: "panel", label: "Toggle files", kbd: "⌘⌥B", run: () => fileTree.toggle() }]),
			{ group: "View", icon: "dot", label: "Toggle work blocks", kbd: "⌘⇧H", run: () => composer.toggleBlocks() },
			{ group: "View", icon: "sun", label: "Toggle theme", kbd: "⌘⇧L", run: () => toggleTheme() },
			{ group: "View", icon: "search", label: "Search history", kbd: "⌘⇧F", run: () => sidebar.focusSearch() },
			{ group: "Go", icon: "gear", label: "Settings…", kbd: "⌘,", run: () => void window.pi.openSubWindow("settings") },
			{ group: "Go", icon: "cube", label: "Packages…", kbd: "⌘⇧P", run: () => void window.pi.openSubWindow("settings", "Packages") },
			{ group: "Go", icon: "info", label: "About Roam", run: () => void window.pi.openSubWindow("about") },
		];
		for (const item of store.history.slice(0, 6)) {
			rows.push({
				group: "History",
				icon: "import",
				label: item.name || item.cwd.split("/").pop() || item.cwd,
				sub: item.cwd,
				run: () => void resumeSession(item).finally(() => sidebar.refresh()),
			});
		}
		return rows;
	});
	sidebar.onPalette = () => palette.toggle();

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
			PERMISSION_ORDER.map((mode) => ({
				mode,
				label: PERMISSION_UI[mode].chip,
				hint: PERMISSION_UI[mode].hint,
			})),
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
			case "history":
				sidebar.scheduleRefresh();
				break;
		}
		// ChatView rebuilds rows on every transcript change, which drops the search
		// decoration; the find bar repaints (no-op while it is closed).
		messageSearch.schedule();
	});

	window.pi.onSessionEvent(({ tabId, event }) => store.applyEvent(tabId, event));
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
