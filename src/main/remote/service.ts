/**
 * The Remote feature's glue: one object that owns the switches, the identity,
 * the UDP beacon, the HTTP server a peer talks to, and the client this machine
 * uses to drive a peer. main/index.ts constructs it once and forwards the
 * `window.pi.remote*` calls here; the renderer never talks to the network.
 *
 * Three ideas hold the design together:
 *
 *  - **Two roles, one object.** A Roam desktop is a target (server) and a
 *    controller (client) at the same time, exactly like the CLI is both a
 *    session host and a caller. The server speaks only for tabs that are
 *    already open; the client only drives tabs a human here opened.
 *  - **Durable state lives on disk** (`~/.roam-desktop/remote/*.json`, written
 *    by RemoteStore), not in this object. Everything here is a cache rebuilt
 *    from those files at launch, so a crash costs a beacon interval and never
 *    a grant.
 *  - **The renderer gets whole snapshots.** `state()` is one object — self,
 *    peers, devices, audit, pending — pushed on every change. A half-applied
 *    update would paint a token that no longer exists.
 *
 * Remote tabs are a renderer concept: `attach()` starts the event stream here
 * and hands events to the window under a tab id this machine owns, but nothing
 * in this file creates a SessionHost tab.
 */

import type {
	ChatMessageDTO,
	EnsureResult,
	ListDirResultDTO,
	RemoteAuditDTO,
	RemoteKnownDeviceDTO,
	RemotePairResultDTO,
	RemotePeerDTO,
	RemoteSelfDTO,
	RemoteStateDTO,
	RemoteTabDTO,
	SanitizedEvent,
	SessionMetaDTO,
	SkillDTO,
} from "../../shared/ipc-types.ts";
import { IPC } from "../../shared/ipc-types.ts";
import { RemoteClient, type PairOutcome, type PeerInfo, type StreamEvent } from "./client.ts";
import { Discovery, type DiscoveredPeer } from "./discovery.ts";
import { advertisedAddress, computerName, lanAddress, newDeviceId, osLabel } from "./identity.ts";
import { RemoteStore, type BlockedRecord, type ControlRecord, type PeerRecord, type TokenRecord } from "./remote-store.ts";
import { RemoteServer, type PairingAsk, type PairingAnswer, type ServerIdentity, type ServerTabInfo } from "./server.ts";

/** What the service needs from the app shell. Kept narrow so a harness can fake it. */
export interface RemoteHost {
	/** Tabs as a peer sees them: title, folder, kind, busy. */
	openTabs(): {
		tabId: string;
		title: string;
		cwd: string;
		kind: "project" | "cowork";
		running: boolean;
	}[];
	hasTab(tabId: string): boolean;
	snapshotOf(tabId: string): ChatMessageDTO[] | null;
	onRemoteEvent(tabId: string, listener: (event: SanitizedEvent) => void): () => void;
	onRemoteTabsChanged(listener: () => void): () => void;
	prompt(tabId: string, text: string): Promise<unknown>;
	abort(tabId: string): Promise<unknown>;
	/** One directory level of that tab's folder **on this machine** — what a
	 *  controlling window's Files panel and `@` menu paint. */
	listDir(tabId: string, subpath: string, prefix?: string): Promise<ListDirResultDTO>;
	/** The skills that tab's session sees (installed on this machine). */
	listSkills(tabId: string): Promise<SkillDTO[]>;
	renameSession(tabId: string, name: string): Promise<void>;
	/** Fork to a sibling tab here — a clone never crosses machines. */
	clone(tabId: string): Promise<unknown>;
	cd(tabId: string, dirPath: string): Promise<unknown>;
	exportSession(tabId: string, outputPath: string): Promise<string>;
	defaultSessionExportPath(tabId: string): Promise<string>;
	/** `roam -p` on this machine: runs the prompt silently, with no tab. */
	remoteControlPrompt(text: string): Promise<void>;
}

export interface RemoteServiceDeps {
	host: RemoteHost;
	/** Version shown on the approval card of the other machine. */
	version: string;
	/** Sends a push payload to the main window (`webContents.send`). */
	send(channel: string, payload: unknown): void;
	/** Read the four desktop keys (remoteEnabled, remoteName, the two ports). */
	settings(): {
		remoteEnabled: boolean;
		remoteName: string;
		remotePort: number;
		remoteDiscoverPort: number;
	};
	/** Write whichever keys the change touched (AppSettings marks them dirty). */
	applySettings(patch: { enabled?: boolean; name?: string; port?: number; discoverPort?: number }): void;
	/** Persist the settings after a change (debounced by AppSettings). */
	saveSettings(): void;
	store?: RemoteStore;
	log?(line: string): void;
}

