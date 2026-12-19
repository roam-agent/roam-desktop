// The desktop's open_session tool: the agent's own, first-class way to open a
// session tab in the window it is running in — the UI half of "drive the app"
// without computer-use. Registered through `customTools` in session-host.ts
// (same wiring as draw_diagram / preview_image).
//
// This module only shapes the tool: it validates the input and hands the
// request to the host, which pushes it to the renderer and waits for its
// answer. Tab creation deliberately stays renderer-side (resolve the folder's
// remembered profile, create the tab, ensure the session, send the first
// prompt) so a tab opened by an agent is indistinguishable from one opened by
// the user — same profile resolution, same permission default, same transcript
// wiring. Main cannot mint a tab the window does not know how to paint.
import "./sdk-shim.ts";
import { Type } from "typebox";
import type { OpenSessionAckDTO, OpenSessionRequestDTO } from "../shared/ipc-types.ts";

// SDK value import stays dynamic: static ones hoist above the shim.
const { defineTool } = await import("@roam-agent/roam-sdk");

export const OPEN_SESSION_TOOL_NAME = "open_session";

/** How a request leaves this module: the host pushes it to the window and
 *  resolves with the window's answer (`requestId` is the host's to mint). */
export type OpenSessionRequester = (req: Omit<OpenSessionRequestDTO, "requestId">) => Promise<OpenSessionAckDTO>;

const openSessionSchema = Type.Object({
	cwd: Type.Optional(
		Type.String({
			description:
				"Folder the new session works in. Omit it and the new session is a cowork session — there is no default folder.",
		}),
	),
	kind: Type.Optional(
		Type.Union([Type.Literal("project"), Type.Literal("cowork")], {
			description:
				'Optional cross-check rather than a default: a cwd opens a "project" session, no cwd opens a "cowork" one, and "project" without a cwd is an error. "cowork" ignores any cwd.',
		}),
	),
	prompt: Type.Optional(
		Type.String({
			description:
				"First message for the new session — it starts working on it immediately. Omit to open an idle tab the user fills in.",
		}),
	),
});

type OpenSessionInput = { cwd?: string; kind?: "project" | "cowork"; prompt?: string };

/** One line of a prompt for the tool's own result text (the whole thing is
 *  already in the new tab, so it need not be repeated verbatim). */
function excerpt(text: string, limit = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

export function createOpenSessionTool(request: OpenSessionRequester): ReturnType<typeof defineTool> {
	return defineTool({
		name: OPEN_SESSION_TOOL_NAME,
		label: "Open Session",
		description: `Open a new Roam session in a tab of this window (visible to the user), optionally sending its first prompt so it starts working immediately.

This is how you start another session yourself instead of asking the user to press + or driving the app by computer-use. The tab behaves exactly like a hand-opened one: it resolves the folder's remembered profile, shows in the tab strip and the history sidebar, and keeps streaming while the user works elsewhere.

The new session is separate from yours: it does not see this conversation, and your future prompts do not reach it. One call = one tab.`,
		promptSnippet: "Open a new Roam session tab (optionally with a first prompt)",
		promptGuidelines: [
			"Use open_session when the user asks you to start a separate session, or when a piece of work deserves its own tab and conversation instead of a sub-agent call inside this one.",
			"Pass the prompt that should be the new session's first message — the new tab runs it at once. Without a prompt the tab opens idle.",
			"Name a cwd only when the new session belongs in a specific folder — that makes it a project session. With no cwd it is a cowork session with its own scratch workspace; there is no default folder to inherit.",
			"The new session cannot see this conversation: restate anything it needs in the prompt.",
			"Do not re-send that prompt from this session afterwards, and do not report the tab as opened until the tool result confirms it.",
		],
		parameters: openSessionSchema,
		executionMode: "parallel",
		execute: async (_toolCallId, params: OpenSessionInput) => {
			const folder = params.cwd?.trim() ?? "";
			// Kind comes from the folder, never from a default: Roam has no default
			// project folder, so a call that names none is a cowork session (the host
			// mints its workspace). The calling tab's own folder is NOT inherited —
			// that would open a project in a directory nobody picked.
			if (params.kind === "project" && !folder) {
				throw new Error(
					'open_session: kind "project" needs a cwd — there is no default project folder. Name a folder, or omit kind to open a cowork session.',
				);
			}
			// An explicit "cowork" wins over a cwd (the cwd is then simply ignored).
			const kind = params.kind === "cowork" || !folder ? "cowork" : "project";
			const cwd = kind === "cowork" ? undefined : folder;
			const prompt = params.prompt?.trim() || undefined;
			const ack = await request({ cwd, kind, prompt });
			if (!ack.ok) {
				throw new Error(`open_session: ${ack.error ?? "the window could not open the session."}`);
			}
			const where = ack.cwd ?? cwd ?? "a cowork workspace";
			const first = prompt ? ` It is running this first prompt: "${excerpt(prompt)}".` : " It is idle until someone types in it.";
			return {
				content: [
					{
						type: "text" as const,
						// The raw tab id lives in `details` only: it is what the host keyed the
						// tab by, not something either reader can act on.
						text: `Opened a ${kind} session tab in ${where}.${first} It is visible in the tab strip and is a conversation of its own — this one cannot see it.`,
					},
				],
				details: { tabId: ack.tabId, cwd: ack.cwd, kind },
			};
		},
	});
}