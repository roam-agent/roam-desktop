/**
 * Settings → Remote: this machine as a *target*, and the door to every other one.
 *
 * Most of the pane is one-sided on purpose. This is the machine that decides
 * whether the API listens, who holds a token, who is blocked, and what happened —
 * a request made *here* for a token shows its approval card on the other machine,
 * and a token is minted only if that person clicks Allow.
 *
 * The nearby list therefore has both verbs: **Connect** asks a device we have just
 * discovered to let this Mac control it (the card appears there), and a device that
 * already holds a token can be forgotten. Blocked devices can be unblocked. Either
 * machine may start connecting — a network where only one side can hear beacons is
 * exactly why discovery answers by unicast — so a row's two tags name the two
 * directions independently: `connected` is this Mac driving that device,
 * `connecting` is that device holding a grant here.
 *
 * Every value is painted from the pushed `RemoteStateDTO`; nothing here holds a
 * secret. A token is shown by its id prefix, never its body — main hashes it.
 */

import type { RemoteAuditDTO, RemotePeerDTO, RemoteStateDTO } from "../../shared/ipc-types.ts";
import { onLocaleChange, t } from "../../shared/i18n/index.ts";
import { icon } from "./icons.ts";
import { installFocusTrap, notify } from "./dialogs.ts";
import { requestPair } from "./remote-pair.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function btn(label: string, cls = "", glyph?: string): HTMLButtonElement {
	const node = el("button", `sx-btn${cls ? ` ${cls}` : ""}`) as HTMLButtonElement;
	node.type = "button";
	if (glyph) node.append(icon(glyph, "sm"));
	node.append(document.createTextNode(label));
	return node;
}

const errText = (err: unknown): string => String((err as Error)?.message ?? err);

/** "just now" / "3m ago" — the sidebar's own clocks, so the two read alike. */
function ago(at: number): string {
	if (!at) return "";
	const minutes = Math.round((Date.now() - at) / 60_000);
	if (minutes < 1) return t("sidebar.justNow");
	if (minutes < 60) return t("sidebar.minutesAgo", { count: minutes });
	const hours = Math.round(minutes / 60);
	if (hours < 24) return t("sidebar.hoursAgo", { count: hours });
	return t("sidebar.daysAgo", { count: Math.round(hours / 24) });
}

/** `<code>` inside a translated sentence (ports, addresses). */
function hint(...parts: (string | HTMLElement)[]): HTMLElement {
	const node = el("p", "sx-hint");
	node.append(...parts);
	return node;
}

function code(text: string): HTMLElement {
	return el("code", undefined, text);
}

/** Row of a card: label + sub on the left, the control on the right. */
function row(label: string, sub: string | null, control?: HTMLElement): HTMLElement {
	const node = el("div", "sx-row");
	const main = el("div", "sx-row-main");
	main.append(el("div", "sx-row-label", label));
	if (sub) main.append(el("div", "sx-row-sub", sub));
	node.append(main);
	if (control) node.append(control);
	return node;
}

function toggle(on: boolean, onPick: (next: boolean) => void): HTMLButtonElement {
	const node = el("button", `sx-toggle${on ? " sx-toggle-on" : ""}`) as HTMLButtonElement;
	node.type = "button";
	node.setAttribute("role", "switch");
	node.setAttribute("aria-checked", String(on));
	node.append(el("span", "sx-knob"));
	node.addEventListener("click", () => {
		const next = !node.classList.contains("sx-toggle-on");
		node.classList.toggle("sx-toggle-on", next);
		node.setAttribute("aria-checked", String(next));
		onPick(next);
	});
	return node;
}

function field(value: string, ariaLabel: string, apply: (next: string) => void): HTMLInputElement {
	const input = el("input", "sx-input") as HTMLInputElement;
	input.type = "text";
	input.value = value;
	input.spellcheck = false;
	input.autocomplete = "off";
	input.setAttribute("aria-label", ariaLabel);
	let last = value;
	const commit = (): void => {
		const next = input.value.trim();
		if (next === last) return;
		last = next;
		apply(next);
	};
	input.addEventListener("blur", commit);
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			commit();
			input.blur();
		}
	});
	return input;
}

