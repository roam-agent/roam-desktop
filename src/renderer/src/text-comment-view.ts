// Renderer for `text_comment` results: an inline <figure> in the assistant's
// response showing a passage with each comment beside the span it explains.
//
// The TUI block (pi packages/plus/src/extensions/text-comment/layout.ts) solves
// this on a character grid — superscript markers after each span, one note row
// per marker in a right-hand gutter, pushed down so notes never collide. A GUI
// has no grid, so the same arrangement is made out of measured boxes: the note
// cards are absolutely positioned at their span's first line (stacking down on
// collision, same rule as the TUI) and an elbow leader runs from the marker's
// right edge into the card's left edge. Below SPLIT_MIN_WIDTH the gutter is
// dropped and the cards stack under the passage in reading order.
//
// Offsets in the DTO are code-point indices, so the passage is sliced with
// `[...text]` — a byte split would cut CJK and emoji in half and shift every
// anchor after it. Overlapping spans merge into one highlighted run carrying
// several notes; only the first marker of the run is drawn (the others keep
// their numbers and cards, matching the TUI's `overlapsWith` rule).
import type { TextCommentCardDTO, TextCommentKind } from "../../shared/ipc-types.ts";
import { t } from "../../shared/i18n/index.ts";

/** Below this content width the notes stack under the passage instead of sitting beside it. */
const SPLIT_MIN_WIDTH = 620;
/** Vertical breathing room between two pushed-down note cards. */
const NOTE_GAP = 8;
/** Length of the horizontal elbow where a leader turns into a card. */
const LEADER_ELBOW = 12;
/** How far down a card the leader lands (first text line of the card). */
const LEADER_DROP = 11;
const SUP_DIGITS = ["⁰", "¹", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹"];

/** Comment numbering as superscript digits, the same notation the TUI block uses. */
function superscript(num: number): string {
	return String(num)
		.split("")
		.map((d) => SUP_DIGITS[Number(d)] ?? d)
		.join("");
}

interface Blocks {
	body: HTMLElement;
	passage: HTMLElement;
	notes: HTMLElement;
	svg: SVGSVGElement;
	/** Marker element per note number (absent when covered by an earlier marker). */
	marks: Map<number, HTMLElement>;
	/** Passage span per note number — several notes can share one merged span. */
	spans: Map<number, HTMLElement>;
	/** Note card per number, in reading order. */
	cards: Map<number, HTMLElement>;
}

export function renderTextCommentBlock(card: TextCommentCardDTO): HTMLElement {
	const figure = document.createElement("figure");
	figure.className = "tc-block";

	const head = document.createElement("div");
	head.className = "tc-head";
	const name = document.createElement("span");
	name.className = "tc-name";
	name.textContent = "text_comment";
	head.append(name);
	if (card.title) {
		const title = document.createElement("span");
		title.className = "tc-title";
		title.textContent = card.title;
		head.append(title);
	}
	if (card.source) {
		const source = document.createElement("span");
		source.className = "tc-source";
		source.textContent = card.source;
		head.append(source);
	}
	figure.append(head);

	const body = document.createElement("div");
	body.className = "tc-body";
	const passage = document.createElement("div");
	passage.className = card.format === "code" ? "tc-passage tc-code" : "tc-passage";
	const notes = document.createElement("ol");
	notes.className = "tc-notes";
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("class", "tc-leaders");
	svg.setAttribute("aria-hidden", "true");

	const marks = new Map<number, HTMLElement>();
	const spans = new Map<number, HTMLElement>();
	const cards = new Map<number, HTMLElement>();

	passage.append(...passageNodes(card, marks, spans));
	body.append(passage);

	for (const place of card.places) {
		const item = noteCard(place);
		cards.set(place.num, item);
		notes.append(item);
	}
	if (cards.size > 0) body.append(notes);
	body.append(svg);
	figure.append(body);

	if (card.unplaced.length > 0) figure.append(unplacedSection(card.unplaced));

	linkHover(cards, marks, spans);
	armLayout({ body, passage, notes, svg, marks, spans, cards });
	return figure;
}

/**
 * The passage as a DOM flow: plain text between spans, one highlighted span per
 * run of overlapping anchors, and a superscript marker after each note whose span
 * is not already covered by an earlier one.
 */
function passageNodes(
	card: TextCommentCardDTO,
	marks: Map<number, HTMLElement>,
	spans: Map<number, HTMLElement>,
): Node[] {
	const chars = [...card.text];
	const places = card.places.slice().sort((a, b) => a.from - b.from || a.to - b.to);
	const out: Node[] = [];
	let cursor = 0;
	let index = 0;
	while (index < places.length) {
		const first = places[index];
		if (!first) break;
		const from = first.from;
		let to = first.to;
		const members: TextCommentCardDTO["places"] = [first];
		let next = index + 1;
		// Anchors that start inside the run extend it: one span carries them all.
		for (;;) {
			const candidate = places[next];
			if (!candidate || candidate.from >= to) break;
			to = Math.max(to, candidate.to);
			members.push(candidate);
			next++;
		}
		if (from > cursor) out.push(document.createTextNode(chars.slice(cursor, from).join("")));
		const span = document.createElement("span");
		span.className = `tc-span kind-${first.kind}`;
		span.dataset.nums = members.map((m) => m.num).join(" ");
		span.append(document.createTextNode(chars.slice(from, to).join("")));
		for (const member of members.slice().sort((a, b) => a.num - b.num)) {
			spans.set(member.num, span);
			if (member.overlapsWith !== undefined) continue;
			const mark = document.createElement("sup");
			mark.className = `tc-mark kind-${member.kind}`;
			mark.dataset.num = String(member.num);
			mark.textContent = superscript(member.num);
			mark.title = member.summary;
			span.append(mark);
			marks.set(member.num, mark);
		}
		out.push(span);
		cursor = Math.max(cursor, to);
		index = next;
	}
	if (cursor < chars.length) out.push(document.createTextNode(chars.slice(cursor).join("")));
	return out;
}

function noteCard(place: TextCommentCardDTO["places"][number]): HTMLElement {
	const item = document.createElement("li");
	item.className = `tc-card kind-${place.kind}`;
	item.dataset.num = String(place.num);

	const line = document.createElement("div");
	line.className = "tc-card-line";
	const num = document.createElement("span");
	num.className = "tc-card-num";
	num.textContent = superscript(place.num);
	const summary = document.createElement("span");
	summary.className = "tc-card-summary";
	summary.textContent = place.summary;
	const kind = document.createElement("span");
	kind.className = "tc-card-kind";
	kind.textContent = place.kind;
	line.append(num, summary, kind);
	item.append(line);

	const quote = document.createElement("div");
	quote.className = "tc-card-quote";
	quote.textContent = `“${place.anchor}”`;
	item.append(quote);

	if (place.body) {
		item.classList.add("tc-clampable");
		const body = document.createElement("p");
		body.className = "tc-card-body";
		body.textContent = place.body;
		item.append(body);
		item.title = t("tc.showWhole");
		item.addEventListener("click", () => item.classList.toggle("tc-open"));
	}
	return item;
}

function unplacedSection(unplaced: TextCommentCardDTO["unplaced"]): HTMLElement {
	const section = document.createElement("div");
	section.className = "tc-unplaced";
	const title = document.createElement("div");
	title.className = "tc-unplaced-title";
	title.textContent = t("tc.notShown");
	section.append(title);
	for (const entry of unplaced) {
		const row = document.createElement("div");
		row.className = `tc-unplaced-row kind-${entry.kind}`;
		const kind = document.createElement("span");
		kind.className = "tc-unplaced-kind";
		kind.textContent = entry.kind;
		const anchor = document.createElement("span");
		anchor.className = "tc-unplaced-anchor";
		anchor.textContent = entry.anchor ? `“${entry.anchor}”` : t("tc.emptyAnchor");
		const reason = document.createElement("span");
		reason.className = "tc-unplaced-reason";
		reason.textContent = ` — ${entry.reason}`;
		const summary = document.createElement("span");
		summary.className = "tc-unplaced-summary";
		summary.textContent = entry.summary;
		row.append(kind, anchor, reason, summary);
		section.append(row);
	}
	return section;
}

/** Hovering a span lights its cards and vice versa, so a long passage stays readable. */
function linkHover(
	cards: Map<number, HTMLElement>,
	marks: Map<number, HTMLElement>,
	spans: Map<number, HTMLElement>,
): void {
	const highlight = (nums: number[], on: boolean): void => {
		for (const num of nums) {
			cards.get(num)?.classList.toggle("tc-hl", on);
			marks.get(num)?.classList.toggle("tc-hl", on);
		}
	};
	for (const [num, card] of cards) {
		card.addEventListener("pointerenter", () => highlight([num], true));
		card.addEventListener("pointerleave", () => highlight([num], false));
	}
	const wired = new Set<HTMLElement>();
	for (const span of spans.values()) {
		if (wired.has(span)) continue;
		wired.add(span);
		const nums = (span.dataset.nums ?? "")
			.split(" ")
			.map(Number)
			.filter((n) => Number.isFinite(n));
		span.addEventListener("pointerenter", () => highlight(nums, true));
		span.addEventListener("pointerleave", () => highlight(nums, false));
	}
}

/**
 * Layout is measured, so it can only run once the figure is in the document with
 * a real width — chat rows are built detached and then inserted. A
 * ResizeObserver does the waiting, and re-runs on window/sidebar resizes; the
 * click listener re-runs after a card expands (which changes height, not width,
 * so the width guard above would otherwise skip it).
 *
 * The observer never lays out inside its own delivery: the layout sets the notes
 * column's height, which resizes the very block being observed, and Chromium
 * reports that as a resize loop. Deferring one task out of the delivery keeps
 * the resize out of the callback; the width guard then makes the follow-up
 * notification it triggers a no-op. rAF normally wins; the timer covers windows
 * whose frames are throttled (occluded/hidden), so the notes are never left in
 * the stacked fallback.
 */
function armLayout(blocks: Blocks): void {
	let width = -1;
	let queued = false;
	const run = (): void => {
		if (!blocks.body.isConnected) return;
		layout(blocks);
	};
	const schedule = (): void => {
		if (queued) return;
		queued = true;
		const fire = (): void => {
			if (!queued) return;
			queued = false;
			run();
		};
		requestAnimationFrame(fire);
		setTimeout(fire, 60);
	};
	const observer = new ResizeObserver((entries) => {
		const next = Math.round(entries[0]?.contentRect.width ?? 0);
		if (next === width) return;
		width = next;
		schedule();
	});
	observer.observe(blocks.body);
	// A click runs outside the observer's delivery, so it lays out immediately
	// (and the rows re-sort before the browser paints).
	blocks.body.addEventListener("click", () => {
		if (blocks.cards.size === 0) return;
		run();
	});
}

function layout(blocks: Blocks): void {
	const { body, passage, notes, svg, marks, spans, cards } = blocks;
	if (cards.size === 0) return;
	svg.replaceChildren();
	if (body.clientWidth < SPLIT_MIN_WIDTH) {
		stackNotes(blocks);
		return;
	}
	body.classList.add("tc-split");
	for (const card of cards.values()) card.style.top = "0px";

	const bodyRect = body.getBoundingClientRect();
	const notesTop = notes.getBoundingClientRect().top - bodyRect.top;
	const origin = (num: number): number => {
		const anchor = marks.get(num) ?? spans.get(num);
		if (!anchor) return 0;
		return anchor.getBoundingClientRect().top - bodyRect.top;
	};
	const heights = [...cards.values()].map((card) => card.getBoundingClientRect().height);

	// Place in reading order, pushing each card below the previous one — the
	// gutter collision rule from the TUI block.
	let previous = Number.NEGATIVE_INFINITY;
	let bottom = 0;
	let index = 0;
	for (const [num, card] of cards) {
		const desired = origin(num) - notesTop;
		const top = Math.max(0, desired, previous === Number.NEGATIVE_INFINITY ? 0 : previous + NOTE_GAP);
		card.style.top = `${top}px`;
		previous = top + (heights[index] ?? 0);
		bottom = Math.max(bottom, previous);
		index++;
	}
	notes.style.height = `${Math.max(bottom, passage.offsetHeight)}px`;

	// Leaders are drawn after the cards settle, so they point at final positions.
	const paths: string[] = [];
	const kinds: TextCommentKind[] = [];
	for (const [num, card] of cards) {
		const mark = marks.get(num);
		if (!mark) continue;
		const m = mark.getBoundingClientRect();
		const c = card.getBoundingClientRect();
		const x1 = m.right - bodyRect.left + 3;
		const y1 = m.top - bodyRect.top + m.height / 2;
		const x2 = c.left - bodyRect.left;
		const y2 = c.top - bodyRect.top + LEADER_DROP;
		if (x2 - x1 < 8) continue;
		const trunk = Math.max(x1 + 4, x2 - LEADER_ELBOW);
		paths.push(`M ${x1} ${y1} H ${trunk} V ${y2} H ${x2}`);
		kinds.push((card.className.match(/kind-(\w+)/)?.[1] as TextCommentKind | undefined) ?? "note");
	}
	const fragment = document.createDocumentFragment();
	paths.forEach((d, i) => {
		const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
		path.setAttribute("class", `tc-leader kind-${kinds[i]}`);
		path.setAttribute("d", d);
		fragment.append(path);
	});
	svg.append(fragment);
}

/** Narrow block: notes fall back into the flow under the passage, numbers do the linking. */
function stackNotes({ body, notes, svg, cards }: Blocks): void {
	body.classList.remove("tc-split");
	for (const card of cards.values()) card.style.top = "";
	notes.style.height = "";
	svg.replaceChildren();
}