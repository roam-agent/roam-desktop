/**
 * Chat view: renders a tab's ChatItem list, plus the live streaming buffer.
 * Appends are incremental; streaming deltas mutate the tail node's text
 * directly so per-token updates never re-render the list.
 */

import { isImagePath } from "../../shared/attachments.ts";
import type { ChatMessageDTO, ContentBlockDTO, TaskCompletionCardDTO } from "../../shared/ipc-types.ts";
import { thumbSrc, thumbSrcSync } from "./image-thumb.ts";
import { renderDiffView, renderAddedFile } from "./diff-view.ts";
import { renderDiagramEmbed } from "./diagram-view.ts";
import { renderImageEmbed } from "./image-view.ts";
import { renderTextCommentBlock } from "./text-comment-view.ts";
import { renderMarkdownToHtml, enhanceCodeBlocks, escapeHtml } from "./markdown.ts";
import { notify } from "./dialogs.ts";
import { renderPanelCard } from "./panel-view.ts";
import { icon } from "./icons.ts";
import { isRemoteTab, store, type ChatItem, type TabState, type ToolBlock } from "./store.ts";
import { onLocaleChange, t } from "../../shared/i18n/index.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function toolBlockFor(tab: TabState, toolCallId: string): ToolBlock | undefined {
	return tab.tools.get(toolCallId);
}

/**
 * Fold policy for agent tool rows. Tools in AUTO_OPEN_TOOLS follow the
 * thinking-block rule (the newest of the current turn unfolds while it
 * streams, everything folds when the turn settles); every other tool row
 * folds by default. Manual toggles persist per toolCallId (ChatView keeps
 * the override map) so re-renders don't undo a user choice.
 */
interface ToolFold {
	isOpen: (toolCallId: string, name: string) => boolean;
	onToggle: (toolCallId: string, open: boolean) => void;
}

function toolCallStatus(tab: TabState, toolCallId: string): string {
	return toolBlockFor(tab, toolCallId)?.status ?? "running";
}

/** A bash toolResult whose content already lives in its tool-call card
 *  (command + full output when expanded). Rendering the transcript's
 *  standalone result row too would duplicate the card, so renderTab skips
 *  it. The card must actually exist: the matching toolCall block is in the
 *  assistant item, and tab.tools carries the block (live run or rebuilt
 *  transcript) — otherwise the row renders as before. */
export function isCardedBashResult(tab: TabState, item: ChatItem): boolean {
	return (
		item.kind === "toolResult" &&
		item.message.toolName === "bash" &&
		!!item.message.toolCallId &&
		tab.tools.has(item.message.toolCallId)
	);
}

/**
 * The prototype's tool node: one glyph per tool family, drawn in a small
 * rounded square at the head of the row.
 */
const TOOL_SYMBOLS: Record<string, string> = {
	read: "file",
	edit: "pencil",
	write: "pencil",
	bash: "terminal",
	background_task: "terminal",
	grep: "search",
	glob: "search",
	web_search: "search",
	list: "list",
	preview_image: "image",
	// Opens a tab in this window — the + affordance is what the call amounts to.
	open_session: "plus",
};

/** Chip tint families: read, grep, bash, edit, everything else. */
const TOOL_KINDS: Record<string, string> = {
	read: "read",
	grep: "grep",
	glob: "grep",
	list: "grep",
	bash: "bash",
	background_task: "bash",
	edit: "edit",
	write: "edit",
};

function toolNode(name: string, running = false): HTMLElement {
	const node = el("span", "tool-node");
	// While the call is in flight the node turns into the prototype's spinner:
	// the refresh glyph at ic-sm (13px), rotating once per 1.1s (prototype:
	// <span class="tool-node"><svg class="ic ic-sm spin">). It returns to the
	// tool's own symbol once the result lands.
	if (running) {
		node.append(icon("refresh", "sm", "spin"));
		return node;
	}
	node.append(icon(TOOL_SYMBOLS[name] ?? "cube"));
	return node;
}

function toolChip(name: string): HTMLElement {
	const chip = el("span", "tool-name", name);
	chip.dataset.kind = TOOL_KINDS[name] ?? "other";
	return chip;
}

/**
 * One line of what the call acted on, the way the prototype labels a row:
 * a path for the file tools, the sanitised args preview for everything else.
 */
/** Which argument names what the call acted on, per tool. */
const TOOL_SUMMARY_ARG: Record<string, string[]> = {
	read: ["file_path", "path"],
	edit: ["file_path", "path"],
	write: ["file_path", "path"],
	bash: ["command"],
	grep: ["pattern"],
	glob: ["pattern"],
	list: ["path"],
	web_search: ["query"],
	// The agent's own tab-opening tool: the first prompt is the sentence that
	// says what the new session is for, so the row reads as that.
	open_session: ["prompt", "cwd"],
};

function toolSummary(
	tab: TabState,
	toolCallId: string,
	name: string,
	preview: string
): string {
	const args = findToolCallArgs(tab, toolCallId);
	for (const key of TOOL_SUMMARY_ARG[name] ?? []) {
		const value = (args as Record<string, unknown> | undefined)?.[key];
		if (typeof value === "string" && value.trim()) return value.trim().split("\n")[0]!.trim();
	}
	return preview.split("\n")[0]?.trim() ?? "";
}

/**
 * Tool-call row: header (icon + name + status) toggle-open. Rows render
 * folded by default (`openByDefault` carries the fold policy's auto-open —
 * only the newest write/edit mid-stream — plus manual opens across
 * re-renders); `onToggle` records manual folds/expands so later re-renders
 * respect them.
 */
function renderToolRow(
	tab: TabState,
	toolCallId: string,
	fallbackName: string,
	openByDefault = false,
	onToggle?: (toolCallId: string, open: boolean) => void
): HTMLElement {
	const tool = toolBlockFor(tab, toolCallId);
	const name = tool?.name ?? fallbackName;
	const status = tool?.status ?? "running";
	const row = el("div", `tool-row tool-${status}`);
	if (openByDefault) row.classList.add("tool-open");
	const header = el("div", "tool-header");
	// The prototype's row: glyph node, tinted name chip, one-line argument
	// summary, then a right-hand meta cluster (status word, verdict, chevron).
	row.dataset.tool = TOOL_KINDS[name] ?? "other";
	header.append(toolNode(name, status === "running"));
	header.append(toolChip(name));
	const summary = toolSummary(tab, toolCallId, name, tool?.argsPreview ?? "");
	if (summary) header.append(el("span", "tool-sum", summary));
	const meta = el("span", "tool-meta");
	// Running rows carry the bare word (mono, faint) instead of a verdict glyph:
	// the turning node already says "in flight", so a ▸ here read as fold state.
	meta.append(el("span", "tool-status", status));
	if (status !== "running") meta.append(el("span", "tool-icon", status === "error" ? "✗" : "✓"));
	header.append(meta);
	row.append(header);
	// The row folds by default; the header is the toggle. A chevron in the
	// meta cluster advertises the fold state — without it a folded row just
	// looks like a one-line summary with no affordance.
	let hint: HTMLElement | null = null;
	const wireToggle = () => {
		header.classList.add("tool-toggle");
		hint = el("span", "tool-fold-hint", row.classList.contains("tool-open") ? "▾" : "▸");
		meta.append(hint);
		header.addEventListener("click", () => {
			const open = row.classList.toggle("tool-open");
			if (hint) hint.textContent = open ? "▾" : "▸";
			onToggle?.(toolCallId, open);
		});
	};

	const body = el("div", "tool-body");
	// edit/write render git-diff style instead of the raw JSON args + result
	// text. The result's own diff wins; without one (still running, or the
	// edit failed to match) a synthetic diff is built from the args' edits
	// array, so an errored edit never falls back to the raw JSON blob. Only
	// while the args are still an unparsed stream preview do the plain
	// previews stay. The result text is kept whenever it carries information
	// the diff doesn't: always on error, and as the sole body without a diff.
	let diffShown = false;
	if (tool) {
		if (name === "edit") {
			if (tool.diff) {
				body.append(renderDiffView(tool.diff));
				diffShown = true;
			} else {
				const args = findToolCallArgs(tab, toolCallId);
				const argsDiff = args ? editArgsDiff(args) : undefined;
				if (argsDiff) {
					body.append(renderDiffView(argsDiff));
					diffShown = true;
				}
			}
		} else if (name === "write") {
			const args = findToolCallArgs(tab, toolCallId);
			if (typeof args?.content === "string" && args.content.trim() !== "") {
				body.append(renderAddedFile(args.content));
				diffShown = true;
			}
		}
	}
	if (!diffShown) {
		const args = tool?.argsPreview ?? "";
		if (args) body.append(el("pre", "tool-pre tool-args", args));
	}
	// A failed call's result IS the error — style it as the card's verdict
	// (danger-tinted block), not as dim "what ran" output.
	if (tool?.resultPreview && (!diffShown || tool.status === "error")) {
		body.append(el("pre", `tool-pre tool-result${tool.status === "error" ? " tool-error-text" : ""}`, tool.resultPreview));
	}
	if (body.childElementCount > 0) {
		wireToggle();
		row.append(body);
	}
	return row;
}

/**
 * Open a prompt attachment with the OS default application (folders land in
 * Finder/Explorer). `shell.openPath` resolves to "" on success and an error
 * string otherwise — a file moved or deleted since the prompt is the common
 * miss — so any non-empty result has to surface: a click that silently does
 * nothing reads exactly like a broken link.
 */