/** Destructive verbs ask once, in the pane's own overlay (no backdrop dismissal
 *  for something that revokes a token, but Esc still cancels). */
function confirmThen(title: string, body: string, confirmLabel: string): Promise<boolean> {
	return new Promise((resolve) => {
		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-form");
		box.append(el("div", "dialog-title", title), el("div", "dialog-message", body));
		const buttons = el("div", "dialog-buttons");
		const done = (value: boolean): void => {
			overlay.remove();
			document.removeEventListener("keydown", onKey, true);
			resolve(value);
		};
		const ok = el("button", "dialog-btn dialog-btn-danger", confirmLabel) as HTMLButtonElement;
		const cancel = el("button", "dialog-btn", t("common.cancel")) as HTMLButtonElement;
		ok.addEventListener("click", () => done(true));
		cancel.addEventListener("click", () => done(false));
		buttons.append(ok, cancel);
		box.append(buttons);
		overlay.append(box);
		const onKey = (event: KeyboardEvent): void => {
			if (event.key === "Escape") {
				event.stopPropagation();
				event.preventDefault();
				done(false);
			}
		};
		document.addEventListener("keydown", onKey, true);
		installFocusTrap(box, overlay);
		document.body.append(overlay);
		ok.focus();
	});
}

export function buildRemotePane(): HTMLElement {
	const pane = el("div", "remote-pane");
	let state: RemoteStateDTO | null = null;
	/** The port fields are free-text while the user types; only a valid pair is
	 *  committed, and the pane repaints from what main actually bound. */
	let portsDraft: { api: string; discover: string } | null = null;

	// ---- commits ---------------------------------------------------------------

	const push = (next: RemoteStateDTO): void => {
		state = next;
		portsDraft = null;
		paint();
	};

	const run = (promise: Promise<RemoteStateDTO>, failure: string): void => {
		void promise
			.then((next) => push(next))
			.catch((err) => notify(`${failure}: ${errText(err)}`, "error", 6000));
	};

	const commitPorts = (): void => {
		if (!state || !portsDraft) return;
		const api = Number(portsDraft.api);
		const discover = Number(portsDraft.discover);
		const valid =
			Number.isInteger(api) &&
			Number.isInteger(discover) &&
			api >= 1024 &&
			api <= 65535 &&
			discover >= 1024 &&
			discover <= 65535 &&
			api !== discover;
		if (!valid) {
			notify(t("remote.portInvalid"), "error", 6000);
			portsDraft = null;
			paint();
			return;
		}
		if (api === state.self.port && discover === state.self.discoverPort) {
			portsDraft = null;
			paint();
			return;
		}
		run(window.pi.remoteSetPorts(api, discover), t("remote.title"));
	};

	// ---- pieces ----------------------------------------------------------------

	const thisDevice = (): HTMLElement => {
		if (!state) return el("div");
		const self = state.self;
		const card = el("div", "sx-card");
		card.append(el("div", "sx-card-title", t("remote.thisDevice")));
		card.append(row(t("remote.enable"), t("remote.enableSub"), toggle(self.enabled, (next) => run(window.pi.remoteSetEnabled(next), t("remote.title")))));
		card.append(row(t("remote.name"), t("remote.nameSub"), field(self.name, t("remote.name"), (next) => run(window.pi.remoteSetName(next), t("remote.title")))));

		const ports = el("div", "remote-ports");
		const api = field(String(self.port), t("remote.port"), (next) => {
			portsDraft = { api: next, discover: ports.querySelectorAll("input")[1]?.value ?? "" };
			commitPorts();
		});
		const discover = field(String(self.discoverPort), t("remote.port"), (next) => {
			portsDraft = { api: ports.querySelectorAll("input")[0]?.value ?? "", discover: next };
			commitPorts();
		});
		api.inputMode = "numeric";
		discover.inputMode = "numeric";
		ports.append(api, el("span", "remote-ports-sep", "/"), discover);
		const portSub = t("remote.port", { port: String(self.port), discover: String(self.discoverPort) });
		card.append(row(t("remote.port"), portSub, ports));

		const advertised = self.enabled
			? self.error
				? self.error
				: self.address || t("remote.stopped")
			: t("remote.stopped");
		const kv = el("div", "sx-kv-row");
		kv.append(el("span", "sx-kv-label", t("remote.advertised")), el("span", "sx-kv", advertised));
		card.append(kv);
		if (self.enabled) card.append(hint(t("remote.advertisedSub")));
		return card;
	};

	/**
	 * The two directions are independent, so a row can carry both tags: `connected`
	 * means this Mac holds a token for that device (it dialled), `connecting` means
	 * that device holds one here (it dialled us). Neither implies the other.
	 */
	const tags = (peer: RemotePeerDTO): HTMLElement[] => {
		if (peer.state === "blocked") {
			return [el("span", "remote-tag remote-tag-blocked", t("remote.tagBlocked"))];
		}
		const out: HTMLElement[] = [];
		if (peer.controlling) {
			const node = el("span", "remote-tag remote-tag-ok", t("remote.tagConnected"));
			node.title = t("remote.tagConnectedTitle", { device: peer.name });
			out.push(node);
		}
		if (peer.state === "paired") {
			const node = el("span", "remote-tag remote-tag-in", t("remote.tagConnecting"));
			node.title = t("remote.tagConnectingTitle", { device: peer.name });
			out.push(node);
		}
		return out;
	};

	const nearby = (): HTMLElement => {
		const card = el("div", "sx-card");
		card.append(el("div", "sx-card-title", t("remote.nearby")));
		const list = el("div", "remote-list");
		const peers = state?.peers ?? [];
		if (peers.length === 0) {
			list.append(el("div", "sx-hint", t("remote.nearbyEmpty")));
		} else {
			for (const peer of peers) {
				const node = el("div", "remote-row");
				const glyph = el("span", "remote-row-ic");
				glyph.append(icon(peer.state === "blocked" ? "shield" : "monitor", "sm"));
				node.append(glyph);
				const main = el("div", "remote-row-main");
				const name = el("div", "remote-row-name", peer.name);
				name.append(...tags(peer));
				main.append(name);
				const bits = [peer.address, peer.os, remoteSeen(peer)];
				main.append(el("div", "remote-row-sub", bits.filter(Boolean).join(" · ")));
				node.append(main);
				const acts = el("div", "remote-row-acts");
				if (peer.state === "blocked") {
					const unblock = btn(t("remote.unblock"), "sx-btn-quiet");
					unblock.addEventListener("click", () => run(window.pi.remoteUnblock(peer.deviceId), t("remote.title")));
					acts.append(unblock);
				} else {
					// The directions are separate asks: a device that grants us a token can
					// still be one we have not connected to, so the verb follows `controlling`
					// alone, not the row's `state`.
					if (!peer.controlling) {
						// The other machine still decides: this only sends the request, and its
						// approval card appears there with its own 3-minute budget.
						const connect = btn(t("remote.connect"));
						connect.title = t("remote.pairTitle", { device: peer.name });
						connect.addEventListener("click", () => {
							const request = requestPair(peer.deviceId, peer.name);
							if (!request) return;
							connect.disabled = true;
							connect.textContent = t("remote.connecting");
							void request.finally(() => {
								// The pushed state may repaint this row out of existence, so only
								// touch the button if it is still in the document.
								if (!connect.isConnected) return;
								connect.disabled = false;
								connect.textContent = t("remote.connect");
							});
						});
						acts.append(connect);
					}
					if (peer.state === "paired") {
						const forget = btn(t("remote.forget"), "sx-btn-quiet");
						forget.title = t("remote.forgetTitle", { device: peer.name });
						forget.addEventListener("click", () => {
							void confirmThen(t("remote.forget"), t("remote.forgetTitle", { device: peer.name }), t("remote.forget"))
								.then((yes) => {
									if (!yes) return;
									run(window.pi.remoteRevoke(peer.deviceId), t("remote.title"));
									notify(t("remote.forgotten", { device: peer.name }), "ok", 3000);
								});
						});
						acts.append(forget);
					}
				}
				if (acts.childElementCount > 0) node.append(acts);
				list.append(node);
			}
		}
		card.append(list);
		const foot = el("div", "remote-foot");
		foot.append(el("span", "sx-hint", t("remote.nearbyFoot")));
		const rescan = btn(t("remote.rescan"), "sx-btn-quiet");
		rescan.addEventListener("click", () => {
			rescan.disabled = true;
			rescan.textContent = t("remote.scanning");
			run(window.pi.remoteRescan(), t("remote.title"));
			setTimeout(() => {
				// The pushed state may not arrive at all (nothing out there): the
				// button has to come back regardless.
				if (rescan.isConnected) {
					rescan.disabled = false;
					rescan.textContent = t("remote.rescan");
				}
			}, 2500);
		});
		foot.append(rescan);
		card.append(foot);
		return card;
	};

	const tokens = (): HTMLElement => {
		const card = el("div", "sx-card");
		card.append(el("div", "sx-card-title", t("remote.tokens")));
		const holders = (state?.peers ?? []).filter((peer) => peer.state === "paired" && peer.tokenId);
		const list = el("div", "remote-list");
		if (holders.length === 0) {
			list.append(el("div", "sx-hint", t("remote.tokensEmpty")));
		} else {
			for (const peer of holders) {
				const node = el("div", "remote-row");
				const main = el("div", "remote-row-main");
				const name = el("div", "remote-row-name", peer.name);
				name.append(el("code", "remote-token-id", shortToken(peer.tokenId ?? "")));
				main.append(name);
				const bits = [peer.os, t("remote.grantedAt", { when: ago(peer.grantedAt ?? 0) })];
				if (peer.seenAt) bits.push(remoteSeen(peer));
				main.append(el("div", "remote-row-sub", bits.filter(Boolean).join(" · ")));
				node.append(main);
				node.append(el("span", "remote-tag", peer.scope === "once" ? t("remote.scopeOnce") : t("remote.scope")));
				const revoke = btn(t("remote.revoke"), "sx-btn-quiet");
				revoke.title = t("remote.revokeTitle", { device: peer.name });
				revoke.addEventListener("click", () => {
					void confirmThen(t("remote.revoke"), t("remote.revokeTitle", { device: peer.name }), t("remote.revoke"))
						.then((yes) => {
							if (!yes) return;
							run(window.pi.remoteRevoke(peer.deviceId), t("remote.title"));
							notify(t("remote.revoked"), "ok", 3000);
						});
				});
				node.append(revoke);
				list.append(node);
			}
		}
		card.append(list);
		const foot = el("div", "remote-foot");
		foot.append(el("span", "sx-hint", t("remote.tokensFoot")));
		if (holders.length > 0) {
			const all = btn(t("remote.revokeAll"), "sx-btn-quiet");
			all.addEventListener("click", () => {
				void confirmThen(t("remote.revokeAll"), t("remote.tokensFoot"), t("remote.revokeAll")).then((yes) => {
					if (yes) run(window.pi.remoteRevokeAll(), t("remote.title"));
				});
			});
			foot.append(all);
		}
		card.append(foot);
		return card;
	};

	const blocked = (): HTMLElement => {
		const card = el("div", "sx-card");
		card.append(el("div", "sx-card-title", t("remote.blockedDevices")));
		const list = el("div", "remote-list");
		const blockedPeers = (state?.peers ?? []).filter((peer) => peer.state === "blocked");
		if (blockedPeers.length === 0) {
			list.append(el("div", "sx-hint", t("remote.blockedEmpty")));
		} else {
			for (const peer of blockedPeers) {
				const node = el("div", "remote-row");
				const main = el("div", "remote-row-main");
				main.append(el("div", "remote-row-name", `${peer.name} · ${peer.address}`));
				main.append(el("div", "remote-row-sub", t("remote.blockedSub")));
				node.append(main);
				const unblock = btn(t("remote.unblock"), "sx-btn-quiet");
				unblock.addEventListener("click", () => run(window.pi.remoteUnblock(peer.deviceId), t("remote.title")));
				node.append(unblock);
				list.append(node);
			}
		}
		card.append(list);
		return card;
	};

	const activity = (): HTMLElement => {
		const card = el("div", "sx-card");
		card.append(el("div", "sx-card-title", t("remote.activity")));
		const lines = [...(state?.audit ?? [])].reverse().slice(0, 40);
		const list = el("div", "remote-audit");
		if (lines.length === 0) list.append(el("div", "sx-hint", t("remote.activityEmpty")));
		for (const line of lines) list.append(auditLine(line));
		card.append(list);
		card.append(hint(t("remote.auditFoot")));
		return card;
	};

	// ---- paint -----------------------------------------------------------------

	const paint = (): void => {
		if (!state) {
			pane.replaceChildren(el("div", "sx-hint", t("remote.loading")));
			return;
		}
		pane.replaceChildren(thisDevice(), nearby(), tokens(), blocked(), activity());
	};

	pane.append(el("div", "sx-hint", t("remote.loading")));
	void window.pi
		.remoteState()
		.then((next) => push(next))
		.catch((err) => notify(`${t("remote.title")}: ${errText(err)}`, "error", 6000));

	const off = window.pi.onRemoteState((next) => push(next));
	// A language switch relabels in place: `t()` resolves at call time, so a
	// repaint is enough and nothing has to be rebuilt from the outside.
	onLocaleChange(() => paint());

	// The pane lives as long as the settings document; `dispose` is not called on
	// close (the window is destroyed), so the subscription going stale with the
	// document is the expected lifecycle here.
	void off;
	return pane;
}

