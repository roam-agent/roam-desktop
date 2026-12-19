/**
 * Identity of this Roam desktop on the LAN, and the token arithmetic that keeps
 * the LAN API honest.
 *
 * Everything here is pure: the files live in `remote-store.ts`. The split exists
 * because the remote feature has two very different halves — what this machine
 * *is* (an id, a name, an address, a secret it can hash) and what it *keeps*
 * (tokens, peers, blocks) — and only the second one touches the disk.
 *
 * Two rules are load-bearing:
 *
 *  - the device id is minted once and never changes, so a peer that granted a
 *    token still recognizes this machine after a restart or a rename;
 *  - a token is compared by hashing the presented string and comparing digests
 *    in constant time, so a wrong token cannot be found one byte at a time. The
 *    secret itself is never written down here: only the digest is.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { hostname, networkInterfaces, platform, release } from "node:os";

/** Fresh device id. A UUID, not a random string: it ends up in file names and
 *  in other machines' token lists, so it should be readable and collision-free. */
export function newDeviceId(): string {
	return randomUUID();
}

/**
 * "macOS 15.2" / "Windows 11" / "Linux 6.8" — the identity line the target's
 * approval card shows. Electron knows the OS product version; plain node (the
 * harnesses) falls back to the kernel release, which is close enough to name a
 * machine.
 */
export function osLabel(): string {
	const electronVersion = (process as unknown as { getSystemVersion?: () => string }).getSystemVersion;
	const version = typeof electronVersion === "function" ? electronVersion.call(process) : undefined;
	const os = platform();
	const name = os === "darwin" ? "macOS" : os === "win32" ? "Windows" : os === "linux" ? "Linux" : os;
	return `${name} ${version && version !== "" ? version : release()}`;
}

/** The computer's name — the fallback when the user never typed a device name. */
export function computerName(): string {
	const name = hostname().replace(/\.local$/i, "");
	return name !== "" ? name : "Roam Desktop";
}

/**
 * The IPv4 address to announce: the first private, non-loopback one. Private
 * ranges come first in the preference order because a machine on a VPN or a
 * container bridge also has those addresses, and a peer can only reach the LAN
 * one. `""` when the machine is offline — the caller then declines to beacon.
 */
export function lanAddress(): string {
	const addresses: string[] = [];
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.family !== "IPv4" || entry.internal) continue;
			if (entry.address.startsWith("169.254.")) continue; // link-local, not routable
			addresses.push(entry.address);
		}
	}
	const rank = (ip: string): number =>
		ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
	return addresses.sort((a, b) => rank(a) - rank(b))[0] ?? "";
}

/** What gets announced ("roam://192.168.1.24:47826"); `""` without a LAN address. */
export function advertisedAddress(port: number, address = lanAddress()): string {
	return address === "" ? "" : `roam://${address}:${port}`;
}

/** A minted token: the secret goes to the control machine only. */
export interface MintedToken {
	/** `roam_` + 32 random bytes, base64url — what the other machine stores. */
	token: string;
	/** Short id of this grant, so the pane can name the row it revokes. */
	tokenId: string;
	/** sha256 hex of the secret — all this machine ever writes down. */
	hash: string;
}

export function mintToken(): MintedToken {
	const secret = randomBytes(32).toString("base64url");
	const token = `roam_${secret}`;
	return { token, tokenId: randomBytes(8).toString("hex"), hash: hashToken(token) };
}

export function hashToken(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Constant-time check of a presented token against a stored digest. Both sides
 * are hex digests of equal length, so the comparison itself leaks nothing;
 * the length guard keeps `timingSafeEqual` from throwing.
 */
export function tokenMatches(token: string, hash: string): boolean {
	if (typeof token !== "string" || token === "" || hash.length !== 64) return false;
	const presented = Buffer.from(hashToken(token), "hex");
	const expected = Buffer.from(hash, "hex");
	if (presented.length !== expected.length) return false;
	return timingSafeEqual(presented, expected);
}