/** Audit lines kept in memory (the pane shows the newest 200). */
const AUDIT_CAP = 200;
/** Beacon sweep: one state push per burst of beacons, not one per datagram. */
const STATE_DEBOUNCE_MS = 120;
/** How often a controlled device's tab list is re-polled while it is online. */
const TAB_REFRESH_MS = 20_000;
/** Peers are re-written to disk at most this often. */
const PEER_WRITE_MS = 5_000;

/** One locally-open tab that shows a session living on another machine. */
interface Attached {
	deviceId: string;
	remoteTabId: string;
	deviceName: string;
	/** Stops the event stream (and its reconnect loop). */
	close(): void;
}

export class RemoteService {
	private readonly store: RemoteStore;
	private identity: { deviceId: string; name: string } | null = null;
	private server: RemoteServer;
	private discovery: Discovery;
	private client: RemoteClient;
	private readonly auditLines: RemoteAuditDTO[] = [];
	private readonly attached = new Map<string, Attached>();
	/** `send` callbacks of the SSE streams the server currently holds. */
	private readonly remoteSends = new Map<string, Set<(event: Record<string, unknown>) => void>>();
	/** Last tab list / reachability per controlled device. */
	private readonly deviceTabs = new Map<string, RemoteTabDTO[]>();
	private readonly deviceOnline = new Map<string, boolean>();
	private readonly deviceError = new Map<string, string>();
	private stateTimer: NodeJS.Timeout | null = null;
	private pairExpiryTimer: NodeJS.Timeout | null = null;
	private tabRefreshTimer: NodeJS.Timeout | null = null;
	private unsubscribeTabs: (() => void) | null = null;
	private stopped = true;
	private lastPeersWrite = 0;
	private lastPeersKey = "";
	/** UDP port the live Discovery object bound (it is fixed at construction). */
	private boundDiscoverPort = 0;

	constructor(private readonly deps: RemoteServiceDeps) {
		this.store = deps.store ?? new RemoteStore();
		this.server = this.buildServer();
		this.discovery = this.buildDiscovery();
		this.boundDiscoverPort = this.deps.settings().remoteDiscoverPort;
		this.client = this.buildClient();
	}

	// ---- lifecycle ---------------------------------------------------------

	/** Bind the listener and start beacons when the master switch is on. */
	async start(): Promise<void> {
		this.stopped = false;
		this.ensureIdentity();
		if (this.unsubscribeTabs === null) {
			this.unsubscribeTabs = this.deps.host.onRemoteTabsChanged(() => this.scheduleState());
		}
		await this.applyNetwork();
		this.scheduleState(0);
	}

	/** Tear the listener, the beacon and every stream down (quit, or switch off). */
	async stop(): Promise<void> {
		this.stopped = true;
		this.clearTimers();
		this.unsubscribeTabs?.();
		this.unsubscribeTabs = null;
		for (const entry of [...this.attached.values()]) entry.close();
		this.attached.clear();
		this.remoteSends.clear();
		this.client.close();
		this.discovery.stop();
		await this.server.stop();
	}

	/** True while the listener is answering (the pane's status pill). */
	get listening(): boolean {
		return this.server.listening;
	}

	// ---- the pane and the sidebar -----------------------------------------

	/** One snapshot: this device, peers, controlled devices, audit, pending asks. */
	state(): RemoteStateDTO {
		return {
			self: this.selfDTO(),
			peers: this.peerDTOs(),
			devices: this.deviceDTOs(),
			// Oldest first; the pane reverses it for display.
			audit: [...this.auditLines].reverse(),
			pending: this.server.pendingAsks().map(toAskDTO),
		};
	}

	// ---- settings actions --------------------------------------------------

	async setEnabled(enabled: boolean): Promise<RemoteStateDTO> {
		this.deps.applySettings({ enabled });
		this.deps.saveSettings();
		await this.applyNetwork();
		return this.state();
	}

	async setName(name: string): Promise<RemoteStateDTO> {
		this.deps.applySettings({ name: name.trim().slice(0, 64) });
		this.deps.saveSettings();
		// The name rides in the beacon and in `/v1/info`; re-announce so peers
		// relabel their rows now instead of at the next interval.
		this.discovery.announce();
		return this.state();
	}