function shortToken(tokenId: string): string {
	return tokenId.length > 12 ? `${tokenId.slice(0, 6)}…${tokenId.slice(-4)}` : tokenId;
}

function remoteSeen(peer: RemotePeerDTO): string {
	return peer.seenAt ? t("remote.seenAgo", { when: ago(peer.seenAt) }) : "";
}

/** One line of the activity log: time, verb, device, and the free-form tail. */
function auditLine(entry: RemoteAuditDTO): HTMLElement {
	const node = el("div", "remote-audit-line");
	const time = new Date(entry.at);
	const stamp = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}:${String(time.getSeconds()).padStart(2, "0")}`;
	node.append(el("span", "remote-audit-t", stamp));
	const kind = entry.kind;
	const ok = kind === "pair_approved" || kind === "prompt_tab" || kind === "prompt_device" || kind === "pair_sent" || kind === "tab_action";
	const bad = kind === "pair_denied" || kind === "pair_blocked" || kind === "token_revoked" || kind === "pair_timeout";
	node.append(el("span", `remote-audit-a${ok ? " ok" : bad ? " err" : ""}`, AUDIT_LABELS[kind]));
	node.append(el("span", "remote-audit-n", entry.deviceName));
	if (entry.detail) node.append(el("span", "remote-audit-d", entry.detail));
	if (!entry.inbound) node.classList.add("remote-audit-out");
	return node;
}

/** Short verbs; the audit tail is English like the rest of the log. */
const AUDIT_LABELS: Record<RemoteAuditDTO["kind"], string> = {
	pair_request: "request",
	pair_approved: "paired",
	pair_denied: "denied",
	pair_blocked: "blocked",
	pair_timeout: "expired",
	token_revoked: "revoked",
	pair_sent: "asked",
	prompt_tab: "prompt",
	prompt_device: "prompt",
	tab_action: "acted",
};