function openAttachment(path: string): void {
	try {
		void window.pi.openPath(path).then(
			(err) => {
				if (err) notify(err, "error");
			},
			(e) => notify(String((e && e.message) || e), "error"),
		);
	} catch (e) {
		notify(String((e as Error)?.message ?? e), "error");
	}
}

/**
 * Attachment chip of a *sent* prompt. Unlike the composer's pending chips
 * (which carry a ×) these are history, so they are links: the whole chip
 * opens the file and the trailing ↗ says so. Non-image attachments carry the
 * chip; an image is its own affordance (clicking the thumbnail opens it), so
 * only an image whose bytes cannot be read falls back to this chip.
 */
function attachmentChip(path: string): HTMLElement {
	const name = path.split(/[/\\]/).pop() || path;
	const chip = el("span", "attachment-chip attachment-chip-link");
	chip.title = `Open ${path}`;
	chip.append(icon("file"), el("span", "attachment-chip-name", name), el("span", "attachment-chip-open", "↗"));
	chip.addEventListener("click", () => openAttachment(path));
	return chip;
}

/**
 * "Save as…" for a file shown in a *sent* prompt — the transcript's answer to
 * a code block's Copy button. It can only ever copy: the chip's path is the
 * transcript's single handle on the bytes, so the file is left where it is and
 * the main process writes a second copy where the user points. Feedback stays
 * on the control (the label becomes a check for a moment), so a dismissed
 * dialog is the one silent outcome.
 */
function saveAs(path: string, btn: HTMLElement): void {
	if (btn.dataset.busy === "1") return;
	btn.dataset.busy = "1";
	const settle = (): void => {
		delete btn.dataset.busy;
	};
	void window.pi.savePathAs(path).then(
		(res) => {
			settle();
			if (res?.canceled) {
				if (res.error) notify(res.error, "error");
				return;
			}
			// The confirmation lands *on the control* and comes back, so the row
			// never jogs while it is on screen: a labelled pill says "Saved" in
			// place of its label, a glyph-only pill (one of several attachments)
			// swaps the glyph for a check — a word there would defeat the reason
			// it has no label in the first place.
			const label = btn.querySelector(".save-label");
			const glyph = btn.querySelector("svg.ic");
			if (label instanceof HTMLElement) label.textContent = t("chat.saved");
			const check = !label && glyph ? icon("check") : null;
			if (glyph && check) glyph.replaceWith(check);
			setTimeout(() => {
				if (!btn.isConnected) return;
				if (label instanceof HTMLElement) label.textContent = t("chat.saveAs");
				if (check?.isConnected) check.replaceWith(icon("export"));
			}, 1200);
		},
		(e) => {
			settle();
			notify(String((e && e.message) || e), "error");
		},
	);
}

/**
 * The save control for one sent attachment. It is a *neighbour* of the chip (and
 * a caption under a picture), never an overlay: a chip is mostly filename, a
 * picture is mostly picture, and a floating pill covers the one thing each
 * exists to show. Being laid out for real also means it is not a control you
 * have to go hunting for — quiet at rest, loud on hover — and revealing it can
 * never rewrap the row.
 *
 * The *word* is what repeats once a prompt carries several files: five files
 * would stack five identical "Save as…" pills, and the pills would out-shout
 * the filenames they act on. So the label belongs to a lone attachment and gives
 * way in a group, where the pill keeps its glyph in the same column for every
 * row — one action repeated down a column reads as one control, not as N
 * buttons. The title still names the file, and the flash turns the glyph into a
 * check, so nothing is hidden behind a hover.
 */
function attachmentSave(path: string, labelled: boolean): HTMLButtonElement {
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = labelled ? "attachment-save" : "attachment-save icon-only";
	btn.title = `Save a copy of ${path}`;
	btn.setAttribute("aria-label", btn.title); // the glyph-only pill has no text
	btn.append(icon("export"));
	if (labelled) btn.append(el("span", "save-label", t("chat.saveAs")));
	btn.addEventListener("click", (e) => {
		e.stopPropagation(); // the chip's job is to open the file
		saveAs(path, btn);
	});
	return btn;
}

function renderUserItem(item: Extract<ChatItem, { kind: "user" }>): HTMLElement {
	const row = el("div", "msg msg-user");
	const bubble = el("div", "msg-user-bubble");
	bubble.textContent = item.text;
	if (item.queued && item.queued.state !== "delivered") {
		// Optimistic steer/follow-up echo: dimmed + tagged until the SDK
		// delivers it (state flips to "delivered" -> plain bubble at its
		// transcript slot) or discards it (abort/clear -> "not delivered").
		const state = item.queued.state;
		const label = t(item.queued.mode === "steer" ? "chat.steering" : "chat.followUp");
		row.classList.add(state === "dropped" ? "msg-dropped" : "msg-queued");
		const tag = el(
			"span",
			"msg-queued-tag",
			state === "pending"
				? t("chat.tagSending", { mode: label })
				: state === "queued"
					? t("chat.tagQueued", { mode: label })
					: t("chat.notDelivered"),
		);
		// Say honestly *when* each mode gets its turn: steering is injected at
		// the next turn boundary (which can be far away behind a long tool
		// loop), a follow-up only runs once the agent would otherwise stop —
		// an endless tool loop never stops, so it may wait the whole run.
		if (state === "pending") {
			// The main process still owns this send: it retries while the session is
			// busy (auto-compaction refuses prompts mid-compact), so the queue not
			// holding it yet means nothing worse than "still in flight".
			tag.title = t("chat.pendingTip", { mode: label });
		} else if (state === "queued") {
			tag.title =
				item.queued.mode === "steer" ? t("chat.steerTip") : t("chat.followUpTip");
		} else {
			tag.title = t("chat.droppedTip");
		}
		bubble.append(tag);
	}
	if (item.attachments && item.attachments.length > 0) {
		// The prototype puts the chips inside the bubble, directly under the
		// text, so a sent prompt reads as one block.
		bubble.classList.add("msg-user-bubble-with-attachments");
		const chipRow = el("div", "msg-user-attachments");
		// A lone attachment can afford the full pill; in a group the pills drop
		// their label (see attachmentSave).
		const labelled = item.attachments.length === 1;
		for (const path of item.attachments) {
			// One cell per attachment. A non-image file is its link chip; an image
			// is the thumbnail alone — the picture IS the button (clicking it opens
			// the file in the OS preview), so no open link sits under it. The chip
			// only reappears when the image cannot be read, because a sent
			// attachment must never vanish from the transcript.
			const cell = el("div", "attachment-item");
			const image = isImagePath(path);
			const settled = image ? thumbSrcSync(path) : null;
			if (!image || settled === null) {
				// A chip and its Save-as pill share one line.
				cell.classList.add("attachment-item-file");
				cell.append(attachmentChip(path), attachmentSave(path, labelled));
			} else {
				const img = document.createElement("img");
				img.className = "msg-user-image";
				img.title = `Open ${path}`;
				img.addEventListener("click", () => openAttachment(path));
				if (settled) img.src = settled; // a re-render keeps the row height: no jump, no flicker
				cell.append(img);
				// The pill belongs to the picture, so it only lands with one: a thumbnail
				// that never arrives must not leave a button under an empty cell.
				if (settled) cell.append(attachmentSave(path, labelled));
				if (!settled) {
					// First paint of this attachment: the cell is short (a src-less
					// thumbnail is display:none) until the read lands, and the `load`
					// listener follows it (see the constructor).
					void thumbSrc(path).then((src) => {
						if (src) {
							img.src = src;
							cell.append(attachmentSave(path, labelled));
						} else {
							// Unreadable -> the thumbnail is gone, so the chip takes over
							// (with its own Save-as: the pill belongs to the picture).
							img.remove();
							cell.classList.add("attachment-item-file");
							cell.append(attachmentChip(path), attachmentSave(path, labelled));
						}
					});
				}
			}
			chipRow.append(cell);
		}
		bubble.append(chipRow);
	}
	row.append(bubble);
	return row;
}

