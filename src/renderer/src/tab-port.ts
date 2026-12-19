/**
 * One interface for the two places a session can live.
 *
 * A local tab's session runs in this app's main process, so its folders, skills,
 * slash commands, name, clone, `/cd` and `/export` are one IPC call away. A
 * remote tab is a *view* of a session running on another machine: the same
 * answers exist, but they arrive over the LAN from the machine that owns the
 * session — and two of them cannot mean the same thing here (Finder cannot open
 * a path that only exists over there, and a file picked on this disk cannot ride
 * a prompt that crosses the wire as text).
 *
 * So panels and menus ask a TabPort instead of asking which kind of tab they are
 * looking at:
 *
 *     const port = tabPort(store.active);
 *     await port.listDir(rel);
 *
 * Capability flags (`localFiles`, `canAttach`) stay separate from the operations
 * on purpose: a caller that has to *shape* itself differently (the Files panel
 * drops its Reveal row, the composer greys the paperclip) asks what the port can
 * do; a caller that just wants the answer asks for it.
 */

import type {
	CommandDTO,
	EnsureResult,
	ListDirResultDTO,
	QueueDTO,
	RemoteTabRefDTO,
	SessionExportResultDTO,
	SkillDTO,
} from "../../shared/ipc-types.ts";
import { t } from "../../shared/i18n/index.ts";
import { isRemoteTab, type TabState } from "./store.ts";

/** A modal text input, injected by the app (the dialogs module owns the overlay).
 *  Kept as one hook so this module never imports the dialog stack back. */
type PromptFn = (title: string, prefill: string, placeholder: string) => Promise<string | undefined>;
let promptFn: PromptFn | null = null;

/** Wired once at startup (main.ts owns the Dialogs instance). */
export function bindTabPortPrompt(fn: PromptFn): void {
	promptFn = fn;
}

/** A prompt's "choose a folder": this machine's native panel, or a modal input
 *  for a folder on a computer whose picker we cannot show. */
export interface FolderChange {
	/** The folder the session really works in after the move (the target
	 *  resolves `~` and relative paths itself, so it has the last word). */
	reached: string;
	/** Snapshot to apply in this window, or null when the change happened on the
	 *  other machine (its own push brings the new cwd and title back). */
	apply: EnsureResult | null;
}

export interface TabPort {
	readonly tabId: string;
	/** True when the session lives on another machine. */
	readonly remote: boolean;
	/** Name of the machine that owns the session ("" when it is this one). */
	readonly deviceName: string;
	/** The folder this session works in — the target's path for a remote tab. */
	readonly cwd: string;
	/** Paths can be handed to this machine's Finder and file dialogs. */
	readonly localFiles: boolean;
	/** A file picked here can ride the next prompt. */
	readonly canAttach: boolean;

	listDir(subpath: string, prefix?: string): Promise<ListDirResultDTO>;
	listCommands(): Promise<CommandDTO[]>;
	listSkills(): Promise<SkillDTO[]>;
	rename(name: string): Promise<void>;
	/** Clone in place. A local clone returns the snapshot to apply here; a
	 *  remote one leaves the fork on that machine and returns null. */
	clone(): Promise<EnsureResult | null>;
	chooseFolder(): Promise<string | null>;
	cd(dirPath: string): Promise<FolderChange>;
	exportSession(outputPath?: string): Promise<SessionExportResultDTO>;
	abort(): Promise<void>;
	/** The steering queue lives in the host that runs the turn: nothing to drop
	 *  on a remote tab (`null`). */
	clearQueue(): Promise<QueueDTO | null>;
	reveal(absPath: string): Promise<void>;
}

class LocalPort implements TabPort {
	readonly remote = false;
	readonly deviceName = "";
	readonly localFiles = true;
	readonly canAttach = true;

	constructor(private readonly tab: TabState) {}

	get tabId(): string {
		return this.tab.tabId;
	}

	get cwd(): string {
		return this.tab.cwd;
	}

	listDir(subpath: string, prefix?: string): Promise<ListDirResultDTO> {
		return window.pi.listDir(this.tab.tabId, subpath, prefix);
	}

