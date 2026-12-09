/**
 * Reduces AgentSession events and message snapshots to compact, JSON-safe DTOs
 * before they cross IPC. The raw `message_update` event carries the full
 * partial assistant message on every token — forwarding deltas only keeps IPC
 * traffic ~two orders of magnitude smaller.
 */

import type {
	ChatMessageDTO,
	ContentBlockDTO,
	DiagramCardDTO,
	ImageCardDTO,
	SanitizedEvent,
	TaskCompletionCardDTO,
	TextCommentCardDTO,
	TextCommentKind,
	UpdateDTO,
} from "../shared/ipc-types.ts";

/**
 * Structural stand-in for the SDK's AgentMessage union (the type itself is not
 * exported from @roam-agent/roam-sdk's type surface). All access is defensive because
 * tool results and custom messages carry open-ended payloads.
 */
type AnyAgentMessage = { role: string; content?: unknown; [key: string]: unknown };

const TOOL_PREVIEW_LIMIT = 4096;
const TOOL_DIFF_LIMIT = 32768;
const DIAGRAM_SVG_LIMIT = 131072;
// Matches the HTML diagram tool's own input cap; truncation would cut markup
// mid-tag, so it only ever guards hand-edited transcripts.
const DIAGRAM_HTML_LIMIT = 262144;

/**
 * SVG renderer injected by session-host once the SDK is loaded (this module
 * cannot statically import @roam-agent/roam-sdk — the bundler hoists it above the
 * sdk-shim). Undefined until wired: embeds then ride with ASCII only.
 */
let diagramSvgRenderer: ((spec: unknown) => string) | undefined;
export function setDiagramSvgRenderer(fn: (spec: never) => string): void {
	diagramSvgRenderer = fn as (spec: unknown) => string;
}

/**
 * Lift a draw_diagram result's `details` into an embeddable figure payload.
 * Two shapes arrive here: the desktop's HTML diagram tool ({title?, html,
 * htmlPath?} — rendered in a static sandboxed iframe) and the legacy SDK
 * roam-diagram node-edge cards ({spec, ascii, htmlPath}, replayed
 * transcripts), whose layout is recomputed to inline SVG with the ASCII as
 * fallback for when no renderer is wired or the spec fails to lay out.
 */
function diagramCardFromDetails(details: unknown): DiagramCardDTO | undefined {
	if (!details || typeof details !== "object") return undefined;
	const d = details as Record<string, unknown>;
	if (typeof d.html === "string" && d.html) {
		const card: DiagramCardDTO = { html: truncate(d.html, DIAGRAM_HTML_LIMIT) };
		if (typeof d.title === "string" && d.title) card.title = truncate(d.title, 200);
		if (typeof d.htmlPath === "string" && d.htmlPath) card.htmlPath = d.htmlPath;
		return card;
	}
	if (typeof d.ascii !== "string" || !d.spec || typeof d.spec !== "object") return undefined;
	const spec = d.spec as Record<string, unknown>;
	if (!Array.isArray(spec.nodes)) return undefined;
	const card: DiagramCardDTO = {
		nodeCount: spec.nodes.length,
		edgeCount: Array.isArray(spec.edges) ? spec.edges.length : 0,
		ascii: truncate(d.ascii, TOOL_PREVIEW_LIMIT),
	};
	if (typeof spec.title === "string" && spec.title) card.title = spec.title;
	if (typeof d.htmlPath === "string" && d.htmlPath) card.htmlPath = d.htmlPath;
	if (diagramSvgRenderer) {
		try {
			card.svg = truncate(diagramSvgRenderer(spec), DIAGRAM_SVG_LIMIT);
		} catch {
			/* malformed spec — the card falls back to ASCII */
		}
	}
	return card;
}

/**
 * Shape-detect the SDK's BackgroundTaskCompletionDetails (pi packages/plus
 * background-tasks.ts) carried on a roam.task-finished custom message. The
 * toolName gate keeps arbitrary custom-message details from becoming cards.
 */
function taskCardFromDetails(details: unknown): TaskCompletionCardDTO | undefined {
	if (!details || typeof details !== "object") return undefined;
	const d = details as Record<string, unknown>;
	if (d.toolName !== "background_task") return undefined;
	if (typeof d.command !== "string") return undefined;
	if (d.status !== "completed" && d.status !== "failed") return undefined;
	return {
		toolName: "background_task",
		taskId: typeof d.taskId === "number" ? d.taskId : 0,
		command: d.command,
		status: d.status,
		exitCode: typeof d.exitCode === "number" ? d.exitCode : null,
		output: typeof d.output === "string" ? d.output : "",
	};
}

