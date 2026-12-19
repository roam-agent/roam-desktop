/**
 * LAN discovery: a UDP socket that both announces this machine and listens for
 * the others, so nobody has to type an IP address.
 *
 * One socket does both jobs. It binds with `reuseAddr` (several Roam desktops on
 * one host must be able to share a port — that is exactly what a two-instance
 * debugging session needs), broadcasts a beacon every five seconds, and reports
 * each beacon it hears. A peer that stops beaconing is forgotten after fifteen
 * seconds: three missed rounds, long enough for a Wi-Fi hiccup, short enough
 * that a closed app leaves the list.
 *
 * The beacon deliberately carries no secret. It is a public "I am here" on a
 * LAN, and the port it names is the only thing a peer can act on — everything
 * that matters is behind the HTTP token check.
 */

import { createSocket, type Socket } from "node:dgram";
import { networkInterfaces } from "node:os";

/** Beacon payload. Anyone on the LAN can read this, so it holds no secret. */
export interface Beacon {
	/** Marker + version, so another product on the port is ignored. */
	app: "roam-desktop";
	v: 1;
	deviceId: string;
	name: string;
	host: string;
	os: string;
	/** The HTTP port that device serves its API on. */
	port: number;
	/** Application version, for the pane's subtitle. */
	version?: string;
}

/** One live peer, as discovery saw it. */
export interface DiscoveredPeer {
	deviceId: string;
	name: string;
	host: string;
	os: string;
	address: string;
	port: number;
	app?: string;
	version?: string;
	/** Epoch ms of the last beacon from this device. */
	seenAt: number;
	/** Source port that beacon came from — where a unicast beacon reaches it. */
	viaPort?: number;
}

export interface DiscoveryOptions {
	/** UDP port to listen on (default 47827). */
	discoverPort: number;
	/**
	 * Port beacons are *sent* to; defaults to `discoverPort`.
	 *
	 * Separate because two sockets bound to one UDP port do not both receive
	 * broadcasts — the kernel picks one — so a second instance on the same host
	 * listens on the shared port and announces somewhere it can be heard. It is
	 * also what makes the wire observable in the harness.
	 */
	announcePort?: number;
	/** What this machine announces; `null` stops beaconing (master switch off). */
	beacon(): Beacon | null;
	/**
	 * Addresses to beacon to; defaults to the LAN broadcast addresses.
	 *
	 * Overridable for hosts where broadcast is unavailable (a firewall, a Wi-Fi
	 * driver that drops local broadcast, a container bridge) and for the harness,
	 * which has to observe the datagram on the loopback interface.
	 */
	announceTargets?(): string[];
	/**
	 * Host addresses a broadcast-less sweep should probe by unicast.
	 *
	 * Defaults to this host's subnets. A network that drops broadcast — an access
	 * point that filters it, a Windows host that answers unicast but never hears a
	 * broadcast — has no other way in, because the beacon is the only thing that
	 * carries the address.
	 */
	sweepTargets?(): string[];
	/** Called for each new/refreshed peer and whenever one ages out. */
	onPeers(peers: DiscoveredPeer[]): void;
	/** How often to announce, ms. */
	intervalMs?: number;
	/** Silence after which a peer is dropped, ms. */
	expiryMs?: number;
	/** How often to sweep the subnet while no peer is known, ms (0 disables). */
	sweepMs?: number;
}

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_EXPIRY_MS = 15_000;
/** Sweep cadence while the peer list is empty — gentler than the 5 s beacon. */
const DEFAULT_SWEEP_MS = 30_000;
/** At most one spontaneous unicast reply per peer per this window, ms. */
const REPLY_MIN_GAP_MS = 30_000;

export interface LanInterface {
	address: string;
	netmask: string;
}

/** Non-loopback IPv4 interfaces — the only ones a beacon can leave through. */
export function lanInterfaces(): LanInterface[] {
	const out: LanInterface[] = [];
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.family !== "IPv4" || entry.internal) continue;
			out.push({ address: entry.address, netmask: entry.netmask });
		}
	}
	return out;
}

