/**
 * Remote control (LAN collaboration)
 *
 * One namespace for both sides of the feature: the Settings › Remote pane and the
 * approval card on the machine being controlled, and the Remote group in the
 * sidebar plus the remote tab's chrome on the machine doing the controlling.
 *
 * Split out of `en.ts` only for size. `scripts/test-i18n.mjs` fails on a duplicate,
 * because the spread would silently let one part win.
 */

export const remoteMessages = {
	// ---- settings pane: this device ---------------------------------------------
	"remote.title": "Remote control",
	"remote.sub":
		"Other Roam Desktops on this network can ask to control this one. Nothing is exposed without a token you grant here, a token is minted only after you approve the device, and every request lands in the activity log below.",
	"remote.thisDevice": "This device",
	"remote.enable": "Allow remote control",
	"remote.enableSub":
		"Serve the API on the LAN and answer discovery beacons. Off is a full stop: no listener, no beacon, and existing tokens stop working.",
	"remote.name": "Device name",
	"remote.nameSub": "What other Roam Desktops see in their list. Leave it empty to use the computer's name.",
	"remote.port": "API port",
	"remote.portSub":
		"TCP {port}, discovery beacon on UDP {discover}. Both are unusual, so a bind is rarely refused.",
	"remote.portInvalid": "Ports must be between 1024 and 65535, and the two must differ.",
	"remote.advertised": "Advertised as",
	"remote.advertisedSub": "Announced every 5 s; a peer drops you after 15 s of silence.",
	"remote.stopped": "Off — nothing listens, and existing tokens get no answer.",
	"remote.loading": "Reading this Mac's remote settings…",

	// ---- settings pane: discovery ------------------------------------------------
	"remote.nearby": "Nearby devices",
	"remote.nearbyEmpty": "No other Roam desktop is beaconing on this network.",
	"remote.nearbyFoot": "Connecting runs both ways: Connect asks that machine to let this Mac control it, and the approval card appears there; when it asks you, the card appears here — so one row can read both connected and connecting. A device on another subnet never beacons.",
	"remote.rescan": "Rescan",
	"remote.scanning": "Scanning…",
	"remote.forget": "Forget",
	"remote.forgetTitle": "Drop the token this Mac minted for {device}",
	"remote.forgotten": "{device} forgotten",
	"remote.forgottenBody": "Its token is gone (401). It can ask again whenever it likes.",
	"remote.tagConnected": "connected",
	"remote.tagConnecting": "connecting",
	"remote.tagBlocked": "blocked",
	"remote.tagConnectedTitle": "This Mac is connected to {device}",
	"remote.tagConnectingTitle": "{device} is connected to this Mac",
	"remote.connect": "Connect",
	"remote.connecting": "Connecting…",
	"remote.pairTitle": "Ask {device} to let this Mac control it",
	"remote.blockedSub": "still beaconing · requests refused with 403",
	"remote.seenAgo": "seen {when}",
	"remote.unblock": "Unblock",

	// ---- settings pane: tokens, blocks, log --------------------------------------
	"remote.tokens": "Granted tokens",
	"remote.tokensEmpty": "No device holds a token. One is minted only when you approve a request here.",
	"remote.tokensFoot":
		"A token is full control of this window's agent: it can read running tabs, prompt them, and prompt a new one — with this machine's permission mode.",
	"remote.revoke": "Revoke",
	"remote.revokeTitle": "Revoke the token held by {device}",
	"remote.revokeAll": "Revoke all",
	"remote.revoked": "{device} revoked",
	"remote.revokedBody": "Its token answers 401 from now on. Tabs it was watching stay open here.",
	"remote.grantedAt": "granted {when}",
	"remote.scope": "tabs · prompts",
	"remote.scopeOnce": "one request",
	"remote.blockedDevices": "Blocked devices",
	"remote.blockedEmpty": "Nothing is blocked.",
	"remote.activity": "Recent activity",
	"remote.activityEmpty": "Nothing yet.",
	"remote.auditFoot": "Kept in memory for the last 200 events; it is never written to disk.",

	// ---- approval card (the machine being controlled) ----------------------------
	"remote.askTitle": "{device} asks to control this Mac",
	"remote.askSub": "{host} · {os} · Roam {version} · first request from this device",
	"remote.askSubRepeat": "{host} · {os} · Roam {version} · this device held a token before",
	"remote.askExpires": "expires in {time}",
	"remote.askBody":
		"Approving mints a token. That machine can then list this Mac's running sessions, prompt them, and send a prompt of its own — running with your permission mode ({mode}) — until you revoke it under Settings › Remote.",
	"remote.askToken": "Token",
	"remote.askScope": "Scope",
	"remote.askScopeValue": "running tabs · prompts",
	"remote.askLasts": "Lasts",
	"remote.askLastsValue": "until revoked",
	"remote.askWarn": "Plain HTTP on your LAN — a token is not a sandbox.",
	"remote.askBlock": "Block device",
	"remote.askOnce": "Allow once",
	"remote.askRemember": "Allow & remember",
	"remote.askApproved": "Approved — {device} may control this Mac",
	"remote.askDenied": "Denied — no token was minted",
	"remote.askBlocked": "{device} is blocked; its next request is refused with 403",
	"remote.askTimeout": "{device} stopped asking — no token was minted",

	// ---- sidebar: the Remote group (the controlling machine) ---------------------
	"remote.group": "Remote",
	"remote.peerSub": "{host} · {count} running",
	"remote.peerNoTabs": "no open tabs",
	"remote.blockedOnThis": "blocked on this Mac · no token",
	"remote.deviceActions": "Device actions",
	"remote.pairButton": "Connect a device…",
	"remote.refresh": "Refresh its tabs",
	"remote.refreshAll": "Refresh devices and their open sessions",
	"remote.running": "running",
	"remote.idle": "idle",
	"remote.sendPrompt": "Send a prompt…",
	"remote.sendPromptSub": "runs on {device} — silently, with no tab there",

	// ---- pairing, from the controlling side --------------------------------------
	"remote.waiting": "Waiting for {device} to approve",
	"remote.waitingSub": "The token arrives when it does. {time} of {total} left",
	"remote.pairCancel": "Cancel the request",
	"remote.pairApproved": "{device} approved — {count} running sessions visible now.",
	"remote.pairDenied": "{device} declined the request.",
	"remote.pairTimeout": "{device} did not answer in 3 minutes. Nothing was granted.",
	"remote.pairBlocked": "{device} has blocked this Mac.",
	"remote.pairUnreachable": "Cannot reach {device} on this network.",
	"remote.pairCancelled": "Request cancelled.",
	"remote.device": "that device",
	"remote.notRoam": "{device} is not a Roam desktop.",
	"remote.pairBusy": "{device} already has a request open — approve or decline it there.",

	// ---- remote tab chrome -------------------------------------------------------
	"remote.tabChip": "Controlled session on {device}",
	"remote.closeTab": "Close this tab — the session on {device} keeps running",
	"remote.banner":
		"{device} — prompts and stop are yours; its files, /cd and /export answer from there. Rewind and fork stay on that machine.",
	"remote.bannerLink": "Connection…",
	"remote.streamedFrom": "streamed from {device}",
	"remote.placeholder": "Prompt {device}'s session…",
	"remote.attachmentsOff": "Attachments belong to the machine that owns the session",
	"remote.draftOff": "The draft lives here, the session does not",
	"remote.cwd": "{device} · {path}",
	"remote.disconnected": "{device} stopped answering — the tab stays, the stream does not.",
	"remote.sendTo": "Send to {device}",
	"remote.stopRemote": "Stop the run on {device}",
	"remote.promptSent": "Delivered to {device} — it runs there silently; no tab opens.",
	"remote.noTarget": "No device is reachable right now.",
	"remote.localOnly": "This tab is a session on {device} — that action stays there.",
	"remote.cloned": "Cloned on {device} — the new tab is there, not here.",
	"remote.cdTitle": "Change {device}'s session folder",
	"remote.cdDone": "That session now works in {path}",
	"remote.cdFailed": "Could not change folder: {error}",
	"remote.noCommands": "The target machine lists its own commands; the composer is prompt-only here.",
} as const;

export const remoteMessagesPlurals = {
	"plural.peers": { one: "{count} peer", other: "{count} peers" },
	"plural.remoteTabs": { one: "{count} remote", other: "{count} remote" },
} as const;