/**
 * Legacy fallback: transcripts written before the SDK attached tool-shaped
 * `details` only carry the formatted notification text
 * (formatTaskCompletionNotification). Parse it back into a card so resumed
 * sessions render like new ones. Format:
 *   completed: Background task N ("cmd") finished with exit code X.\n\n<output>
 *   failed:    Background task N ("cmd") failed: <output>
 */
function taskCardFromLegacyContent(customType: unknown, content: unknown): TaskCompletionCardDTO | undefined {
	if (customType !== "roam.task-finished" || typeof content !== "string") return undefined;
	const done = /^Background task (\d+) \("([\s\S]*?)"\) finished with exit code (\d+|unknown)\.(?:\n\n([\s\S]*))?$/.exec(content);
	if (done) {
		return {
			toolName: "background_task",
			taskId: Number(done[1]!),
			command: done[2]!,
			status: "completed",
			exitCode: done[3] === "unknown" ? null : Number(done[3]),
			output: done[4] ?? "",
		};
	}
	const failed = /^Background task (\d+) \("([\s\S]*?)"\) failed: ([\s\S]*)$/.exec(content);
	if (failed) {
		return {
			toolName: "background_task",
			taskId: Number(failed[1]!),
			command: failed[2]!,
			status: "failed",
			exitCode: null,
			output: failed[3]!,
		};
	}
	return undefined;
}

/**
 * Lift a preview_image result's `details` ({title?, mimeType, data, path?,
 * url?} — see main/image-tool.ts) into the inline-figure payload. Shape-
 * detected like the diagram card (no tool-name gate): an image/* mimeType
 * plus non-empty base64 data is what the desktop's own tool emits, and no
 * other in-tree tool produces that combination. The base64 is passed through
 * verbatim — truncating it would only corrupt the image; the tool enforces
 * the size cap at the source.
 */
function imageCardFromDetails(details: unknown): ImageCardDTO | undefined {
	if (!details || typeof details !== "object") return undefined;
	const d = details as Record<string, unknown>;
	if (typeof d.mimeType !== "string" || !d.mimeType.startsWith("image/")) return undefined;
	if (typeof d.data !== "string" || !d.data) return undefined;
	const card: ImageCardDTO = { mimeType: d.mimeType, data: d.data };
	if (typeof d.title === "string" && d.title) card.title = truncate(d.title, 200);
	if (typeof d.path === "string" && d.path) card.path = d.path;
	if (typeof d.url === "string" && d.url) card.url = d.url;
	return card;
}

/**
 * Lift the text_comment tool's `details` (pi packages/plus/src/extensions/
 * text-comment/types.ts) into the DTO the renderer draws as a passage with
 * its comments beside it. Shape-detected rather than name-gated, like the
 * image card: a `text` string plus a `placed` array of anchored spans is the
 * shape only this tool emits. Comment bodies and the passage ride verbatim —
 * they are what the user reads — bounded only by the tool's own caps.
 */
function textCommentCardFromDetails(details: unknown): TextCommentCardDTO | undefined {
	if (!details || typeof details !== "object") return undefined;
	const d = details as Record<string, unknown>;
	if (typeof d.text !== "string" || !Array.isArray(d.placed)) return undefined;
	const places: TextCommentCardDTO["places"] = [];
	for (const raw of d.placed as unknown[]) {
		if (!raw || typeof raw !== "object") continue;
		const p = raw as Record<string, unknown>;
		if (typeof p.anchor !== "string" || typeof p.summary !== "string") continue;
		if (typeof p.from !== "number" || typeof p.to !== "number") continue;
		const place: TextCommentCardDTO["places"][number] = {
			num: typeof p.num === "number" ? p.num : places.length + 1,
			kind: commentKind(p.kind),
			summary: p.summary,
			anchor: p.anchor,
			from: p.from,
			to: p.to,
		};
		if (typeof p.body === "string" && p.body) place.body = p.body;
		if (typeof p.overlapsWith === "number") place.overlapsWith = p.overlapsWith;
		places.push(place);
	}
	const unplaced: TextCommentCardDTO["unplaced"] = [];
	if (Array.isArray(d.unplaced)) {
		for (const raw of d.unplaced as unknown[]) {
			if (!raw || typeof raw !== "object") continue;
			const u = raw as Record<string, unknown>;
			unplaced.push({
				anchor: typeof u.anchor === "string" ? u.anchor : "",
				kind: commentKind(u.kind),
				summary: typeof u.summary === "string" ? u.summary : "",
				reason: typeof u.reason === "string" ? u.reason : "could not be placed",
			});
		}
	}
	if (places.length === 0 && unplaced.length === 0) return undefined;
	const card: TextCommentCardDTO = {
		format: d.format === "code" ? "code" : "prose",
		text: d.text,
		places,
		unplaced,
	};
	if (typeof d.title === "string" && d.title) card.title = d.title;
	if (typeof d.source === "string" && d.source) card.source = d.source;
	return card;
}