	async setPorts(port: number, discoverPort: number): Promise<RemoteStateDTO> {
		const apiPort = clampPort(port, this.deps.settings().remotePort);
		const beaconPort = clampPort(discoverPort, this.deps.settings().remoteDiscoverPort);
		this.deps.applySettings({ port: apiPort, discoverPort: beaconPort });
		this.deps.saveSettings();
		await this.applyNetwork();
		return this.state();
	}

	/** Send a discovery probe now (the pane's "Scan again"). */
	rescan(): RemoteStateDTO {
		this.discovery.rescan();
		this.refreshDevices();
		return this.state();
	}

	// ---- pairing, from this machine's side (the target) --------------------

	answerPairing(pairingId: string, answer: PairingAnswer): RemoteStateDTO {
		const ask = this.server.pendingAsks().find((entry) => entry.pairingId === pairingId);
		this.server.answerPairing(pairingId, answer);
		if (answer === "block" && ask) {
			const blocked = this.store.readBlocked().filter((entry) => entry.deviceId !== ask.deviceId);
			blocked.push({ deviceId: ask.deviceId, name: ask.name, host: ask.host, at: Date.now() });
			this.store.writeBlocked(blocked);
			// A block also drops whatever grant that device still held.
			const kept = this.store.readTokens().filter((token) => token.deviceId !== ask.deviceId);
			if (kept.length !== this.store.readTokens().length) {
				this.store.writeTokens(kept);
				this.server.closeStreams();
			}
		}
		this.scheduleState(0);
		return this.state();
	}

	/** Drop the token this machine minted for one device. */
	revoke(deviceId: string): RemoteStateDTO {
		const tokens = this.store.readTokens();
		const kept = tokens.filter((token) => token.deviceId !== deviceId);
		if (kept.length !== tokens.length) {
			this.store.writeTokens(kept);
			// Every open stream was authenticated against the old list; closing
			// them all is the crude but self-healing way to apply a revoke (the
			// other controllers reconnect and get a fresh 401 if they were it).
			this.server.closeStreams();
			const name = tokens.find((token) => token.deviceId === deviceId)?.name ?? deviceId;
			this.audit({ kind: "token_revoked", deviceId, deviceName: name, inbound: false });
		}
		return this.state();
	}

	revokeAll(): RemoteStateDTO {
		const tokens = this.store.readTokens();
		this.store.writeTokens([]);
		if (tokens.length > 0) this.server.closeStreams();
		for (const token of tokens) {
			this.audit({ kind: "token_revoked", deviceId: token.deviceId, deviceName: token.name, inbound: false });
		}
		return this.state();
	}

	unblock(deviceId: string): RemoteStateDTO {
		const blocked = this.store.readBlocked();
		const kept = blocked.filter((entry) => entry.deviceId !== deviceId);
		if (kept.length !== blocked.length) this.store.writeBlocked(kept);
		return this.state();
	}

	// ---- pairing, from the controlling side --------------------------------

	async pair(deviceId: string): Promise<RemotePairResultDTO> {
		const peer = this.peerAddress(deviceId);
		if (!peer) {
			return { status: "unreachable", error: "That device is not visible on this network." };
		}
		const self = this.peerInfo();
		const outcome: PairOutcome = await this.client.pair(peer.address, peer.port, self);
		if (!outcome.ok) {
			this.audit({
				kind: "pair_sent",
				deviceId,
				deviceName: peer.name,
				detail: outcome.detail,
				inbound: false,
			});
			return { status: mapPairFailure(outcome.status), error: outcome.detail };
		}
		const device = outcome.device;
		this.deviceOnline.set(device.deviceId, true);
		this.deviceError.delete(device.deviceId);
		this.audit({ kind: "pair_sent", deviceId, deviceName: device.name, detail: outcome.scope, inbound: false });
		// A one-shot grant dies on the first authenticated request, and the tab
		// refresh below *is* one. Leave it unspent so the user's own first action
		// (looking at the device, opening a session) gets to use it.
		if (outcome.scope !== "once") void this.refreshDevice(device.deviceId);
		return { status: "approved", device: this.deviceDTO(device) };
	}

	/** Forget our own token for a device: the group leaves the sidebar. */
	forgetDevice(deviceId: string): RemoteStateDTO {
		this.client.forget(deviceId);
		this.deviceTabs.delete(deviceId);
		this.deviceOnline.delete(deviceId);
		this.deviceError.delete(deviceId);
		for (const [tabId, entry] of [...this.attached.entries()]) {
			if (entry.deviceId === deviceId) {
				entry.close();
				this.attached.delete(tabId);
			}
		}
		return this.state();
	}