function renderNoticeItem(text: string): HTMLElement {
	const row = el("div", "msg msg-notice");
	// `code` spans (e.g. the exported file's path) render as inline snippets —
	// the shared hover copy button picks them up via the .msg-notice selector.
	for (const [i, part] of text.split(/`([^`]+)`/).entries()) {
		if (i % 2 === 1) {
			const code = document.createElement("code");
			code.textContent = part;
			row.append(code);
		} else if (part) {
			row.append(document.createTextNode(part));
		}
	}
	return row;
}

/** Stable fold-override id for a task card (survives transcript rebuilds). */
function taskFoldId(task: TaskCompletionCardDTO, ts: number): string {
	return `bg-task-${task.taskId}-${ts}`;
}

/**
 * A background-task completion (the SDK's roam.task-finished custom message
 * with tool-shaped `details`): rendered with the same card chrome as an
 * agent tool row — status icon, tool name, command, exit chip, fold chevron
 * — instead of the raw text dump. Folded by default (unlisted-tool policy);
 * the header click toggles the captured output, and the manual choice
 * persists via the shared fold overrides.
 */
function renderTaskCard(task: TaskCompletionCardDTO, ts: number, toolFold?: ToolFold): HTMLElement {
	const foldId = taskFoldId(task, ts);
	const failed = task.status === "failed";
	const row = el("div", `tool-row tool-task ${failed ? "tool-error" : "tool-done"}`);
	row.dataset.tool = "bash";
	const header = el("div", "tool-header");
	header.append(toolNode("background_task"));
	header.append(toolChip(task.toolName));
	const cmd = el("span", "tool-sum", task.command);
	cmd.title = task.command;
	header.append(cmd);
	const meta = el("span", "tool-meta");
	meta.append(
		el("span", "tool-status", failed ? t("chat.failed") : t("chat.exitCode", { code: task.exitCode ?? "?" })),
	);
	meta.append(el("span", "tool-icon", failed ? "✗" : "✓"));
	header.append(meta);
	row.append(header);

	header.classList.add("tool-toggle");
	const hint = el("span", "tool-fold-hint", "▸");
	meta.append(hint);
	header.addEventListener("click", () => {
		const open = row.classList.toggle("tool-open");
		hint.textContent = open ? "▾" : "▸";
		toolFold?.onToggle(foldId, open);
	});

	if (toolFold?.isOpen(foldId, task.toolName)) {
		row.classList.add("tool-open");
		hint.textContent = "▾";
	}

	const body = el("div", "tool-body");
	body.append(el("pre", "tool-pre tool-result", task.output || t("chat.noOutput")));
	row.append(body);
	return row;
}

function renderCompactionItem(text: string): HTMLElement {
	return el("div", "msg msg-compaction", text);
}

/**
 * Composer "!" bash block: a terminal-style card — command header, streamed
 * output body, status footer. macOS/Linux run through the SDK's shell
 * (bash/zsh); Windows through cmd.exe — the executor owns that choice.
 */
function renderBashItem(
	tab: TabState,
	item: Extract<ChatItem, { kind: "bash" }>
): HTMLElement {
	const block = el("div", `bash-block${item.running ? " bash-running" : ""}`);

	const header = el("div", "bash-header");
	header.append(el("span", "bash-prompt", item.excludeFromContext ? "!!" : "!"));
	header.append(el("span", "bash-command", item.command));
	if (item.excludeFromContext) {
		header.append(el("span", "bash-flag", t("chat.notInContext")));
	}
	if (item.running) {
		header.append(el("span", "bash-hint", t("chat.bashRunning")));
		const stop = el("button", "bash-stop", "✕") as HTMLButtonElement;
		stop.title = t("chat.bashCancel");
		stop.addEventListener("click", () => {
			stop.disabled = true;
			// Unreachable for a remote tab (its runs happen elsewhere), but a guard
			// costs nothing and keeps every tab-id call honest.
			if (isRemoteTab(tab)) return;
			void window.pi.abortBash(tab.tabId).catch(() => {
				/* abort of a finished command is a no-op */
			});
		});
		header.append(stop);
	}
	block.append(header);

	if (item.output) {
		const pre = el("pre", "bash-output");
		pre.textContent = item.output;
		// No tail-pinning: the pane's only scroll mover is scrollToEnd (from
		// renders), and this inner <pre> scroller is the reader's own — while
		// the command streams, its box simply grows under them.
		block.append(pre);
	}

	if (item.running) {
		block.append(el("div", "bash-footer", t("chat.bashFooter")));
	} else if (item.error) {
		block.append(el("div", "bash-footer bash-error", item.error));
	} else {
		const parts: string[] = [];
		if (item.cancelled) parts.push(t("chat.cancelled"));
		else
			parts.push(
				item.exitCode === 0 ? t("chat.exitOk") : t("chat.exitCode", { code: item.exitCode ?? "?" }),
			);
		if (item.truncated)
			parts.push(
				item.fullOutputPath
					? t("chat.truncatedFull", { path: item.fullOutputPath })
					: t("chat.truncated"),
			);
		const footer = el("div", `bash-footer${item.exitCode === 0 && !item.cancelled ? "" : " bash-error"}`);
		footer.textContent = parts.join(" · ");
		block.append(footer);
	}
	return block;
}

// Per-message token/cost display lives in the composer status strip (see
// Composer.renderUsage) — the chat stays clean of usage noise.

function assistantContent(message: ChatMessageDTO): ContentBlockDTO[] {
	return typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
}

/** Index of the last thinking block in a content array, or -1. */
function lastThinkingIndex(blocks: ContentBlockDTO[]): number {
	for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i]?.type === "thinking") return i;
	return -1;
}

/**
 * The "Blocks" toggle hides the agent's work — thinking blocks and tool
 * cards / tool results (bash, read, task, memory, MCP…). Text, user-visible
 * rows (user messages, notices, composer-run bash) stay on screen so the
 * transcript still reads as a conversation — and edit/write calls stay too:
 * the file changes are the most valuable signal in a folded transcript, so
 * their diff cards never hide.
 */

/** How close to the pane bottom counts as "at the end" (bubble + late boxes). */
const JUMP_END_PX = 120;

/**
 * Blocks-toggle fold policy: every kind stripped from the transcript when
 * `tab.showBlocks` is false, in ONE enumerated table for both render paths —
 *  - `stream` rules match a live ContentBlockDTO's `type`;
 *  - `row` rules match a transcript row's fold type (`itemFoldType`).
 * Anything not listed always renders (text, user-attached images, composer
 * `bash` rows, plain notices, inline panels…). Tool rows and tool results
 * whose tool is in FOLD_EXEMPT are the single exemption, on both paths.
 */
type FoldRule = { path: "stream" | "row"; type: string };

const HIDDEN_BLOCKS: ReadonlyArray<FoldRule> = [
	{ path: "stream", type: "thinking" },
	{ path: "stream", type: "toolCall" },
	{ path: "row", type: "toolResult" },
	// A background-task completion card (a `notice` row carrying `task`) is the
	// `background_task` tool row in card form, so it is agent work like the rest.
	{ path: "row", type: "taskCard" },
];

/**
 * Tool names whose rows and results survive the Blocks toggle: edit/write diff
 * cards are the most valuable signal in a folded transcript, and
 * preview_image / draw_diagram / text_comment produce the inline figures — the
 * embed IS the answer, not work noise. While such a call runs (or if it
 * errors) its plain tool row shows instead.
 */
const FOLD_EXEMPT_TOOLS: readonly string[] = ["edit", "write", "preview_image", "draw_diagram", "text_comment"];

/** A transcript row's fold type: a task card is named for what it renders. */
function itemFoldType(item: TabState["items"][number]): string {
	return item.kind === "notice" && item.task ? "taskCard" : item.kind;
}

/**
 * One predicate for the table: is (path, type) listed in HIDDEN_BLOCKS? A tool
 * row/result whose tool is FOLD_EXEMPT is the one thing that survives.
 */
function foldHidden(path: FoldRule["path"], type: string, toolName?: string): boolean {
	if (!HIDDEN_BLOCKS.some((r) => r.path === path && r.type === type)) return false;
	return !(toolName !== undefined && FOLD_EXEMPT_TOOLS.includes(toolName));
}

/** Whether the Blocks toggle folds this transcript row away. */
function itemHiddenWhenFolded(item: TabState["items"][number]): boolean {
	return foldHidden("row", itemFoldType(item), item.kind === "toolResult" ? item.message.toolName : undefined);
}

/**
 * Tool-row auto-fold policy: every agent tool row renders folded unless its
 * tool is listed here — listed tools follow the thinking-block rule instead:
 * the newest call of the current turn (the live stream tail counts) opens
 * while the turn streams and folds when it settles, so bash/read/MCP rows
 * never pop open on their own. Manual toggles always win
 * (`toolFoldOverrides`), and a settled turn's rows never reopen.
 */
const AUTO_OPEN_TOOLS: readonly string[] = ["edit", "write"];

/** Whether the Blocks toggle folds this block away (HIDDEN_BLOCKS + exemptions). */
function blockHiddenWhenFolded(block: ContentBlockDTO): boolean {
	return foldHidden("stream", block.type, block.type === "toolCall" ? block.name : undefined);
}

/** Row shown in place of hidden work blocks while a turn is streaming. */
function renderRunningIndicator(): HTMLElement {
	const row = el("div", "chat-running");
	// Same mark as a tool row in flight (the prototype's spinning refresh glyph),
	// so the tail line and the rows above it read as one running turn.
	const spinner = icon("refresh", "sm", "spin");
	spinner.classList.add("chat-running-spinner");
	row.append(spinner, el("span", "chat-running-label", t("chat.running")));
	return row;
}

/** Last open state each thinking <details> was rendered with. The `toggle`
 * event fires for programmatic `details.open = …` assignments too, so the
 * listener compares against this to tell a real user gesture apart. */
const thinkingRenderedOpen = new WeakMap<HTMLDetailsElement, boolean>();

/** The tab's single expandable thinking block: its text, the open flag the
 * user last set on it (with `touched` marking that a human, not the default,
 * set it), whether a settled turn already folded it, and the DOM node
 * currently rendering it. */
interface ThinkingSlot {
	text: string;
	open: boolean;
	touched: boolean;
	settled: boolean;
	node: HTMLDetailsElement | null;
}

/** A run of exactly one element (the common case: one row per item). */
function runOfOne(node: Element, commit?: () => void): Run {
	return { sig: node.outerHTML, nodes: [node], commit };
}

/** Render a node list into a throwaway parent, for measuring a run. */
function scratch(...nodes: Node[]): HTMLElement {
	const box = el("div");
	for (const n of nodes) box.append(n);
	return box;
}

/** How the tab's single expandable thinking block paints: the open flag plus
 *  the handoff hooks the rendered <details> uses to take (or keep) the slot.
 *  Passed to a block render, never to more than one block at a time. */
interface ThinkingView {
	open: boolean;
	/** Claim the slot for this node, folding whatever node held it before. */
	claim: (node: HTMLDetailsElement) => void;
	/** Record a user toggle — ignored unless `node` still owns the slot. */
	toggle: (node: HTMLDetailsElement, open: boolean) => void;
}

/** A slot view plus which block of the rendered list owns it. */
interface LatestThinking extends ThinkingView {
	index: number;
}

/**
 * One rendered run of siblings — the nodes a render produced (detached until
 * ChatView.patchRuns hands them over), the markup signature captured at that
 * moment, and an optional `commit` for a render carrying a side effect on the
 * view model (the thinking-slot claim) that may only happen once the run is
 * known to be the one landing in the DOM.
 */
interface Run {
	sig: string;
	nodes: ChildNode[];
	commit?: () => void;
}

/** Collect a scratch container's freshly rendered children into a run. */
function runOf(scratch: HTMLElement): Run {
	const nodes = [...scratch.childNodes];
	return { sig: nodes.map(nodeHtml).join(""), nodes };
}

/** outerHTML for elements; text/comment nodes have none. */
function nodeHtml(node: ChildNode): string {
	return node.nodeType === 1 ? (node as Element).outerHTML : (node.textContent ?? "");
}

function renderAssistantBlocks(
	tab: TabState,
	content: ContentBlockDTO[],
	container: HTMLElement,
	thinking?: LatestThinking,
	toolFold?: ToolFold,
	/** True for the tail block of the live turn — the one still being written. */
	live?: boolean
): void {
	for (const [i, block] of content.entries()) {
		// The Blocks toggle strips the agent's work blocks (HIDDEN_BLOCKS) from
		// the transcript — except the FOLD_EXEMPT_TOOLS calls (edit/write diff
		// cards, preview_image/draw_diagram figures).
		if (!tab.showBlocks && blockHiddenWhenFolded(block)) continue;
		switch (block.type) {
			case "text": {
				const node = el("div", "md");
				node.innerHTML = renderMarkdownToHtml(block.text);
				enhanceCodeBlocks(node);
				container.append(node);
				break;
			}
			case "thinking": {
				const details = el("details", "thinking") as HTMLDetailsElement;
				// The turn's newest block is the one still streaming: accent border
				// plus a shimmer on the summary line (the prototype's live pill).
				if (live && i === content.length - 1) details.classList.add("thinking-live");
				// Folded, the pill shows what is being thought: the label, then the
				// reasoning as one line cut by an ellipsis at the pill's edge. The
				// preview collapses every newline, so a long block cannot turn the
				// summary row into a paragraph — the open block keeps the full text.
				const summary = el("summary", "thinking-summary");
				summary.append(el("span", "thinking-label", t("chat.thinking")));
				const preview = block.thinking.replace(/\s+/g, " ").trim();
				if (preview) summary.append(el("span", "thinking-preview", preview));
				details.append(summary);
				details.append(el("div", "thinking-body", block.thinking));
				if (thinking && i === thinking.index) {
					details.open = thinking.open;
					thinkingRenderedOpen.set(details, thinking.open);
					thinking.claim(details);
					details.addEventListener("toggle", () => {
						// Programmatic `details.open = …` also fires `toggle`; only a
						// state that differs from the last render is a user gesture.
						if (thinkingRenderedOpen.get(details) === details.open) return;
						thinkingRenderedOpen.set(details, details.open);
						thinking.toggle(details, details.open);
					});
				}
				container.append(details);
				break;
			}
			case "toolCall": {
				const status = toolCallStatus(tab, block.id);
				// A finished draw_diagram renders as a figure inline in the response,
				// not as a tool card; while it runs the plain tool row shows instead.
				const tool = toolBlockFor(tab, block.id);
				if (tool?.diagram && status !== "error") {
					container.append(renderDiagramEmbed(tool.diagram));
					break;
				}
				// Same inline treatment for a finished preview_image: the figure
				// replaces the tool row once the result carries the image payload.
				if (tool?.image && status !== "error") {
					container.append(renderImageEmbed(tool.image));
					break;
				}
				// And for text_comment: the passage with its comments beside it is the
				// answer, so it renders in place of the tool row too.
				if (tool?.textComment && status !== "error") {
					container.append(renderTextCommentBlock(tool.textComment));
					break;
				}
				container.append(
					renderToolRow(tab, block.id, block.name, toolFold ? toolFold.isOpen(block.id, block.name) : false, toolFold?.onToggle)
				);
				break;
			}
			case "image":
				container.append(el("div", "msg-image-placeholder", t("chat.imagePlaceholder")));
				break;
		}
	}
}

/**
 * The prototype's assistant chrome: a gradient orb, then a column whose first
 * line names the speaker and the run ("Roam · work · claude-sonnet-4.5 · 14:32").
 */
function assistantScaffold(row: HTMLElement, head: HTMLElement): HTMLElement {
	row.append(el("div", "orb", "R"));
	const col = el("div", "msg-assistant-col");
	col.append(head);
	row.append(col);
	return col;
}

/** The live-tail body sits inside the scaffold's column, not directly on the row. */
function streamBody(row: HTMLElement): HTMLElement | null {
	return row.querySelector<HTMLElement>(".msg-assistant-col > .msg-assistant-body");
}

/** `14:32` from an ISO stamp; anything unparsable drops the segment. */
function clockOf(stamp: number | null | undefined): string {
	if (!stamp) return "";
	const at = new Date(stamp);
	if (Number.isNaN(at.getTime())) return "";
	return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function assistantHead(profile: string | null, model: string | null, stamp?: number | null): HTMLElement {
	const head = el("div", "ai-head");
	head.append(el("span", "ai-name", "Roam"));
	const parts = [profile, model, clockOf(stamp)].filter((part): part is string => Boolean(part));
	for (const part of parts) {
		head.append(el("span", "ai-dot", "·"));
		head.append(el("span", "ai-meta", part));
	}
	return head;
}

function renderAssistantItem(
	tab: TabState,
	message: ChatMessageDTO,
	thinking?: LatestThinking,
	toolFold?: ToolFold
): HTMLElement {
	const row = el("div", "msg msg-assistant");
	const body = el("div", "msg-assistant-body");
	renderAssistantBlocks(tab, assistantContent(message), body, thinking, toolFold);
	const col = assistantScaffold(row, assistantHead(tab.profileName, message.model ?? tab.model, message.timestamp));
	// The error belongs to the turn's *column*, not the row: rows after the
	// first hang off a block-laid-out `.msg-assistant + .msg-assistant` whose
	// indentation is the col's 38px padding, so a row-level child would sit at
	// the row's left edge there and under the orb in a grid row.
	col.append(body);
	if (message.errorMessage) col.append(el("div", "msg-error", message.errorMessage));
	// Every block folded away: the row must be a no-op in the layout, not a
	// 0px div that still carries `.msg`'s bottom margin. Margins of adjacent
	// siblings collapse, so an empty row after another `.msg` adds nothing —
	// but after a card with a tighter bottom margin (`.msg-panel`: 12px vs
	// 14px) the collapsed margin grows by 2px, and that phantom growth is
	// what made a fold-hidden creation in a plan-review transcript trip the
	// scroll gate below (a height change on an appended run jumps the pane).
	if (body.childElementCount === 0 && !message.errorMessage) row.classList.add("msg-empty");
	return row;
}

/**
 * Build a display diff (the renderDiffView grammar: `- `/`+ ` prefixed lines)
 * from an edit call's args (`edits: [{oldText, newText}]`). Used when the
 * result carries no diff of its own — the call is still running, or it failed
 * to match — so the card shows the intended change git-diff style instead of
 * the raw JSON args. Multiple edits are separated by a ` ...` hunk row; the
 * whole thing is line-capped so a giant edit can't bloat the DOM.
 */
function editArgsDiff(args: Record<string, unknown>): string | undefined {
	const edits = args.edits;
	if (!Array.isArray(edits) || edits.length === 0) return undefined;
	const out: string[] = [];
	for (let n = 0; n < edits.length; n++) {
		const e = edits[n];
		if (!e || typeof e !== "object") return undefined;
		const { oldText, newText } = e as { oldText?: unknown; newText?: unknown };
		if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
		if (n > 0) out.push(" ...");
		for (const line of oldText.split("\n")) out.push(`- ${line}`);
		for (const line of newText.split("\n")) out.push(`+ ${line}`);
	}
	const CAP = 400;
	if (out.length > CAP) return [...out.slice(0, CAP), t("chat.diffTruncated")].join("\n");
	return out.join("\n");
}

/**
 * Recover the full arguments of a tool call by id: assistant items carry the
 * complete (untruncated) toolCall argument objects across IPC, and the live
 * stream tail may still hold the block. Used for diff headers/write content.
 */
function findToolCallArgs(tab: TabState, toolCallId: string): Record<string, unknown> | undefined {
	if (!toolCallId) return undefined;
	const scan = (blocks: ContentBlockDTO[]): Record<string, unknown> | undefined => {
		for (const block of blocks) {
			if (block.type === "toolCall" && block.id === toolCallId) {
				return typeof block.arguments === "object" && block.arguments !== null ? (block.arguments as Record<string, unknown>) : undefined;
			}
		}
		return undefined;
	};
	for (let i = tab.items.length - 1; i >= 0; i--) {
		const item = tab.items[i];
		if (item?.kind !== "assistant") continue;
		const found = scan(assistantContent(item.message));
		if (found) return found;
	}
	return scan([...tab.streamBlocks.values()]);
}

function renderToolResultItem(tab: TabState, message: ChatMessageDTO): HTMLElement {
	const row = el("div", "msg msg-toolresult");
	const name = message.toolName ?? t("chat.toolResult");
	const args = findToolCallArgs(tab, message.toolCallId ?? "");
	const path = typeof args?.file_path === "string" ? args.file_path : typeof args?.path === "string" ? args.path : "";
	// Colorful diff instead of the raw JSON/text preview for edit/write.
	if (!message.isError && name === "edit" && message.diff) {
		row.append(el("div", "toolresult-label", `✎ ${t("chat.edit")}${path ? ` ${path}` : ""}`));
		row.append(renderDiffView(message.diff));
		return row;
	}
	if (!message.isError && name === "write" && typeof args?.content === "string" && args.content.trim() !== "") {
		row.append(el("div", "toolresult-label", `✚ ${t("chat.write")}${path ? ` ${path}` : ""}`));
		row.append(renderAddedFile(args.content));
		return row;
	}
	// Resumed draw_diagram transcript without the assistant toolCall alongside:
	// same inline figure as the live path.
	if (!message.isError && message.diagram) {
		row.append(renderDiagramEmbed(message.diagram));
		return row;
	}
	// Resumed preview_image transcript without the assistant toolCall alongside:
	// same inline figure as the live path.
	if (!message.isError && message.image) {
		row.append(renderImageEmbed(message.image));
		return row;
	}
	// Resumed text_comment transcript without the assistant toolCall alongside:
	// same passage-with-comments figure as the live path.
	if (!message.isError && message.textComment) {
		row.append(renderTextCommentBlock(message.textComment));
		return row;
	}
	const label = el("div", "toolresult-label", `${message.isError ? "✗" : "✓"} ${name}`);
	row.append(label);
	const text = typeof message.content === "string" ? message.content : message.content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? t("chat.imagePlaceholder") : "")).join("\n");
	if (text.trim()) row.append(el("pre", `tool-pre${message.isError ? " tool-error-text" : ""}`, text));
	return row;
}

export class ChatView {
	private containers = new Map<string, HTMLElement>();
	private root: HTMLElement;
	/**
	 * Node holding each tab's live streaming content for fast delta updates.
	 * One entry per tab, keyed by tab id on purpose: tabs stream concurrently,
	 * so a single shared reference was nulled by whatever tab last re-rendered
	 * its list (renderTab) and the tab it pointed at kept an orphaned tail —
	 * with work blocks hidden that was a frozen "Running…" row per cycle.
	 */
	private streamNodes = new Map<string, HTMLElement>();
	/**
	 * Per-tab state of the one expandable thinking block. The stream re-renders on
	 * every delta and refreshTools re-renders the whole list, so the block is
	 * identified by its text: deltas grow the same string (prefix match) and
	 * finalization hands it over to the items pass unchanged, while a new
	 * thinking block never prefix-matches and so takes the slot over. The default
	 * open state follows the turn: unfolded while streaming (live reasoning),
	 * folded once the response settles — and kept folded when the next turn
	 * starts streaming (`settled`), so only a new thinking block reopens the
	 * default. A manual toggle (`touched`) pins the block to the user's choice
	 * instead. The node reference is what makes
	 * folding reliable: a block keeps its <details> node across renders (the list
	 * is patched, not rebuilt), so when a new block takes the slot from one that is
	 * still on screen (the previous turn's thinking sitting in a finalized item),
	 * the loser is folded explicitly instead of waiting for a render that only
	 * comes when the incoming message finalizes.
	 */
	private thinkingSlots = new Map<string, ThinkingSlot>();
	/** Per-tab manual open/close overrides for agent bash tool rows, keyed by
	 *  toolCallId — survives the row patches that chat events trigger. */
	private toolFoldOverrides = new Map<string, Map<string, boolean>>();
	/**
	 * Per-tab rendered row runs, index-aligned with the rows `renderTab` paints
	 * for `tab.items`. Patching against this instead of rebuilding the whole
	 * transcript is what keeps a block creation from resetting the rows already
	 * on screen: an unchanged run keeps its nodes (and with them the fitted
	 * height of a diagram figure, the inner scroll offset of a diff card, the
	 * spin phase of the running indicator and the reader's text selection).
	 */
	private rowCache = new Map<string, Run[]>();
	/** Same, for the live stream tail's blocks (children of its body), so a
	 *  delta rebuilds only the block that actually grew. */
	private tailCache = new Map<string, Run[]>();
	/** The fold state the tab was last rendered with, so a blocks toggle reads
	 *  as a view change even when nothing in view is folded (the flip is a user
	 *  gesture on the whole transcript, but with no hidden block its rebuild
	 *  produces byte-identical rows and the height gate alone would miss it). */
	private blocksShown = new Map<string, boolean>();
	/** Was the tab's newest block in flight at its last render? A running tool
	 *  call must NOT keep the pane pinned to the bottom: its card grows while the
	 *  arguments stream and the executor works, and following every step of that
	 *  made the view jitter for the whole run. The pane holds still while a block
	 *  runs and lands at the bottom once, on the transition that matters — the
	 *  block's status becoming done/error. */
	private inFlight = new Map<string, boolean>();

	/** Fold policy handed to assistant renders. Only AUTO_OPEN_TOOLS rows
	 *  auto-open: the newest of the current turn unfolds while it streams
	 *  (including while the call runs) and folds when the turn settles.
	 *  Every other tool row stays folded always (running or not, streaming
	 *  or settled) — only a manual toggle opens it. */
	private toolFoldFor(tab: TabState, lastAutoOpenToolCallId: string | null): ToolFold {
		return {
			isOpen: (toolCallId, name) => {
				const override = this.toolFoldOverrides.get(tab.tabId)?.get(toolCallId);
				if (override !== undefined) return override;
				if (!tab.streaming) return false;
				if (!AUTO_OPEN_TOOLS.includes(name)) return false;
				return toolCallId === lastAutoOpenToolCallId;
			},
			onToggle: (toolCallId, open) => {
				let overrides = this.toolFoldOverrides.get(tab.tabId);
				if (!overrides) this.toolFoldOverrides.set(tab.tabId, (overrides = new Map()));
				overrides.set(toolCallId, open);
			}
		};
	}
	/** The tab whose container currently owns the shared #chat scroll offset. */
	private shownTabId?: string;
	/** Pane scrollHeight as of the last observation, so a `load` event can tell
	 *  whether the reader sat at the end before the box grew. */
	private paneHeight = 0;
	/**
	 * Pinned "jump to end" bubble, floated over the bottom-right corner of the
	 * scroll pane (first child of #chat, sticky-bottom) while the active tab is
	 * scrolled up. Clicking it parks the tab at its transcript end.
	 */
	private jumpEndBtn: HTMLButtonElement;

	constructor(root: HTMLElement) {
		this.root = root;
		// Markdown links in chat messages open in a NEW tab of the OS default
		// browser: the window itself must never navigate away (sandbox + CSP
		// 'self' would silently swallow the click anyway), so intercept the
		// click on the delegated root and hand the href to the main process.
		root.addEventListener("click", (e) => {
			const mouse = e as MouseEvent;
			if (mouse.defaultPrevented || mouse.button !== 0 || mouse.metaKey || mouse.ctrlKey || mouse.shiftKey || mouse.altKey) return;
			const anchor = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
			if (!anchor || !this.root.contains(anchor)) return;
			const url = anchor.href;
			if (!/^https?:/i.test(url)) return;
			e.preventDefault();
			void window.pi.openExternal(url).then((error) => {
				if (error) notify(`Could not open '${url}': ${error}`, "error");
			});
		});
		// The jump-to-end bubble must ride above the scrolling content. It is a
		// sticky-bottom element, and that pattern only pins while the element's
		// natural flow slot sits below the viewport — so it must stay the LAST
		// child of #chat (containerFor re-appends it after each new container).
		this.jumpEndBtn = el("button", "chat-jump-end") as HTMLButtonElement;
		this.jumpEndBtn.type = "button";
		this.jumpEndBtn.title = t("chat.jumpEnd");
		// Inline chevron beats the "↓" glyph: fixed stroke weight, crisp at
		// small sizes, and it inherits the button's text color.
		this.jumpEndBtn.innerHTML =
			'<svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5v8.2M4 7.5 8 11.5l4-4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
		this.jumpEndBtn.addEventListener("click", () => this.jumpToEnd());
		root.append(this.jumpEndBtn);
		// Built once, so a language switch re-labels it in place; a switch also
		// re-says the transcript's own notices (see relocalize).
		onLocaleChange(() => {
			this.jumpEndBtn.title = t("chat.jumpEnd");
			this.relocalize();
		});
		// Scrolling never moves the pane anywhere — it only refreshes the jump
		// bubble. jumpToEnd is the only scroll mover; this listener reads
		// geometry, it never writes scrollTop.
		root.addEventListener("scroll", () => this.updateJumpEnd(), { passive: true });
		// A late box is a view change of its own. An attachment thumbnail gets its
		// src from an async image read, an image needs a decode pass, and a diagram
		// iframe is fitted to its content on load — so their height lands AFTER the
		// row was painted. Resuming a session straight after a restart hits this
		// hardest (cold image cache, every file read fresh), which is why a legacy
		// session used to rest above its own transcript end. `load` does not
		// bubble, but a capture listener on the pane sees every box inside it, and
		// a reader who scrolled up during the load stays exactly where they are.
		root.addEventListener(
			"load",
			(e) => {
				const box = e.target as Element | null;
				if (!box || !this.root.contains(box)) return;
				// Only the container that owns the shared scroll offset counts, and
				// only a box the reader can see: a folded card's body is display:
				// none, so an image growing inside it moves nothing.
				if (box.closest(".chat-hidden") || box.closest("details:not([open])")) return;
				const pane = this.root;
				// Follow only a reader who already sat at the end — measured against
				// the last observed height, so the growth itself cannot push them
				// "away" and cancel the follow. Live geometry rather than the bubble's
				// flag: scroll events land a frame late, and a reader who moved since
				// the last one must never be yanked down. The jump still waits a
				// microtask so the embed's own load handler (the diagram fit) applies
				// its height first.
				const wasGap = this.paneHeight - pane.scrollTop - pane.clientHeight;
				this.paneHeight = pane.scrollHeight;
				if (wasGap < JUMP_END_PX) queueMicrotask(() => this.jumpToEnd());
			},
			true
		);
		this.jumpToEnd();
	}

	/** Show the jump-to-end bubble only while the active tab is scrolled up.
	 *  The pane's scroll listener serves only this — it never moves the pane:
	 *  jumpToEnd is the only scroll mover, called by the renders, the bubble and
	 *  the late boxes. The same "sitting at the end" answer the late boxes ask
	 *  for is geometry (paneHeight + live offsets), not a pin flag. */
	private updateJumpEnd(): void {
		const pane = this.root;
		const dist = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
		this.paneHeight = pane.scrollHeight;
		this.jumpEndBtn.hidden = !store.active || dist < JUMP_END_PX;
	}

	containerFor(tab: TabState): HTMLElement {
		let node = this.containers.get(tab.tabId);
		if (!node) {
			node = el("div", "chat-container");
			node.dataset.tabId = tab.tabId;
			this.containers.set(tab.tabId, node);
			this.root.append(node);
			// Keep the sticky jump-to-end bubble the last child of the pane.
			this.root.append(this.jumpEndBtn);
		}
		return node;
	}

	/**
	 * Reconcile a parent's rendered children with `descs`, reusing the runs whose
	 * markup did not change.
	 *
	 * Every descriptor renders to a DETACHED node first, so its markup can be
	 * compared before anything touches the live tree: an unchanged run keeps its
	 * nodes, a changed one is swapped in at the position it held. The signature
	 * is the markup captured at render time and never re-read from the DOM, so a
	 * manual fold — a class/attribute write on a kept node — reads as unchanged
	 * instead of being rebuilt (and re-folded) out from under the user.
	 *
	 * Runs are index-aligned with `cache` (the previous render of this same
	 * region). The transcript is append-mostly, so a run that moved — a delivered
	 * echo taking its true transcript slot — is not relocated but rebuilt at the
	 * indexes it touched: re-parenting a kept node would reload its iframe and
	 * drop its text selection, which is the very thing this avoids.
	 */
	private patchRuns(parent: HTMLElement, descs: Array<() => Run>, cache: Run[]): Run[] {
		const runs: Run[] = [];
		// The child the next run has to start at. Walking it forward keeps the DOM
		// order equal to the item order, and makes an appended row land before the
		// live stream tail whenever one is on screen.
		let pointer: ChildNode | null = parent.firstChild;
		for (const [i, make] of descs.entries()) {
			const fresh = make();
			const old = cache[i];
			const lastOld = old ? old.nodes[old.nodes.length - 1] ?? null : null;
			const head = old?.nodes[0];
			const inPlace = !!head && head.parentNode === parent && pointer === head;
			if (inPlace && old!.sig === fresh.sig) {
				pointer = lastOld ? lastOld.nextSibling : pointer;
				runs.push(old!);
				continue;
			}
			// The render disagrees with the cached signature, but the row on screen may
			// already say what this render wants: a manual fold writes to the live node
			// (open/class), so the markup the user produced equals the fresh one and the
			// only difference is the stale signature. Adopt it and keep the node —
			// rebuilding here would throw away the fold the user just made, along with
			// the row's inner scroll offset. Only a genuine policy change (the slot
			// settling, a status flip) falls through to the rebuild below.
			if (inPlace && old!.nodes.map(nodeHtml).join("") === fresh.sig) {
				old!.sig = fresh.sig;
				pointer = lastOld ? lastOld.nextSibling : pointer;
				runs.push(old!);
				continue;
			}
			// Fresh nodes go in ahead of the pointer, the run they displace comes
			// out, and the pointer picks up after the last node that landed. A run
			// that lands nothing (a suppressed row) has to step past the nodes it
			// just removed: keeping the pointer would name a detached node and the
			// next insert would throw.
			const displaced = old && head?.parentNode === parent ? old.nodes : [];
			const resume = lastOld && displaced.includes(lastOld) ? lastOld.nextSibling : pointer;
			for (const n of fresh.nodes) parent.insertBefore(n, pointer);
			for (const n of displaced) n.remove();
			const last = fresh.nodes[fresh.nodes.length - 1] ?? null;
			pointer = last ? last.nextSibling : resume;
			// Only a run that actually landed may run its side effect: claiming the
			// thinking slot folds the node it displaces, so a run built only to be
			// compared must not take it.
			fresh.commit?.();
			runs.push(fresh);
		}
		// Rows the list no longer has.
		for (let i = descs.length; i < cache.length; i++) for (const n of cache[i]!.nodes) n.remove();
		return runs;
	}

	/**
	 * Wrap the slot view so a trial render cannot steal it: `claim` (which folds
	 * the node it displaces) is deferred to `commit`, and patchRuns only calls
	 * commit for the run that lands. Without this, rendering an unchanged row
	 * just to compare it would fold the thinking block the user opened.
	 */
	private trialThinking(thinking: LatestThinking): { view: LatestThinking; commit: () => void } {
		let held: HTMLDetailsElement | null = null;
		return {
			view: {
				index: thinking.index,
				open: thinking.open,
				toggle: thinking.toggle,
				claim: (node) => {
					held = node;
				}
			},
			commit: () => {
				if (held) thinking.claim(held);
			}
		};
	}

	/** The tab's newest tail block is a tool call that has not returned yet. */
	private tailInFlight(tab: TabState): boolean {
		// The live tail is ahead of the transcript, and its highest content index
		// is what sits under the reader's eyes: a toolCall there is mid-flight
		// until its execution ends.
		let newest = -1;
		let newestTool: string | null = null;
		for (const [index, block] of tab.streamBlocks) {
			if (index > newest) {
				newest = index;
				newestTool = block.type === "toolCall" ? block.id : null;
			}
		}
		if (newestTool !== null) return toolCallStatus(tab, newestTool) === "running";
		if (newest >= 0) return false; // a live text/thinking block: keep following
		// Nothing streams (the message finalized, or the run sits between
		// messages): the transcript's newest tool-call block decides — a call the
		// model emitted but that has not returned is just as busy. Once the turn
		// itself is over, nothing is in flight.
		if (!tab.streaming) return false;
		for (let i = tab.items.length - 1; i >= 0; i--) {
			const item = tab.items[i]!;
			// The trailing assistant message holds the tail; anything else — a user
			// echo, a tool result, a notice — means nothing is waiting any more.
			if (item.kind !== "assistant") return false;
			const blocks = assistantContent(item.message);
			for (let j = blocks.length - 1; j >= 0; j--) {
				const block = blocks[j]!;
				if (block.type !== "toolCall") continue;
				return toolCallStatus(tab, block.id) === "running";
			}
			return false;
		}
		return false;
	}

	/**
	 * Scroll policy for one render: `running` suppresses every follow (a block is
	 *  working, its growth is not something to chase), `settled` marks the render
	 *  where a working block stopped — the one moment the pane finally lands at
	 *  its bottom. The transition is consumed, so exactly one jump follows it.
	 */
	private tailFollow(tab: TabState): { running: boolean; settled: boolean } {
		const running = this.tailInFlight(tab);
		const settled = this.inFlight.get(tab.tabId) === true && !running;
		this.inFlight.set(tab.tabId, running);
		return { running, settled };
	}

	/**
	 * Re-render one tab's message list. Rows whose markup did not change keep
	 * their nodes (patchRuns), so creating a block — a tool call, a thinking
	 * card, a notice — no longer resets the blocks already on screen: a diagram
	 * figure does not reload, an expanded card keeps its inner scroll offset and
	 * spin phase, and the reader's text selection survives.
	 *
	 * A render still moves the pane only when its output changed size AND the
	 * change concerns the reader — pinned at the end, or landing at the tail
	 * where the next line is (the whole policy: when the chat view changes the
	 * pane sits at its bottom; between changes the user scrolls freely and the
	 * jump bubble brings them back). Node
	 * reuse is what makes that gate honest: a full rebuild handed back a figure
	 * iframe at its compact default height where the live one had fitted to its
	 * content, and that fake size change is what yanked the reader to the bottom
	 * on events that moved nothing they were looking at. With the Blocks fold on,
	 * a hidden tool call or tool result still lands as a zero-height placeholder,
	 * so it changes neither the rows nor the height and leaves the reader alone —
	 * the same rule the stream tail enforces with its `tailMode` guard.
	 */
	renderTab(tab: TabState): void {
		const node = this.containerFor(tab);
		// Measured before the patch. A container that is not the shown one is
		// display:none and reads 0 both ways, so another tab's render can never
		// move the shared pane either.
		const height = node.offsetHeight;
		// Scroll rule: the pane only lands at its end because the END of the view
		// genuinely moved. A row that merely got patched is not such a move, and
		// neither is one that grew upstream while the reader is parked upstream —
		// so the height branch needs `atEnd` (already glued) or `tailChanged`
		// (the arrival IS the end of the view).
		const atEnd = this.root.scrollHeight - this.root.scrollTop - this.root.clientHeight < JUMP_END_PX;
		const cache = this.rowCache.get(tab.tabId) ?? [];
		// The stream tail lives in this container too. Its node stays (renderStream
		// patches its blocks in place) — an in-flight turn's blocks are legacy rows
		// as much as the finalized ones, and the tail owns the row region's end.
		// The stream tail owns the latest-thinking slot when it is thinking;
		// otherwise it belongs to the last finalized thinking block — but only
		// while that block is still the newest exchange: once the next user message
		// is on screen the previous block is history, so the slot goes empty (and
		// folds) instead of reopening it for the whole incoming turn.
		let openOn: { item: number; thinking: LatestThinking } | undefined;
		if (![...tab.streamBlocks.values()].some((b) => b.type === "thinking")) {
			for (let i = tab.items.length - 1; i >= 0; i--) {
				const item = tab.items[i];
				if (item?.kind === "user") break;
				if (item?.kind !== "assistant") continue;
				const content = assistantContent(item.message);
				const index = lastThinkingIndex(content);
				if (index >= 0) {
					openOn = { item: i, thinking: this.resolveThinking(tab.tabId, content, index, tab.streaming) };
					break;
				}
			}
			if (!openOn) this.releaseSlot(tab.tabId);
		}
		// Prune manual tool-fold overrides whose tool calls left the transcript.
		const lastAutoOpenId = this.lastAutoOpenToolCallId(tab);
		const toolOverrides = this.toolFoldOverrides.get(tab.tabId);
		if (toolOverrides && toolOverrides.size > 0) {
			const live = new Set<string>();
			for (const item of tab.items) {
				// Task cards share the fold overrides; their pseudo ids live as
				// long as the notice item does.
				if (item.kind === "notice" && item.task) {
					live.add(taskFoldId(item.task, item.ts ?? 0));
					continue;
				}
				if (item.kind !== "assistant") continue;
				for (const b of assistantContent(item.message)) {
					if (b.type === "toolCall") live.add(b.id);
				}
			}
			for (const id of [...toolOverrides.keys()]) {
				if (!live.has(id)) toolOverrides.delete(id);
			}
		}
		// Rendering the slot item is where the block claims the slot, and claiming
		// folds the node it displaces — so the claim waits for the patch.
		const trial = openOn ? this.trialThinking(openOn.thinking) : undefined;
		const descs: Array<() => Run> = [];
		for (const [i, item] of tab.items.entries()) {
			// A bash toolResult's content renders inside its tool-call card;
			// a separate row below it would just repeat the output.
			if (isCardedBashResult(tab, item)) continue;
			const owns = !!trial && openOn?.item === i;
			const view = owns ? trial!.view : undefined;
			const commit = owns ? trial!.commit : undefined;
			// Addressable row index for the in-session message search
			// (message-search.ts): every transcript row carries its own index, so the
			// search never has to assume anything about the pane's child order.
			descs.push(() => {
				const row = this.renderItem(tab, item, i, lastAutoOpenId, view);
				// A suppressed item paints nothing at all rather than an empty
				// placeholder div: `.msg-assistant + .msg-assistant` (the one-orb-per-turn
				// rule) is a sibling combinator, so a zero-height div between two
				// assistant rows breaks it and the avatar + speaker line come back
				// mid-turn. patchRuns accepts a run of no nodes.
				if (!row) return { sig: "", nodes: [] };
				row.dataset.chatIndex = String(i);
				return runOfOne(row, commit);
			});
		}
		const runs = this.patchRuns(node, descs, cache);
		this.rowCache.set(tab.tabId, runs);
		const flipped = this.blocksShown.get(tab.tabId) !== tab.showBlocks;
		this.blocksShown.set(tab.tabId, tab.showBlocks);
		// Claim the transition before renderStream, which consults the same map for
		// its own gate: renderTab below owns the settle jump.
		const follow = this.tailFollow(tab);
		this.renderStream(tab);
		// A blocks flip is a deliberate whole-transcript gesture even when it
		// repaints nothing. Otherwise the height has to have moved: a
		// fold-hidden append is 0px tall, so it does not, and an upstream change
		// only chases a reader who was already at the bottom.
		const tailChanged = runs.length !== cache.length || runs[runs.length - 1] !== cache[cache.length - 1];
		if (flipped || follow.settled || (!follow.running && node.offsetHeight !== height && (atEnd || tailChanged))) this.scrollToEnd(tab);
	}

	/** Decide the open state for the block at `index` and build its descriptor. */
	private resolveThinking(tabId: string, blocks: ContentBlockDTO[], index: number, streaming: boolean): LatestThinking {
		const block = blocks[index];
		const text = block?.type === "thinking" ? block.thinking : "";
		const slot = this.thinkingSlots.get(tabId) ?? { text: "", open: true, touched: false, settled: false, node: null };
		if (!text.startsWith(slot.text)) {
			// A new block took over: back to the streaming default.
			slot.text = "";
			slot.open = true;
			slot.touched = false;
			slot.settled = false;
		}
		slot.text = text;
		this.thinkingSlots.set(tabId, slot);
		// Default: unfolded while the turn streams (live reasoning), folded once
		// the response settles. `settled` keeps it folded when the NEXT turn
		// starts streaming — only a new thinking block reopens the default. A
		// manual toggle always wins over the default.
		if (!streaming && !slot.touched) slot.settled = true;
		const open = slot.touched ? slot.open : streaming && !slot.settled;
		return {
			index,
			open,
			claim: (node) => {
				const prev = slot.node;
				if (prev && prev !== node && prev.isConnected) prev.open = false;
				slot.node = node;
			},
			toggle: (node, next) => {
				// Only the node currently holding the slot may steer its state.
				if (slot.node === node) {
					slot.open = next;
					slot.touched = true;
				}
			}
		};
	}

	/** Give up the slot: the tab has no current latest thinking block, so fold. */
	private releaseSlot(tabId: string): void {
		const slot = this.thinkingSlots.get(tabId);
		if (!slot) return;
		if (slot.node?.isConnected) slot.node.open = false;
		this.thinkingSlots.delete(tabId);
	}

	private renderItem(
		tab: TabState,
		item: TabState["items"][number],
		index: number,
		lastAutoOpenToolCallId: string | null,
		thinking?: LatestThinking
	): HTMLElement | null {
		switch (item.kind) {
			case "user":
				return renderUserItem(item);
			case "assistant":
				return renderAssistantItem(tab, item.message, thinking, this.toolFoldFor(tab, lastAutoOpenToolCallId));
			case "toolResult":
				// Carded tools already show their result inside the expandable tool
				// row — store.ts seeds that card from the transcript (rebuildToolBlocks)
				// and upgrades it with the full result text on message_end, so a
				// standalone result row here would just duplicate the card's body.
				// Orphan results (no matching toolCall in the transcript) still render.
				if (item.message.toolCallId && toolBlockFor(tab, item.message.toolCallId)) {
					return null;
				}
				// Hidden work blocks: tool result rows go away with the tool cards
				// (read contents, task updates, MCP output…) — HIDDEN_BLOCKS' `row`
				// rules decide, so the FOLD_EXEMPT_TOOLS results (edit/write diffs,
				// preview_image / draw_diagram figures) still render when folded.
				if (!tab.showBlocks && itemHiddenWhenFolded(item)) {
					return null;
				}
				return renderToolResultItem(tab, item.message);
			case "bash":
				return renderBashItem(tab, item);
			case "compaction":
				return renderCompactionItem(item.text);
			case "notice":
				// The task card's fold type is `taskCard` in HIDDEN_BLOCKS; plain
				// notices are the conversation's own text (exports, retries…) and stay.
				if (!tab.showBlocks && itemHiddenWhenFolded(item)) {
					return null;
				}
				if (item.task) {
					return renderTaskCard(item.task, item.ts ?? 0, this.toolFoldFor(tab, lastAutoOpenToolCallId));
				}
				return renderNoticeItem(item.text);
			case "panel":
				return renderPanelCard(tab.tabId, item);
		}
	}

	/** Refresh tool rows only (status/result updates). */
	/** The newest AUTO_OPEN_TOOLS toolCall of the current turn (after the
	 *  last user message) — the live stream tail counts too. Only this row
	 *  auto-opens while the turn streams (mirroring the thinking slot);
	 *  scanning stops at the last user item so a settled turn's rows never
	 *  reopen. */
	private lastAutoOpenToolCallId(tab: TabState): string | null {
		const tail = [...tab.streamBlocks.entries()].sort((a, b) => b[0] - a[0]);
		for (const [, block] of tail) {
			if (block.type === "toolCall" && AUTO_OPEN_TOOLS.includes(block.name)) return block.id;
		}
		for (let i = tab.items.length - 1; i >= 0; i--) {
			const item = tab.items[i];
			if (item?.kind === "user") break;
			if (item?.kind !== "assistant") continue;
			const blocks = assistantContent(item.message);
			for (let j = blocks.length - 1; j >= 0; j--) {
				const b = blocks[j];
				if (b?.type === "toolCall" && AUTO_OPEN_TOOLS.includes(b.name)) return b.id;
			}
		}
		return null;
	}

	/**
	 * A language switch. Every row reads its words at paint time, so a repaint is
	 * enough — except for the notices this app wrote itself, whose text was
	 * resolved when they were pushed: their `i18n` key travels beside that text
	 * exactly so a switch can say them again instead of leaving one English row
	 * inside a translated transcript.
	 */
	relocalize(): void {
		for (const tab of store.tabs.values()) {
			for (const item of tab.items) {
				if (item.kind === "notice" && item.i18n) {
					item.text = t(item.i18n.key, item.i18n.vars);
				} else if (item.kind === "compaction") {
					item.text = t("store.compacting");
				}
			}
			this.renderTab(tab);
		}
	}

	refreshTools(tab: TabState): void {
		// Tool status changes are infrequent; re-rendering the whole list keeps the
		// code path simple, and patchRuns makes it cheap: only the rows whose
		// markup actually changed are rebuilt.
		this.renderTab(tab);
	}

	/**
	 * Update (or create) the live streaming tail. Its blocks patch in place, so a
	 * delta grows one block and rebuilds exactly that one: the diff card that
	 * finalized a moment ago, a figure already on screen and the running spinner
	 * keep their nodes, folds and scroll offsets. As with renderTab, the pane only
	 * follows a tail that changed size.
	 */
	renderStream(tab: TabState): void {
		const node = this.containerFor(tab);
		// With work blocks hidden the tail still needs a home while the turn
		// runs (the "Running…" indicator), even before any block arrives.
		// Compaction is the exception: the transcript already carries its own
		// "Compacting context…" row, and the SDK keeps `isStreaming` true for an
		// auto-compaction inside the run loop — painting the spinner under that
		// row claimed the turn was still producing output while it was compacting.
		const indicatorOnly = !tab.showBlocks && tab.streaming && !tab.compacting;
		const current = this.streamNodes.get(tab.tabId);
		if (current?.parentElement === node && tab.streamBlocks.size === 0 && !indicatorOnly) {
			current.remove();
			this.streamNodes.delete(tab.tabId);
			this.tailCache.delete(tab.tabId);
			this.updateJumpEnd();
			return;
		}
		if (tab.streamBlocks.size === 0 && !indicatorOnly) return;

		let streamNode = current;
		if (!streamNode || streamNode.parentElement !== node) {
			if (streamNode) streamNode.remove();
			streamNode = el("div", "msg msg-assistant msg-streaming");
			assistantScaffold(streamNode, assistantHead(tab.profileName, tab.model));
			node.append(streamNode);
			this.streamNodes.set(tab.tabId, streamNode);
		}
		// The live tail is the row *after* the last finalized item.
		streamNode.dataset.chatIndex = String(tab.items.length);
		const blocks = [...tab.streamBlocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
		// Hidden blocks still occupy indexes, so the visible set may be empty
		// even mid-thought — that empty tail is exactly the spinner moment.
		// Blocks the fold policy keeps (the FOLD_EXEMPT_TOOLS calls) count as
		// visible.
		const visibleCount = tab.showBlocks
			? blocks.length
			: blocks.filter((b) => !blockHiddenWhenFolded(b)).length;
		// Indicator-only tail that is ALREADY on screen: a hidden block is
		// NOT a view change. Keep the node (a replaceChildren would rebuild
		// the spinner and restart its CSS animation, and while hidden blocks
		// arrive quickly — one stream event per block — every rebuild reset
		// the spin: the indicator froze) and do NOT scroll: nothing visible
		// moved, so a reader who scrolled up stays put. The tail's first
		// paint (the spinner appearing) and any fold-exempt block still jump
		// through the rebuild path below.
		if (visibleCount === 0 && streamNode.dataset.tailMode === "indicator" && streamBody(streamNode)?.firstElementChild) {
			return;
		}
		streamNode.dataset.tailMode = visibleCount === 0 ? "indicator" : "blocks";
		// The body persists with the tail node, which is what makes the block runs
		// patchable across stream events.
		let host = streamBody(streamNode);
		if (!host) {
			host = el("div", "msg-assistant-body");
			streamNode.lastElementChild?.append(host);
			this.tailCache.delete(tab.tabId);
		}
		const body = host;
		const before = streamNode.offsetHeight;
		const cache = this.tailCache.get(tab.tabId) ?? [];
		if (visibleCount === 0) {
			// The spinner is a run like any other: identical markup keeps the
			// existing node, so a folded block landing here neither resets the spin
			// nor moves the reader.
			this.tailCache.set(
				tab.tabId,
				this.patchRuns(body, [() => runOf(scratch(renderRunningIndicator()))], cache)
			);
		} else {
			const thinkingIndex = lastThinkingIndex(blocks);
			const thinking =
				thinkingIndex >= 0
					? this.resolveThinking(tab.tabId, blocks, thinkingIndex, tab.streaming)
					: undefined;
			const trial = thinking ? this.trialThinking(thinking) : undefined;
			// Each block renders on its own, so the slot view has to address index 0
			// of the one-block list rather than its index in the turn.
			const view: ThinkingView & { index: number } | undefined = trial
				? { ...trial.view, index: 0 }
				: undefined;
			const toolFold = this.toolFoldFor(tab, this.lastAutoOpenToolCallId(tab));
			const descs: Array<() => Run> = blocks.map((block, i) => () => {
				const owns = i === thinkingIndex;
				const box = el("div");
				if (!tab.showBlocks && blockHiddenWhenFolded(block)) {
					// A folded block paints nothing but still holds its index: the
					// placeholder keeps a later un-fold from landing at the end.
					box.append(document.createComment(""));
					return { ...runOf(box), commit: owns ? trial?.commit : undefined };
				}
				renderAssistantBlocks(tab, [block], box, owns ? view : undefined, toolFold, i === blocks.length - 1);
				return { ...runOf(box), commit: owns ? trial?.commit : undefined };
			});
			this.tailCache.set(tab.tabId, this.patchRuns(body, descs, cache));
		}
		// A running block's growth never pins; the render where it stopped does.
		const follow = this.tailFollow(tab);
		if (follow.settled || (!follow.running && streamNode.offsetHeight !== before)) this.scrollToEnd(tab);
	}

	removeTab(tabId: string): void {
		const node = this.containers.get(tabId);
		if (node) {
			node.remove();
		}
		this.containers.delete(tabId);
		this.streamNodes.delete(tabId);
		this.rowCache.delete(tabId);
		this.tailCache.delete(tabId);
		this.blocksShown.delete(tabId);
		this.inFlight.delete(tabId);
		this.thinkingSlots.delete(tabId);
		this.toolFoldOverrides.delete(tabId);
		if (this.shownTabId === tabId) this.shownTabId = undefined;
		this.updateJumpEnd();
	}

	showTab(tabId: string): void {
		const switched = this.shownTabId !== tabId;
		this.shownTabId = tabId;
		for (const [id, node] of this.containers) {
			node.classList.toggle("chat-hidden", id !== tabId);
		}
		if (!switched) {
			this.updateJumpEnd();
			return; // re-showing the same tab must not disturb its scroll
		}
		// A tab switch changes the chat view, so it lands at that tab's own
		// bottom — never at the offset inherited from the other tab's
		// content height (all containers share the one scrolling pane).
		this.jumpToEnd();
	}

	/**
	 * The whole scroll policy is one rule: whenever the chat view changes, the
	 * pane sits at its bottom — and jumpToEnd, the bubble's action, is the ONLY
	 * thing that ever writes scrollTop (renders reach it through scrollToEnd):
	 * message list rebuild, visible stream-tail render, prompt send, tab
	 * switch, the jump bubble. There is no observer, no pin state and no per-tab scroll
	 * memory. Height that appears after a render is not chased by a watcher
	 * either — the box that grew announces itself with `load` (see the
	 * constructor) and the pane follows, which is what makes a cold legacy load
	 * rest on its real bottom. A manual scroll up still holds: the late boxes
	 * only follow a pane the last jump left at its end.
	 */
	private scrollToEnd(tab: TabState): void {
		// The pane's offset belongs to the tab being SHOWN, so a background
		// tab's render — its own stream, its own finalizing messages — must
		// never move the view the reader is looking at.
		if (this.shownTabId !== tab.tabId) return;
		this.jumpToEnd();
	}

	/**
	 * The jump bubble's own action, shared by every render: measure the pane's
	 * end now and seat the view on it. The one writer of scrollTop in the chat
	 * view — a render that skipped it would not move the view at all.
	 */
	private jumpToEnd(): void {
		const pane = this.root;
		pane.scrollTop = pane.scrollHeight;
		this.updateJumpEnd();
	}
}

export function emptyStateHtml(text: string): string {
	return `<div class="empty-state">${escapeHtml(text)}</div>`;
}