/**
 * The directed broadcast of an interface (`192.168.31.106/24` → `192.168.31.255`).
 * This matters more than it looks: plain `255.255.255.255` is not usable on
 * every host — on macOS it can come straight back as `EHOSTUNREACH` — while the
 * subnet's own broadcast address always leaves through the right interface.
 */
export function directedBroadcast(address: string, netmask: string): string {
	const ip = address.split(".").map(Number);
	const mask = netmask.split(".").map(Number);
	if (ip.length !== 4 || mask.length !== 4) return "";
	if (ip.some((n) => !Number.isInteger(n)) || mask.some((n) => !Number.isInteger(n))) return "";
	const host = ip.map((octet, i) => (octet & mask[i]!) | (~mask[i]! & 0xff));
	if (host.some((n) => n < 0 || n > 255)) return "";
	return host.join(".");
}

/** Every address a beacon should go to, most specific first. */
export function broadcastTargets(interfaces: LanInterface[] = lanInterfaces()): string[] {
	const targets = new Set<string>();
	for (const iface of interfaces) {
		const directed = directedBroadcast(iface.address, iface.netmask);
		if (directed !== "") targets.add(directed);
	}
	// Last resort for networks whose mask could not be read.
	targets.add("255.255.255.255");
	return [...targets];
}

/**
 * Host addresses of one interface's subnet (`192.168.31.106/24` → `.1`…`.254`).
 *
 * This is the escape hatch for a network that filters broadcast. It is not cheap
 * in general, so it is capped: a /24 is 254 packets, a /16 would be 65 534, and
 * above the cap the sweep is skipped rather than turned into a flood.
 */