	async refreshTabs(deviceId: string): Promise<RemoteKnownDeviceDTO | null> {
		await this.refreshDevice(deviceId);
		const device = this.client.device(deviceId);
		return device ? this.deviceDTO(device) : null;
	}

	// ---- driving a peer's tab from this machine ----------------------------

	/**
	 * Attach a renderer tab id to one of that device's tabs: replay the branch
	 * as its transcript and keep the event stream open under the same tab id.
	 * The tab is renderer-only — no SessionHost tab exists for it.
	 */
	async attach(tabId: string, deviceId: string, remoteTabId: string): Promise<EnsureResult> {
		const device = this.client.device(deviceId);
		if (!device) throw new Error("This machine has no grant for that device.");
		this.attached.get(tabId)?.close();
		const messages = await this.client.snapshot(deviceId, remoteTabId);
		const entry: Attached = {
			deviceId,
			remoteTabId,
			deviceName: device.name,
			close: () => {},
		};
		entry.close = this.client.subscribe(deviceId, remoteTabId, (message) => this.forward(tabId, entry, message));
		this.attached.set(tabId, entry);
		const known = this.deviceTabs.get(deviceId)?.find((tab) => tab.remoteTabId === remoteTabId);
		this.scheduleState(0);
		return { meta: this.remoteMeta(deviceId, device.name, remoteTabId, known), messages };
	}

	detach(tabId: string): void {
		const entry = this.attached.get(tabId);
		if (!entry) return;
		entry.close();
		this.attached.delete(tabId);
		this.scheduleState(0);
	}

	async promptTab(tabId: string, text: string): Promise<void> {
		const entry = this.attached.get(tabId);
		if (!entry) throw new Error("This tab is not attached to a remote device.");
		const ok = await this.client.prompt(entry.deviceId, entry.remoteTabId, text);
		if (!ok) throw new Error("The other machine refused that prompt.");
	}

	async abortTab(tabId: string): Promise<void> {
		const entry = this.attached.get(tabId);
		if (!entry) return;
		await this.client.abort(entry.deviceId, entry.remoteTabId);
	}

	// ---- that tab's own surroundings, asked of the machine that owns them ----

	/**
	 * One directory level of a remote tab's folder. Everything here names the
	 * *remote* tab: this machine holds no folder to list and no session to change,
	 * so each call is a request over the wire and the answer is painted as-is.
	 */
	async listDir(tabId: string, subpath: string, prefix = ""): Promise<ListDirResultDTO> {
		const entry = this.attached.get(tabId);
		if (!entry) return { entries: [], truncated: false };
		return this.client.listDir(entry.deviceId, entry.remoteTabId, subpath, prefix);
	}

	async skills(tabId: string): Promise<SkillDTO[]> {
		const entry = this.attached.get(tabId);
		if (!entry) return [];
		return this.client.skills(entry.deviceId, entry.remoteTabId);
	}

	/** Rename the session where it lives, then re-read that device's tab list so
	 *  this window's tab and sidebar row show the new name. */
	async renameTab(tabId: string, name: string): Promise<void> {
		const entry = this.require(tabId);
		await this.client.rename(entry.deviceId, entry.remoteTabId, name);
		void this.refreshDevice(entry.deviceId);
	}

	/** Clone on the target only: the fork is a tab on **that** machine and this
	 *  window merely learns about it on the next tab poll. */
	async cloneTab(tabId: string): Promise<void> {
		const entry = this.require(tabId);
		await this.client.clone(entry.deviceId, entry.remoteTabId);
		await this.refreshDevice(entry.deviceId);
	}

	/** `/cd` where the session lives; resolves the folder it moved to there. */
	async cdTab(tabId: string, dirPath: string): Promise<string> {
		const entry = this.require(tabId);
		const cwd = await this.client.cd(entry.deviceId, entry.remoteTabId, dirPath);
		await this.refreshDevice(entry.deviceId);
		return cwd;
	}

	/** Write the session out on the machine that owns it; resolves that path. */
	async exportTab(tabId: string, outputPath?: string): Promise<string> {
		const entry = this.require(tabId);
		return this.client.exportSession(entry.deviceId, entry.remoteTabId, outputPath ?? "");
	}

	private require(tabId: string): Attached {
		const entry = this.attached.get(tabId);
		if (!entry) throw new Error("This tab is not attached to a remote device.");
		return entry;
	}