/** The three comment kinds the block colours; anything else reads as a note. */
function commentKind(value: unknown): TextCommentKind {
	return value === "term" || value === "risk" ? value : "note";
}

/**
 * Lift a tool result's unified diff (edit's `details.diff`) into a DTO field.
 * Shared by the toolResult message DTO and the `tool_execution_end` event —
 * the carded tool row renders git-diff style from the ToolBlock, so the diff
 * must reach the renderer on the event too, not only on the transcript
 * message. Capped so a giant edit can't bloat IPC.
 */
function toolDiffFromDetails(details: unknown): string | undefined {
	if (!details || typeof details !== "object") return undefined;
	const diff = (details as { diff?: unknown }).diff;
	if (typeof diff !== "string" || !diff) return undefined;
	return diff.length > TOOL_DIFF_LIMIT ? `${diff.slice(0, TOOL_DIFF_LIMIT)}\n… [diff truncated]` : diff;
}

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}… [truncated ${text.length - limit} chars]`;
}

function preview(value: unknown): string {
	if (value === undefined) return "";
	let text: string;
	if (typeof value === "string") text = value;
	else {
		try {
			text = JSON.stringify(value);
		} catch {
			text = String(value);
		}
	}
	return truncate(text, TOOL_PREVIEW_LIMIT);
}

/**
 * Tool args whose payload is essentially one shell command (bash and friends):
 * show the command itself instead of the JSON envelope, so the tool card
 * reads like the composer "!" block rather than `{"command":"…","timeout":…}`.
 */
function previewArgs(value: unknown): string {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const args = value as Record<string, unknown>;
		if (typeof args.command === "string" && args.command.trim() !== "") {
			const timeout = typeof args.timeout === "number" ? `  [timeout ${args.timeout}s]` : "";
			return truncate(args.command + timeout, TOOL_PREVIEW_LIMIT);
		}
	}
	return preview(value);
}

/**
 * Collapse a tool result envelope ({content:[{type:"text",…}], details, …})
 * to its human-readable text. Raw JSON.stringify here duplicated the output
 * (content + structuredContent) and buried it in braces.
 */
function previewResult(value: unknown): string {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const content = (value as Record<string, unknown>).content;
		if (Array.isArray(content)) {
			const text = content
				.map((block) => {
					const b = block as Record<string, unknown> | undefined;
					if (b?.type === "text" && typeof b.text === "string") return b.text;
					if (b?.type === "image") return "[image]";
					return "";
				})
				.filter(Boolean)
				.join("\n");
			// An empty text result is genuinely empty output — render nothing
			// rather than falling back to the JSON envelope.
			return truncate(text, TOOL_PREVIEW_LIMIT);
		}
	}
	return preview(value);
}

function toContentBlockDTO(block: unknown): ContentBlockDTO {
	const b = block as Record<string, unknown>;
	switch (b?.type) {
		case "text":
			// Displayed chat text is never truncated — the assistant's full reply
			// must render intact both live (message_end) and on resume (snapshot).
			return { type: "text", text: String(b.text ?? "") };
		case "thinking":
			return { type: "thinking", thinking: String(b.thinking ?? ""), redacted: b.redacted === true };
		case "toolCall":
			return { type: "toolCall", id: String(b.id ?? ""), name: String(b.name ?? ""), arguments: b.arguments };
		case "image":
			return { type: "image", placeholder: true };
		default:
			return { type: "text", text: "[unknown content block]" };
	}
}

/** Convert a finalized SDK message to a display DTO (safe for structured clone). */
export function messageToDTO(message: AnyAgentMessage): ChatMessageDTO {
	const m = message as Record<string, unknown>;
	const dto: ChatMessageDTO = {
		role: m.role as ChatMessageDTO["role"],
		content: typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map(toContentBlockDTO) : "",
		provider: m.provider as string | undefined,
		model: m.model as string | undefined,
		errorMessage: m.errorMessage as string | undefined,
		toolCallId: m.toolCallId as string | undefined,
		toolName: m.toolName as string | undefined,
		isError: m.isError as boolean | undefined,
		customType: m.customType as string | undefined,
		display: m.display as boolean | undefined,
		timestamp: m.timestamp as number | undefined,
	};
	// The edit tool's result carries a display-formatted diff in `details`;
	// lift it so the renderer can show a colorful diff (live and replay alike,
	// since snapshots go through this same function).
	if (dto.role === "toolResult") {
		const details = m.details as Record<string, unknown> | undefined;
		const diff = toolDiffFromDetails(details);
		if (diff) dto.diff = diff;
		const diagram = diagramCardFromDetails(details);
		if (diagram) dto.diagram = diagram;
		const image = imageCardFromDetails(details);
		if (image) dto.image = image;
		const textComment = textCommentCardFromDetails(details);
		if (textComment) dto.textComment = textComment;
	}
	// A background-task completion arrives as a roam.task-finished custom
	// message whose `details` are tool-shaped (the SDK wraps it as the
	// background_task tool); lift them so the renderer draws a tool card
	// (live and replay alike, since snapshots go through this function).
	if (dto.role === "custom") {
		const task = taskCardFromDetails(m.details) ?? taskCardFromLegacyContent(dto.customType, dto.content);
		if (task) dto.task = task;
	}
	// "!" bash-mode record: the executor's fields ride beside the role.
	if (dto.role === "bashExecution") {
		dto.command = typeof m.command === "string" ? m.command : "";
		dto.output = typeof m.output === "string" ? m.output : "";
		dto.exitCode = typeof m.exitCode === "number" ? m.exitCode : null;
		dto.cancelled = m.cancelled === true;
		dto.truncated = m.truncated === true;
		if (typeof m.fullOutputPath === "string") dto.fullOutputPath = m.fullOutputPath;
		dto.excludeFromContext = m.excludeFromContext === true;
		dto.content = "";
	}
	const usage = m.usage as Record<string, unknown> | undefined;
	if (usage && dto.role === "assistant") {
		const cost = usage.cost as Record<string, unknown> | undefined;
		dto.usage = {
			input: Number(usage.input ?? 0),
			output: Number(usage.output ?? 0),
			cacheRead: Number(usage.cacheRead ?? 0),
			cacheWrite: Number(usage.cacheWrite ?? 0),
			total: Number(usage.totalTokens ?? 0),
			costTotal: Number(cost?.total ?? 0),
		};
	}
	return dto;
}

/** Extract a compact tool-call preview from a partial message's content block. */
function toolCallPreview(partial: unknown, contentIndex: number) {
	const content = (partial as Record<string, unknown>)?.content;
	const block = Array.isArray(content) ? (content[contentIndex] as Record<string, unknown> | undefined) : undefined;
	return {
		id: String(block?.id ?? ""),
		name: String(block?.name ?? "tool"),
		argumentsPreview: preview(block?.arguments),
	};
}

/** Reduce a raw AgentSessionEvent to its sanitized DTO form; null = drop. */
export function sanitizeEvent(event: Record<string, unknown>): SanitizedEvent | null {
	switch (event.type) {
		case "turn_start":
		case "agent_start":
		case "agent_settled":
		case "message_start":
			return { type: event.type } as SanitizedEvent;

		case "agent_end":
			return { type: "agent_end", willRetry: event.willRetry === true };

		case "message_end":
			return { type: "message_end", message: messageToDTO(event.message as AnyAgentMessage) };

		case "message_update": {
			const e = event.assistantMessageEvent as Record<string, unknown> | undefined;
			if (!e) return null;
			let update: UpdateDTO;
			switch (e.type) {
				case "text_start":
				case "thinking_start":
					update = { type: e.type, contentIndex: Number(e.contentIndex) };
					break;
				case "text_delta":
				case "thinking_delta":
				case "toolcall_delta":
					update = { type: e.type, contentIndex: Number(e.contentIndex), delta: String(e.delta ?? "") };
					break;
				case "text_end":
				case "thinking_end":
					update = { type: e.type, contentIndex: Number(e.contentIndex), content: String(e.content ?? "") };
					break;
				case "toolcall_start":
				case "toolcall_end":
					update = {
						type: e.type,
						contentIndex: Number(e.contentIndex),
						toolCall: toolCallPreview(e.partial, Number(e.contentIndex)),
					};
					break;
				case "done":
					update = { type: "done", reason: String(e.reason ?? "stop"), message: messageToDTO(e.message as AnyAgentMessage) };
					break;
				case "error":
					update = { type: "error", reason: String(e.reason ?? "error"), message: messageToDTO(e.error as AnyAgentMessage) };
					break;
				default:
					return null;
			}
			return { type: "message_update", update };
		}

		case "tool_execution_start":
			return {
				type: "tool_execution_start",
				toolCallId: String(event.toolCallId ?? ""),
				toolName: String(event.toolName ?? "tool"),
				argsPreview: previewArgs(event.args),
			};

		case "tool_execution_update":
			return {
				type: "tool_execution_update",
				toolCallId: String(event.toolCallId ?? ""),
				partialResultPreview: previewResult(event.partialResult),
			};

		case "tool_execution_end": {
			const details = (event.result as Record<string, unknown> | undefined)?.details;
			return {
				type: "tool_execution_end",
				toolCallId: String(event.toolCallId ?? ""),
				resultPreview: previewResult(event.result),
				isError: event.isError === true,
				diagram: diagramCardFromDetails(details),
				image: imageCardFromDetails(details),
				textComment: textCommentCardFromDetails(details),
				diff: toolDiffFromDetails(details),
			};
		}

		case "compaction_start":
			return { type: "compaction_start", reason: String(event.reason ?? "manual") };

		case "compaction_end": {
			const result = event.result as Record<string, unknown> | undefined;
			const tokensBefore = Number(result?.tokensBefore);
			const estimatedTokensAfter = Number(result?.estimatedTokensAfter);
			return {
				type: "compaction_end",
				reason: String(event.reason ?? "manual"),
				aborted: event.aborted === true,
				errorMessage: event.errorMessage as string | undefined,
				tokensBefore: Number.isFinite(tokensBefore) ? tokensBefore : undefined,
				estimatedTokensAfter: Number.isFinite(estimatedTokensAfter) ? estimatedTokensAfter : undefined,
			};
		}

		case "queue_update": {
			const steering = event.steering;
			const followUp = event.followUp;
			return {
				type: "queue_update",
				steering: Array.isArray(steering) ? steering.map(String) : [],
				followUp: Array.isArray(followUp) ? followUp.map(String) : [],
			};
		}

		case "session_info_changed":
			return { type: "session_info_changed", name: event.name as string | undefined };

		case "thinking_level_changed":
			return { type: "thinking_level_changed", level: String(event.level ?? "") };

		case "auto_retry_start":
			return {
				type: "auto_retry_start",
				attempt: Number(event.attempt ?? 1),
				maxAttempts: Number(event.maxAttempts ?? 1),
				errorMessage: String(event.errorMessage ?? ""),
			};

		case "auto_retry_end":
			return {
				type: "auto_retry_end",
				success: event.success === true,
				attempt: Number(event.attempt ?? 1),
				finalError: event.finalError as string | undefined,
			};

		case "entry_appended":
			// Only used as a "history changed" signal; the entry itself stays in main.
			return { type: "entry_appended" };

		case "bash_execution_update":
			return null; // per-chunk terminal mirroring; not needed in the desktop UI

		default:
			return null;
	}
}

/** Snapshot of a resumed session for display: every message on the session's
 *  active branch (leaf→root path from `SessionManager.getBranch()`), so the
 *  chat window reaches back to the first message. `session.messages` cannot
 *  be used here — it is the compaction-aware model context, which omits
 *  everything the last compaction summarized away. Compaction entries become
 *  divider notices; context_edit/model_change/etc. entries are skipped
 *  (display shows the original messages, ignoring context-only edits). */
export function sanitizeBranchSnapshot(branch: readonly unknown[]): ChatMessageDTO[] {
	const out: ChatMessageDTO[] = [];
	for (const raw of branch) {
		const entry = raw as { type?: string; message?: unknown };
		if (entry?.type === "message") {
			const dto = messageToDTO(entry.message as AnyAgentMessage);
			if (dto.role !== "system") out.push(dto);
		} else if (entry?.type === "compaction") {
			out.push({
				role: "custom",
				content: "Context compacted — the model's memory of the earlier messages above was summarized",
				display: true,
			});
		}
	}
	return out;
}