	listCommands(): Promise<CommandDTO[]> {
		return window.pi.listCommands(this.tab.tabId);
	}

	listSkills(): Promise<SkillDTO[]> {
		return window.pi.listSkills(this.tab.tabId);
	}

	async rename(name: string): Promise<void> {
		await window.pi.renameSession(this.tab.tabId, name);
	}

	async clone(): Promise<EnsureResult | null> {
		return window.pi.clone(this.tab.tabId);
	}

	async chooseFolder(): Promise<string | null> {
		return (await window.pi.pickDirectory()) ?? null;
	}

	async cd(dirPath: string): Promise<FolderChange> {
		// cd() returns a fresh snapshot: /cd replaces the session under the same tab.
		return { reached: dirPath, apply: await window.pi.cd(this.tab.tabId, dirPath) };
	}

	async exportSession(outputPath?: string): Promise<SessionExportResultDTO> {
		return window.pi.exportSession(this.tab.tabId, outputPath);
	}

	abort(): Promise<void> {
		return window.pi.abort(this.tab.tabId);
	}

	clearQueue(): Promise<QueueDTO> {
		return window.pi.clearQueue(this.tab.tabId);
	}

	async reveal(absPath: string): Promise<void> {
		await window.pi.revealPath(absPath);
	}
}

class RemotePort implements TabPort {
	readonly remote = true;
	readonly localFiles = false;
	readonly canAttach = false;

	constructor(private readonly tab: TabState & { remote: RemoteTabRefDTO }) {}

	get tabId(): string {
		return this.tab.tabId;
	}

	get deviceName(): string {
		return this.tab.remote.deviceName;
	}

	get cwd(): string {
		return this.tab.remote.cwd ?? "";
	}

	listDir(subpath: string, prefix?: string): Promise<ListDirResultDTO> {
		return window.pi.remoteListDir(this.tab.tabId, subpath, prefix);
	}

	/** The target's slash commands are not on the wire. A typed "/…" is sent as
	 *  prompt text and runs on that machine, which is where `/init` comes from. */
	listCommands(): Promise<CommandDTO[]> {
		return Promise.resolve([] as CommandDTO[]);
	}

	listSkills(): Promise<SkillDTO[]> {
		return window.pi.remoteSkills(this.tab.tabId);
	}

	async rename(name: string): Promise<void> {
		await window.pi.remoteRename(this.tab.tabId, name);
	}

	async clone(): Promise<EnsureResult | null> {
		// The fork is a new tab on *that* machine: it never crosses the wire, so
		// there is nothing here to apply.
		await window.pi.remoteClone(this.tab.tabId);
		return null;
	}

	async chooseFolder(): Promise<string | null> {
		// No native folder panel for another computer: the path is typed here and
		// resolved there (`~` included), so the field starts at the folder the
		// session is in now.
		const typed = await promptFn?.(t("remote.cdTitle", { device: this.deviceName }), this.cwd, "/Users/… or ~/…");
		const dir = typed?.trim();
		return dir ? dir : null;
	}

	async cd(dirPath: string): Promise<FolderChange> {
		return { reached: await window.pi.remoteCd(this.tab.tabId, dirPath), apply: null };
	}

	async exportSession(outputPath?: string): Promise<SessionExportResultDTO> {
		// Nothing is chosen here (no dialog can browse that disk): without an
		// argument the target writes to its own default export path and reports it.
		return { cancelled: false, path: await window.pi.remoteExport(this.tab.tabId, outputPath) };
	}

	abort(): Promise<void> {
		return window.pi.remoteAbort(this.tab.tabId);
	}

	async clearQueue(): Promise<null> {
		return null;
	}

	async reveal(): Promise<void> {
		/* nothing on this machine to show — callers check localFiles first */
	}
}

/** The port for a tab, or null when there is no tab to ask. */
export function tabPort(tab: TabState | undefined): TabPort | null {
	if (!tab) return null;
	return isRemoteTab(tab) ? new RemotePort(tab) : new LocalPort(tab);
}