	/** `roam -p` on another machine: it runs the prompt silently, with no tab of
	 *  its own, so `true` means the target accepted it. The attempt is audited
	 *  either way — a refused prompt is still something this machine asked for. */
	async promptDevice(deviceId: string, text: string): Promise<boolean> {
		const device = this.client.device(deviceId);
		try {
			return await this.client.promptDevice(deviceId, text);
		} finally {
			this.audit({
				kind: "prompt_device",
				deviceId,
				deviceName: device?.name ?? deviceId,
				detail: text.slice(0, 80),
				inbound: false,
			});
		}
	}

	// ---- discovery beacons -------------------------------------------------

	/** Cache the beacon's identity so a remembered row keeps its address. */
	private rememberPeers(peers: DiscoveredPeer[]): void {
		const key = peers
			.map((peer) => `${peer.deviceId}|${peer.address}|${peer.port}`)
			.sort()
			.join(",");
		if (key === this.lastPeersKey) return;
		const now = Date.now();
		if (now - this.lastPeersWrite < PEER_WRITE_MS && this.lastPeersKey !== "") return;
		this.lastPeersKey = key;
		this.lastPeersWrite = now;
		this.store.writePeers(
			peers.map((peer): PeerRecord => ({
				deviceId: peer.deviceId,
				name: peer.name,
				host: peer.host,
				os: peer.os,
				address: peer.address,
				port: peer.port,
				seenAt: peer.seenAt,
				app: peer.app,
				version: peer.version,
			})),
		);
	}

	// ---- internals ---------------------------------------------------------

	private ensureIdentity(): { deviceId: string; name: string } {
		if (this.identity) return this.identity;
		const existing = this.store.readIdentity();
		if (existing) {
			this.identity = { deviceId: existing.deviceId, name: existing.name };
			return this.identity;
		}
		const identity = { deviceId: newDeviceId(), name: computerName() };
		this.store.writeIdentity({ version: 1, deviceId: identity.deviceId, name: identity.name });
		this.identity = identity;
		return identity;
	}

	/** (Re)bind the listener and the beacon from the current settings. */
	private async applyNetwork(): Promise<void> {
		const settings = this.deps.settings();
		if (!settings.remoteEnabled || this.stopped) {
			this.discovery.stop();
			await this.server.stop();
			this.stopTabRefresh();
			this.scheduleState(0);
			return;
		}
		const bound = await this.server.start(settings.remotePort);
		if (!bound) this.deps.log?.(`remote: ${this.server.error}`);
		// The beacon owns its port at construction, so a port change means a
		// fresh Discovery object rather than a rebind.
		if (this.boundDiscoverPort !== settings.remoteDiscoverPort) {
			this.discovery.stop();
			this.discovery = this.buildDiscovery();
			this.boundDiscoverPort = settings.remoteDiscoverPort;
		}
		this.discovery.start();
		this.startTabRefresh();
		this.scheduleState(0);
	}

	private buildServer(): RemoteServer {
		const askHandler = (ask: PairingAsk): void => this.onPairRequest(ask);
		return new RemoteServer({
			identity: () => this.serverIdentity(),
			enabled: () => this.deps.settings().remoteEnabled && !this.stopped,
			listTabs: () => this.hostTabs(),
			snapshot: (tabId) => this.deps.host.snapshotOf(tabId),
			subscribe: (tabId, send) => {
				if (!this.deps.host.hasTab(tabId)) return null;
				const set = this.remoteSends.get(tabId) ?? new Set<(event: Record<string, unknown>) => void>();
				set.add(send);
				this.remoteSends.set(tabId, set);
				const unsubscribe = this.deps.host.onRemoteEvent(tabId, (event) => {
					send(event as unknown as Record<string, unknown>);
				});
				return () => {
					unsubscribe();
					const current = this.remoteSends.get(tabId);
					if (!current) return;
					current.delete(send);
					if (current.size === 0) this.remoteSends.delete(tabId);
				};
			},
			prompt: async (tabId, text, from) => {
				await this.deps.host.prompt(tabId, text);
				this.broadcastPrompt(tabId, text, from);
				this.audit({
					kind: "prompt_tab",
					deviceId: this.tokenDeviceId(from),
					deviceName: this.tokenName(from),
					detail: this.tabTitle(tabId),
					inbound: true,
				});
			},
			abort: (tabId) => this.deps.host.abort(tabId).then(() => undefined),
			// The tab's own surroundings, answered from this machine's filesystem and
			// this machine's sessions. Paths are resolved by the host against that
			// tab's live folder, so a controller cannot name a file it cannot see.
			listDir: (tabId, subpath, prefix) => this.deps.host.listDir(tabId, subpath, prefix),
			skills: (tabId) => this.deps.host.listSkills(tabId),
			rename: (tabId, name) => this.deps.host.renameSession(tabId, name),
			clone: (tabId) => this.deps.host.clone(tabId).then(() => undefined),
			cd: (tabId, dirPath) => this.deps.host.cd(tabId, dirPath).then(() => undefined),
			exportSession: (tabId, outputPath) => this.deps.host.exportSession(tabId, outputPath),
			defaultExportPath: (tabId) => this.deps.host.defaultSessionExportPath(tabId),
			promptDevice: async (text, from) => {
				await this.deps.host.remoteControlPrompt(text);
				this.audit({
					kind: "prompt_device",
					deviceId: this.tokenDeviceId(from),
					deviceName: this.tokenName(from),
					detail: text.slice(0, 80),
					inbound: true,
				});
			},
			tokens: () => this.store.readTokens(),
			saveTokens: (tokens) => this.store.writeTokens(tokens),
			blocked: () => this.store.readBlocked(),
			onPairRequest: askHandler,
			audit: (entry) => this.audit({ ...entry, inbound: true }),
		});
	}