export function subnetHosts(iface: LanInterface, cap = 1024): string[] {
	const ip = iface.address.split(".").map(Number);
	const mask = iface.netmask.split(".").map(Number);
	if (ip.length !== 4 || mask.length !== 4) return [];
	if (ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return [];
	if (mask.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return [];
	const prefix = mask.reduce((bits, octet) => bits + octet.toString(2).split("").filter((c) => c === "1").length, 0);
	const hostCount = 2 ** (32 - prefix) - 2;
	if (hostCount < 1 || hostCount > cap) return [];
	const base = ip.reduce((value, octet, i) => value + (octet & mask[i]!) * 2 ** (8 * (3 - i)), 0);
	const out: string[] = [];
	for (let n = 1; n <= hostCount; n++) {
		const value = base + n;
		const address = [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join(".");
		if (address !== iface.address) out.push(address);
	}
	return out;
}

/** Every address a subnet sweep should probe, over all LAN interfaces. */
export function sweepTargets(interfaces: LanInterface[] = lanInterfaces()): string[] {
	const targets = new Set<string>();
	for (const iface of interfaces) {
		for (const address of subnetHosts(iface)) {
			if (targets.size >= 1024) break;
			targets.add(address);
		}
	}
	return [...targets];
}

/** Parse a datagram; `null` for anything that is not a Roam desktop beacon. */
export function parseBeacon(raw: string, address: string, now = Date.now(), viaPort?: number): DiscoveredPeer | null {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof data !== "object" || data === null) return null;
	const beacon = data as Partial<Beacon>;
	if (beacon.app !== "roam-desktop" || beacon.v !== 1) return null;
	const port = beacon.port;
	if (typeof beacon.deviceId !== "string" || beacon.deviceId === "") return null;
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return null;
	return {
		deviceId: beacon.deviceId,
		name: typeof beacon.name === "string" && beacon.name !== "" ? beacon.name : beacon.deviceId,
		host: typeof beacon.host === "string" && beacon.host !== "" ? beacon.host : address,
		os: typeof beacon.os === "string" ? beacon.os : "",
		address,
		port,
		app: "roam-desktop",
		version: typeof beacon.version === "string" ? beacon.version : undefined,
		seenAt: now,
		...(viaPort ? { viaPort } : {}),
	};
}

/** Socket errors that mean the socket itself is unusable, not that a packet died. */
const FATAL_CODES = new Set(["EADDRINUSE", "EACCES", "EADDRNOTAVAIL", "EAFNOSUPPORT"]);

/**
 * The announcer + listener. One per process; `start()`/`stop()` are idempotent
 * so the Settings switch can toggle it freely.
 */
export class Discovery {
	private socket: Socket | null = null;
	private announceTimer: NodeJS.Timeout | null = null;
	private sweepTimer: NodeJS.Timeout | null = null;
	private readonly peers = new Map<string, DiscoveredPeer>();
	private readonly intervalMs: number;
	private readonly expiryMs: number;
	private readonly announcePort: number;
	private probeTimer: NodeJS.Timeout | null = null;
	private readonly sweepMs: number;
	private lastError = "";
	/** Last time each peer address was answered by unicast, so a chatty peer or a
	 *  flapping interface cannot turn the reply path into a storm. */
	private readonly replied = new Map<string, number>();

	constructor(private readonly opts: DiscoveryOptions) {
		this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
		this.expiryMs = opts.expiryMs ?? DEFAULT_EXPIRY_MS;
		this.announcePort = opts.announcePort ?? opts.discoverPort;
		this.sweepMs = opts.sweepMs ?? DEFAULT_SWEEP_MS;
	}

	/** Peers heard from inside the expiry window, freshest first. */
	list(): DiscoveredPeer[] {
		return [...this.peers.values()].sort((a, b) => b.seenAt - a.seenAt);
	}

	/** Last socket error — a taken port, or no usable interface. */
	error(): string {
		return this.lastError;
	}

	get running(): boolean {
		return this.socket !== null;
	}

	/**
	 * Bind, join broadcast, start announcing. A bind failure is recorded and
	 * swallowed: discovery is a convenience, and a machine that cannot broadcast
	 * can still be reached by address.
	 */
	start(): boolean {
		if (this.socket) return true;
		const socket = createSocket({ type: "udp4", reuseAddr: true });
		this.socket = socket;
		this.lastError = "";

		socket.on("error", (err: NodeJS.ErrnoException) => {
			this.lastError = err.message;
			if (!FATAL_CODES.has(err.code ?? "")) {
				// `recvmsg EHOSTUNREACH` and friends arrive when one interface has no
				// route — a VPN came up, Wi-Fi dozed off, or the kernel refused a
				// broadcast. Tearing the socket down over that would blind discovery
				// for the whole session, so only an unusable socket is closed.
				return;
			}
			console.warn("[remote] discovery socket unusable:", err.message);
			this.stop();
		});

		socket.on("message", (msg, rinfo) => {
			const peer = parseBeacon(msg.toString("utf8"), rinfo.address, Date.now(), rinfo.port);
			if (!peer) return;
			const self = this.opts.beacon();
			if (self && self.deviceId === peer.deviceId) return; // our own beacon looped back
			const isNew = !this.peers.has(peer.deviceId);
			this.peers.set(peer.deviceId, peer);
			this.opts.onPeers(this.list());
			// Answer straight away the first time a peer is heard, by unicast. Broadcast
			// does not travel both ways on every network — an access point can filter it,
			// and a host can be deaf to it while still being heard — so the side that
			// *can* hear must be the side that reaches back. Without this a one-way
			// broadcast leaves one machine permanently invisible to the other.
			if (isNew) this.replyTo(peer);
		});

		try {
			socket.bind(this.opts.discoverPort, () => {
				try {
					socket.setBroadcast(true);
				} catch (err) {
					this.lastError = err instanceof Error ? err.message : String(err);
				}
				for (const iface of lanInterfaces()) {
					try {
						socket.addMembership("255.255.255.255", iface.address);
					} catch {
						// Already joined, or the kernel will not multicast on this one.
					}
				}
				this.announce();
				// Broadcast is not guaranteed to arrive at anyone on this network, so the
				// first sweep goes out at once: on a network where only unicast gets
				// through, this is the difference between "nothing found" and a peer row.
				this.sweepSubnet();
			});
		} catch (err) {
			this.lastError = err instanceof Error ? err.message : String(err);
			this.stop();
			return false;
		}

		this.announceTimer = setInterval(() => this.announce(), this.intervalMs);
		this.sweepTimer = setInterval(() => this.sweep(), this.intervalMs);
		// Timers must not hold the process open at quit.
		this.announceTimer.unref?.();
		this.sweepTimer.unref?.();
		if (this.sweepMs > 0) {
			this.probeTimer = setInterval(() => {
				if (this.peers.size === 0) this.sweepSubnet();
			}, this.sweepMs);
			this.probeTimer.unref?.();
		}
		return true;
	}

	/** Announce once — on bind, on every Rescan click, and every interval.
	 *
	 * Two paths on purpose: the broadcast targets, which reach peers we have not
	 * heard from yet, and a unicast to every peer we *have* heard from, which gets
	 * through networks (and hosts) that drop or never deliver broadcast. The second
	 * path is what makes discovery converge when one side is deaf to broadcast. */
	announce(): void {
		const socket = this.socket;
		const beacon = this.opts.beacon();
		if (!socket || !beacon) return;
		const payload = Buffer.from(JSON.stringify(beacon), "utf8");
		for (const address of this.opts.announceTargets?.() ?? broadcastTargets()) {
			try {
				// A per-target failure (no route on that interface) is expected and
				// harmless — the beacon leaves through the interfaces that can carry it.
				socket.send(payload, 0, payload.length, this.announcePort, address, () => {});
			} catch {
				// see above
			}
		}
		for (const peer of this.peers.values()) this.sendUnicast(peer.address, peer.viaPort ?? this.announcePort, payload);
	}

	/** Send the beacon by unicast to every host in the subnet.
	 *
	 * The last resort, and on some networks the only working channel: several access
	 * points forward unicast between clients but filter broadcast, and a host can be
	 * deaf to broadcast while still answering a datagram addressed to it. The beacon
	 * is the only thing that carries this machine's address, so if nobody hears it
	 * nobody can reply — addressing the hosts one by one is what breaks that deadlock.
	 *
	 * Only run while no peer is known: once one answers there is nothing left to find.
	 */
	sweepSubnet(): void {
		const socket = this.socket;
		const beacon = this.opts.beacon();
		if (!socket || !beacon) return;
		const payload = Buffer.from(JSON.stringify(beacon), "utf8");
		for (const address of this.opts.sweepTargets?.() ?? sweepTargets()) {
			this.sendUnicast(address, this.announcePort, payload);
		}
	}

	/** Announce and sweep — what the pane's "Scan again" asks for. */
	rescan(): void {
		this.announce();
		this.sweepSubnet();
	}

	/** Answer a peer that just appeared, at the address and port its beacon came from. */
	private replyTo(peer: DiscoveredPeer): void {
		const beacon = this.opts.beacon();
		const socket = this.socket;
		if (!socket || !beacon) return;
		const key = `${peer.address}:${peer.viaPort ?? this.announcePort}`;
		const now = Date.now();
		const last = this.replied.get(key) ?? 0;
		if (now - last < REPLY_MIN_GAP_MS) return;
		this.replied.set(key, now);
		this.sendUnicast(peer.address, peer.viaPort ?? this.announcePort, Buffer.from(JSON.stringify(beacon), "utf8"));
	}

	private sendUnicast(address: string, port: number, payload: Buffer): void {
		const socket = this.socket;
		if (!socket) return;
		try {
			socket.send(payload, 0, payload.length, port, address, () => {});
		} catch {
			// A peer that moved or dropped off is not an error worth reporting.
		}
	}

	/** Drop peers that went quiet, telling the observer only if something changed. */
	sweep(now = Date.now()): void {
		let changed = false;
		for (const [id, peer] of this.peers) {
			if (now - peer.seenAt > this.expiryMs) {
				this.peers.delete(id);
				changed = true;
			}
		}
		if (changed) this.opts.onPeers(this.list());
	}

	/** Forget everything heard so far (Rescan clears before re-announcing). */
	clear(): void {
		this.peers.clear();
		this.replied.clear();
		this.opts.onPeers([]);
	}

	stop(): void {
		if (this.announceTimer) clearInterval(this.announceTimer);
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		if (this.probeTimer) clearInterval(this.probeTimer);
		this.announceTimer = null;
		this.sweepTimer = null;
		this.probeTimer = null;
		const socket = this.socket;
		this.socket = null;
		if (socket) {
			try {
				socket.close();
			} catch {
				// already dead after an error
			}
		}
	}
}