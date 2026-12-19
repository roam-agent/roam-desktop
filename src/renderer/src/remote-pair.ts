/**
 * "Let this Mac control you" — the one pairing flow, reachable from two doors.
 *
 * The sidebar's device sheet and Settings › Remote's nearby list both end up here,
 * because the request is identical from either side of the app: this machine asks,
 * *that* machine shows the approval card, and only an approval there mints a token.
 * Whatever the answer, it is reported in the window the user is looking at.
 *
 * One request at a time. The answer arrives as a modal card on the other machine, so
 * a second request would ask the same person to decide twice about the same pair.
 */

import type { RemotePairResultDTO } from "../../shared/ipc-types.ts";
import { t } from "../../shared/i18n/index.ts";
import { notify } from "./dialogs.ts";

let busy = false;

/** What to say about an answer: nothing for a cancel, otherwise the wording in the catalogue. */
export function pairNotice(
	result: RemotePairResultDTO,
	device: string,
): { text: string; kind: "ok" | "info" | "error"; ms: number } | null {
	if (result.status === "approved") {
		// The grant can be empty — a machine with nothing open is still paired.
		return { text: t("remote.pairApproved", { device, count: result.device?.tabs.length ?? 0 }), kind: "ok", ms: 5000 };
	}
	if (result.status === "cancelled") return null;
	const text: Record<string, string> = {
		denied: t("remote.pairDenied", { device }),
		blocked: t("remote.pairBlocked", { device }),
		timeout: t("remote.pairTimeout", { device }),
		unreachable: t("remote.pairUnreachable", { device }),
	};
	return { text: text[result.status] ?? t("remote.pairDenied", { device }), kind: result.status === "timeout" ? "info" : "error", ms: 6000 };
}

/**
 * Send the request and report the answer. Resolves when it settled; `null` when a
 * request is already in flight, which the caller should treat as "nothing happened"
 * (and leave its own button alone, since the first one owns the spinner).
 */
export function requestPair(deviceId: string, device: string): Promise<void> | null {
	if (busy) return null;
	busy = true;
	return window.pi
		.remotePair(deviceId)
		.then((result) => {
			const notice = pairNotice(result, device);
			if (notice) notify(notice.text, notice.kind, notice.ms);
		})
		.catch((err) => notify(t("app.sendFailed", { message: String((err as Error)?.message ?? err) }), "error"))
		.finally(() => {
			busy = false;
		});
}