	private buildDiscovery(): Discovery {
		const settings = this.deps.settings();
		return new Discovery({
			discoverPort: settings.remoteDiscoverPort,
			beacon: () => this.beacon(),
			onPeers: (peers) => {
				this.rememberPeers(peers);
				this.scheduleState();
			},
		});
	}

	private buildClient(): RemoteClient {
		return new RemoteClient({
			devices: () => this.store.readControl(),
			saveDevices: (devices) => this.store.writeControl(devices),
		});
	}

	/** The beacon this machine puts on the wire, or null when switched off. */
	private beacon(): {
		app: "roam-desktop";
		v: 1;
		deviceId: string;
		name: string;
		host: string;
		os: string;
		port: number;
		version: string;
	} | null {
		const settings = this.deps.settings();
		if (!settings.remoteEnabled || this.stopped) return null;
		const identity = this.ensureIdentity();
		return {
			app: "roam-desktop",
			v: 1,
			deviceId: identity.deviceId,
			name: this.selfName(),
			host: computerName(),
			os: osLabel(),
			port: settings.remotePort,
			version: this.deps.version,
		};
	}

	private selfName(): string {
		const stored = this.deps.settings().remoteName.trim();
		return stored !== "" ? stored : computerName();
	}

	private serverIdentity(): ServerIdentity {
		const identity = this.ensureIdentity();
		return {
			deviceId: identity.deviceId,
			name: this.selfName(),
			host: computerName(),
			os: osLabel(),
			app: `Roam Desktop ${this.deps.version}`,
			version: this.deps.version,
		};
	}

	private peerInfo(): PeerInfo {
		const identity = this.ensureIdentity();
		return {
			deviceId: identity.deviceId,
			name: this.selfName(),
			host: computerName(),
			os: osLabel(),
			app: "roam-desktop",
			version: this.deps.version,
		};
	}

	private hostTabs(): ServerTabInfo[] {
		return this.deps.host.openTabs().map((tab) => ({
			tabId: tab.tabId,
			title: tab.title,
			cwd: tab.cwd,
			kind: tab.kind,
			running: tab.running,
		}));
	}

	private tabTitle(tabId: string): string {
		return this.deps.host.openTabs().find((tab) => tab.tabId === tabId)?.title ?? tabId;
	}

	/** Echo a remote prompt to every other stream watching that tab. */
	private broadcastPrompt(tabId: string, text: string, from: string): void {
		const set = this.remoteSends.get(tabId);
		if (!set) return;
		const payload = { type: "remote_prompt", text, from: this.tokenName(from) };
		for (const send of [...set]) {
			try {
				send(payload);
			} catch {
				// A closed stream is cleaned up by its own close handler.
			}
		}
	}

	private tokenName(deviceId: string): string {
		return this.store.readTokens().find((token) => token.deviceId === deviceId)?.name ?? deviceId;
	}

	private onPairRequest(ask: PairingAsk): void {
		this.pairExpiryTimer?.unref();
		if (this.pairExpiryTimer) clearTimeout(this.pairExpiryTimer);
		// The card must vanish on its own when the 3-minute window closes.
		const delay = Math.max(0, ask.expiresAt - Date.now()) + 500;
		this.pairExpiryTimer = setTimeout(() => {
			this.pairExpiryTimer = null;
			this.scheduleState(0);
		}, delay);
		this.pairExpiryTimer.unref?.();
		this.scheduleState(0);
	}

	private audit(entry: Omit<RemoteAuditDTO, "at">): void {
		// Newest first: the pane reverses it, the store caps it.
		this.auditLines.unshift({ at: Date.now(), ...entry });
		if (this.auditLines.length > AUDIT_CAP) this.auditLines.length = AUDIT_CAP;
		this.scheduleState();
	}

	// ---- device tab lists --------------------------------------------------

	private startTabRefresh(): void {
		if (this.tabRefreshTimer) return;
		this.tabRefreshTimer = setInterval(() => this.refreshDevices(), TAB_REFRESH_MS);
		this.tabRefreshTimer.unref?.();
	}

	private stopTabRefresh(): void {
		if (!this.tabRefreshTimer) return;
		clearInterval(this.tabRefreshTimer);
		this.tabRefreshTimer = null;
	}

	private refreshDevices(): void {
		for (const device of this.store.readControl()) void this.refreshDevice(device.deviceId);
	}

	private async refreshDevice(deviceId: string): Promise<void> {
		const device = this.client.device(deviceId);
		if (!device) return;
		try {
			const tabs = await this.client.listTabs(deviceId);
			this.deviceTabs.set(deviceId, tabs);
			this.deviceOnline.set(deviceId, true);
			this.deviceError.delete(deviceId);
		} catch (err) {
			this.deviceOnline.set(deviceId, false);
			this.deviceError.set(deviceId, err instanceof Error ? err.message : String(err));
		}
		this.scheduleState();
	}

	/** Forward one stream message to the window under this machine's tab id. */
	private forward(tabId: string, entry: Attached, message: StreamEvent): void {
		if (this.attached.get(tabId) !== entry) return;
		if (message.kind === "event") {
			this.deps.send(IPC.push.sessionEvent, { tabId, event: message.event });
			return;
		}
		// A dropped stream is not a dead tab: the transcript stays readable and
		// the client reconnects on its own. Only a refusal (closed) is final.
		if (message.status === "closed") {
			this.deviceOnline.set(entry.deviceId, false);
			if (message.detail) this.deviceError.set(entry.deviceId, message.detail);
			this.scheduleState();
		}
	}

	private remoteMeta(deviceId: string, deviceName: string, remoteTabId: string, known?: RemoteTabDTO): SessionMetaDTO {
		return {
			// A remote tab has no *local* folder: `cwd` stays empty so nothing that
			// resolves a path here reads it. The far folder travels in `remote.cwd`,
			// which only the surfaces that speak to that machine use.
			cwd: "",
			kind: "remote",
			sessionId: `${deviceId}:${remoteTabId}`,
			sessionName: known?.title,
			model: "",
			thinkingLevel: "",
			autoCompactionEnabled: false,
			contextUsage: null,
			availableThinkingLevels: [],
			persisted: false,
			permissionMode: "auto",
			remote: { deviceId, deviceName, remoteTabId, cwd: known?.cwd ?? "" },
		};
	}

	// ---- DTO assembly ------------------------------------------------------

	private selfDTO(): RemoteSelfDTO {
		const identity = this.ensureIdentity();
		const settings = this.deps.settings();
		const error = this.server.error || this.discovery.error();
		return {
			deviceId: identity.deviceId,
			name: this.selfName(),
			host: computerName(),
			os: osLabel(),
			port: settings.remotePort,
			discoverPort: settings.remoteDiscoverPort,
			enabled: settings.remoteEnabled,
			listening: this.server.listening,
			...(error !== "" ? { error } : {}),
			address: advertisedAddress(settings.remotePort, lanAddress()),
		};
	}

	private peerDTOs(): RemotePeerDTO[] {
		const tokens = this.store.readTokens();
		const blocked = this.store.readBlocked();
		const control = this.store.readControl();
		const discovered = this.discovery.list();
		const peers = new Map<string, RemotePeerDTO>();
		for (const peer of discovered) {
			peers.set(peer.deviceId, {
				deviceId: peer.deviceId,
				name: peer.name,
				host: peer.host,
				os: peer.os,
				seenAt: peer.seenAt,
				address: peer.address,
				port: peer.port,
				state: "discovered",
			});
		}
		// A grant outlives discovery: its row names the token even when the
		// machine is asleep.
		for (const token of tokens) {
			const known = peers.get(token.deviceId);
			peers.set(token.deviceId, {
				deviceId: token.deviceId,
				name: token.name,
				host: token.host,
				os: token.os,
				seenAt: known?.seenAt ?? 0,
				address: known?.address ?? "",
				port: known?.port ?? 0,
				state: "paired",
				tokenId: token.tokenId,
				grantedAt: token.grantedAt,
				scope: token.scope,
			});
		}
		for (const entry of blocked) {
			const known = peers.get(entry.deviceId);
			peers.set(entry.deviceId, {
				deviceId: entry.deviceId,
				name: known?.name ?? entry.name,
				host: known?.host ?? entry.host,
				os: known?.os ?? "",
				seenAt: known?.seenAt ?? 0,
				address: known?.address ?? "",
				port: known?.port ?? 0,
				state: "blocked",
			});
		}
		for (const device of control) {
			const known = peers.get(device.deviceId);
			if (known) known.controlling = true;
		}
		return [...peers.values()].sort(
			(a, b) => Math.max(b.seenAt, b.grantedAt ?? 0) - Math.max(a.seenAt, a.grantedAt ?? 0),
		);
	}

	private deviceDTOs(): RemoteKnownDeviceDTO[] {
		return this.store.readControl().map((device) => this.deviceDTO(device));
	}

	private deviceDTO(device: ControlRecord): RemoteKnownDeviceDTO {
		const tabs = this.deviceTabs.get(device.deviceId) ?? [];
		const open = new Set(
			[...this.attached.values()].filter((entry) => entry.deviceId === device.deviceId).map((entry) => entry.remoteTabId),
		);
		const error = this.deviceError.get(device.deviceId);
		return {
			deviceId: device.deviceId,
			name: device.name,
			host: device.host,
			port: device.port,
			address: device.address,
			online: this.deviceOnline.get(device.deviceId) ?? false,
			tabs: tabs.map((tab) => ({ ...tab, open: open.has(tab.remoteTabId) || tab.open === true })),
			...(error !== undefined ? { error } : {}),
		};
	}

	/** Where to reach a device we want to pair with: live beacon first. */
	/**
	 * The device id behind a prompt's `from`. The server names the asker so the
	 * transcript can say who typed it; the audit row still records the id.
	 */
	private tokenDeviceId(from: string): string {
		const tokens = this.store.readTokens();
		return tokens.find((token) => token.name === from)?.deviceId ?? from;
	}

	private peerAddress(deviceId: string): { address: string; port: number; name: string } | null {
		const live = this.discovery.list().find((peer) => peer.deviceId === deviceId);
		if (live) return { address: live.address, port: live.port, name: live.name };
		const cached = this.store.readPeers().find((peer) => peer.deviceId === deviceId);
		if (cached && cached.address !== "") return { address: cached.address, port: cached.port, name: cached.name };
		return null;
	}

	// ---- state push --------------------------------------------------------

	/** Coalesce a burst of changes into one push (never more than one per burst). */
	private scheduleState(delay = STATE_DEBOUNCE_MS): void {
		if (this.stateTimer) return;
		this.stateTimer = setTimeout(() => {
			this.stateTimer = null;
			this.pushState();
		}, delay);
		this.stateTimer.unref?.();
	}

	private pushState(): void {
		try {
			this.deps.send(IPC.push.remoteState, this.state());
		} catch (err) {
			this.deps.log?.(`remote: state push failed: ${String(err)}`);
		}
	}

	private clearTimers(): void {
		if (this.stateTimer) clearTimeout(this.stateTimer);
		this.stateTimer = null;
		if (this.pairExpiryTimer) clearTimeout(this.pairExpiryTimer);
		this.pairExpiryTimer = null;
		this.stopTabRefresh();
	}
}

// ---- helpers --------------------------------------------------------------

function toAskDTO(ask: PairingAsk): {
	pairingId: string;
	deviceId: string;
	name: string;
	host: string;
	os: string;
	app?: string;
	version?: string;
	returning: boolean;
	expiresAt: number;
	receivedAt: number;
} {
	return {
		pairingId: ask.pairingId,
		deviceId: ask.deviceId,
		name: ask.name,
		host: ask.host,
		os: ask.os,
		...(ask.app !== undefined ? { app: ask.app } : {}),
		...(ask.version !== undefined ? { version: ask.version } : {}),
		returning: ask.returning,
		expiresAt: ask.expiresAt,
		receivedAt: ask.receivedAt,
	};
}

function mapPairFailure(status: string): RemotePairResultDTO["status"] {
	switch (status) {
		case "denied":
			return "denied";
		case "blocked":
			return "blocked";
		case "timeout":
			return "timeout";
		default:
			// unreachable / not_roam / rejected / busy all mean "it did not
			// answer with a grant"; the error line carries the nuance.
			return "unreachable";
	}
}

function clampPort(value: number, fallback: number): number {
	if (!Number.isInteger(value) || value < 1024 || value > 65535) return fallback;
	return value;
}

