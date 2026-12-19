/**
 * Renderer-side dialogs: renders modal select/confirm/input/editor requests
 * from the main process (extension ask_user flows) and answers via
 * dialog:respond. A bridge dialog is a question the agent is blocked on, so it
 * is answered only through its own controls — a click on the backdrop does
 * nothing (an accidental click must not cancel the agent's question), and Esc is
 * never a mere dismissal: on a yes/no confirm the keys the buttons imply answer
 * it (Enter = Yes, Esc = No). Renderer-initiated local asks (promptLocal/
 * selectLocal/confirmLocal: rename, fork pickers, the session-restart
 * confirmation) render the same overlay and keep the old dismissals: backdrop
 * click or Esc cancels.
 * Bridge dialogs are individual per session tab: each tab owns its own overlay,
 * only the active tab's is visible, and a dialog raised in a background tab
 * stays pending (never cancelled by another tab's question) until its tab
 * is shown. The promptLocal/selectLocal/confirmLocal helpers render the
 * same overlay for renderer-initiated asks (rename, fork pickers,
 * compaction instructions). chooseLocal is the variant a described pair uses
 * (the New-tab kind question): rows carry an icon, a description and a chip;
 * ↑/↓ move the highlight, and a click, Enter or Continue answers the row that
 * is lit. One rule for every option list: ↑/↓ (or a click) select, ⏎/click
 * fire — and hover selects nothing, it only lights the row it is over.
 */

import type { AskQuestionDTO, DialogRequestDTO, RemotePairingAskDTO } from "../../shared/ipc-types.ts";
import { t } from "../../shared/i18n/index.ts";
import { commitAtCaret, DictationControl } from "./dictation.ts";
import { icon } from "./icons.ts";
import { renderMarkdownToHtml, enhanceCodeBlocks } from "./markdown.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

interface BridgeDialogEntry {
	requestId: string;
	overlay: HTMLElement;
}

/**
 * cleanup hooks bound to an overlay's lifetime (keyboard listeners), plus an
 * "activate" hook run when the overlay becomes visible (focus the option list /
 * input) — a dialog raised in a background tab only becomes focusable once its
 * tab is shown.
 */
const overlayCleanups = new WeakMap<HTMLElement, (() => void)[]>();
const overlayActivators = new WeakMap<HTMLElement, () => void>();

function onOverlayClose(overlay: HTMLElement, fn: () => void): void {
	const hooks = overlayCleanups.get(overlay) ?? [];
	hooks.push(fn);
	overlayCleanups.set(overlay, hooks);
}

function closeOverlay(overlay: HTMLElement): void {
	for (const fn of overlayCleanups.get(overlay) ?? []) fn();
	overlayCleanups.delete(overlay);
	overlayActivators.delete(overlay);
	overlay.remove();
}

function activateOverlay(overlay: HTMLElement): void {
	overlayActivators.get(overlay)?.();
}

/**
 * The keys a yes/no box implies: **Enter = Yes, Esc = No**. Document-level
 * (capture) because nothing in the box need hold focus — the composer does —
 * guarded to the *visible* overlay so a dialog parked in a background tab never
 * answers, and `stopPropagation` keeps the Enter away from the composer (which
 * would otherwise send its draft behind the overlay). A focused `.dialog-btn`
 * keeps its own key, so Tab + Space/Enter stays literal.
 */
function installYesNoKeys(overlay: HTMLElement, finish: (value: boolean) => void): void {
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.defaultPrevented) return;
		if (!overlay.isConnected || overlay.style.display === "none") return;
		const target = event.target as HTMLElement | null;
		if (event.key === "Enter" && target?.closest(".dialog-btn")) return;
		if (event.key !== "Enter" && event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		finish(event.key === "Enter");
	};
	document.addEventListener("keydown", onKeyDown, true);
	onOverlayClose(overlay, () => document.removeEventListener("keydown", onKeyDown, true));
}

/** ask_user's convention for the preferred option: a label ending in "(Recommended)". */
const RECOMMENDED_RE = /\(\s*recommended\s*\)/i;

function isRecommended(label: string): boolean {
	return RECOMMENDED_RE.test(label);
}

/** Recommended options lead the list; the rest keep their relative order ("Other" stays last). */
function recommendedFirst<T extends { label: string }>(items: T[]): T[] {
	const recommended = items.filter((item) => isRecommended(item.label));
	if (!recommended.length) return items;
	return [...recommended, ...items.filter((item) => !isRecommended(item.label))];
}

/** Pointer targets a dialog drag must never start on (controls, and text the user may select). */
const DRAG_IGNORE =
	"button, input, textarea, select, a, [contenteditable='true'], .dialog-plan-body, .dialog-opt-list";
/** How much of the box must stay on screen, so a drag can never lose it. */
const DRAG_VISIBLE = 48;

/**
 * Drag the box by any non-interactive part of it (title, padding, message).
 * Offsets live in a CSS transform so the flex centering is untouched; the drag
 * is clamped to leave DRAG_VISIBLE px of the box on screen. Document-level
 * move/up (not pointer capture) so a synthetic or captured-less pointer works
 * and a fast drag that leaves the box keeps tracking.
 */
function installDialogDrag(box: HTMLElement, overlay: HTMLElement): void {
	const offset = { x: 0, y: 0 };
	let drag: { pointerId: number; startX: number; startY: number; baseX: number; baseY: number; minX: number; maxX: number; minY: number; maxY: number } | null = null;
	const clamp = (value: number, min: number, max: number) => (min > max ? value : Math.min(max, Math.max(min, value)));
	const apply = () => {
		box.style.transform = offset.x || offset.y ? `translate(${offset.x}px, ${offset.y}px)` : "";
	};
	const stop = () => {
		if (!drag) return;
		drag = null;
		box.classList.remove("dialog-dragging");
		document.removeEventListener("pointermove", onMove);
		document.removeEventListener("pointerup", onUp);
		document.removeEventListener("pointercancel", onUp);
	};
	const onMove = (event: PointerEvent) => {
		if (!drag || event.pointerId !== drag.pointerId) return;
		offset.x = clamp(drag.baseX + event.clientX - drag.startX, drag.minX, drag.maxX);
		offset.y = clamp(drag.baseY + event.clientY - drag.startY, drag.minY, drag.maxY);
		apply();
	};
	const onUp = (event: PointerEvent) => {
		if (!drag || event.pointerId !== drag.pointerId) return;
		stop();
	};
	box.addEventListener("pointerdown", (event) => {
		if (event.button !== 0 || drag) return;
		if ((event.target as HTMLElement | null)?.closest(DRAG_IGNORE)) return;
		const rect = box.getBoundingClientRect();
		drag = {
			pointerId: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			baseX: offset.x,
			baseY: offset.y,
			minX: offset.x - (rect.left - DRAG_VISIBLE),
			maxX: offset.x + (window.innerWidth - DRAG_VISIBLE - rect.right),
			minY: offset.y - (rect.top - DRAG_VISIBLE),
			maxY: offset.y + (window.innerHeight - DRAG_VISIBLE - rect.bottom),
		};
		box.classList.add("dialog-dragging");
		document.addEventListener("pointermove", onMove);
		document.addEventListener("pointerup", onUp);
		document.addEventListener("pointercancel", onUp);
		event.preventDefault();
	});
	onOverlayClose(overlay, stop);
}

/** What Tab may reach inside a box, in document order (hidden and switched-off skipped). */
function tabbablesIn(box: HTMLElement): HTMLElement[] {
	const nodes = box.querySelectorAll<HTMLElement>(
		'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]',
	);
	// `getClientRects` is the test for "actually on screen": a card's Other field is
	// hidden, not removed, and must not take a Tab stop nobody can see.
	return [...nodes].filter((node) => node.tabIndex >= 0 && node.getClientRects().length > 0);
}

/**
 * Tab stays inside an open dialog. The box is a question about the whole app, so its
 * own controls are the only thing the keyboard may reach while it is up: left alone,
 * Tab walked out of the box into the window behind it, and the next keystrokes went
 * into a draft the user could not see. Focus that starts outside the box (a bridge
 * dialog opens while the composer still holds it) is pulled into the box rather than
 * stepped past, which is the same rule seen from the other side.
 */
export function installFocusTrap(box: HTMLElement, overlay: HTMLElement): void {
	const detach = () => document.removeEventListener("keydown", onKeyDown, true);
	const onKeyDown = (event: KeyboardEvent) => {
		// Gone is gone. Settings' panes rebuild their boxes without the dialog close hooks,
		// so a trap whose overlay has left the document takes itself off the document.
		if (!overlay.isConnected) {
			detach();
			return;
		}
		if (event.key !== "Tab" || event.defaultPrevented) return;
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		if (overlay.style.display === "none") return;
		const items = tabbablesIn(box);
		const index = items.indexOf(document.activeElement as HTMLElement);
		event.preventDefault();
		event.stopPropagation();
		if (items.length === 0) return;
		if (index === -1) {
			items[event.shiftKey ? items.length - 1 : 0]?.focus();
			return;
		}
		const step = event.shiftKey ? -1 : 1;
		items[(index + step + items.length) % items.length]?.focus();
	};
	// Document-level (capture), like the box's other key rules: nothing in the box need
	// hold focus, and a walk that has already left the box still has to be caught.
	document.addEventListener("keydown", onKeyDown, true);
	onOverlayClose(overlay, detach);
}

interface DialogOption {
	label: string;
	disabled?: boolean;
	choose: () => void;
	/** Rich row: a glyph before the label, a description under it, a chip after it. */
	icon?: string;
	description?: string;
	hint?: string;
}

interface OptionListOps {
	/**
	 * Every highlight change (a click, ↑/↓) reports the row it landed on, so a footer's
	 * pending answer is always the lit row and can't disagree with it.
	 */
	onSelect?: (index: number) => void;
	/** What fires — a click on a row or Enter — answers the lit row through this. */
	onEnter?: (index: number) => void;
	/** Row to open on. Falls back to the first enabled row when absent or disabled. */
	initialIndex?: number;
}

/**
 * Keyboard-navigable option list: recommended options first, the first enabled
 * row preselected (the recommended one, given that ordering), ↑/↓ walking the
 * highlight (wrapping, skipping disabled rows) and Enter choosing it. The
 * keydown listener is document-level and capture-phase so it still answers
 * after a click blurs the rows to <body>, but it is guarded to the *visible*
 * overlay — a dialog parked in a background tab must not respond to keys.
 */
function renderOptionList(box: HTMLElement, overlay: HTMLElement, options: DialogOption[], ops: OptionListOps = {}): void {
	const rows: HTMLButtonElement[] = [];
	// A rich list (icon + description + hint chips) keeps the caller's order — it is
	// a pair of described choices, not a recommended-first answer list — and lives
	// in its own framed stack instead of loose rows.
	const rich = options.some((option) => option.icon || option.description || option.hint);
	const list = rich ? el("div", "dialog-opt-list") : box;
	// Preselected row: the recommended option, which recommendedFirst() puts first.
	let active = 0;
	for (const option of rich ? options : recommendedFirst(options)) {
		const btn = el("button", rich ? "dialog-option dialog-option-rich" : "dialog-option") as HTMLButtonElement;
		if (rich) {
			if (option.icon) btn.append(icon(option.icon, "sm"));
			const main = el("div", "dialog-option-main");
			main.append(el("div", "dialog-option-name", option.label));
			if (option.description) main.append(el("div", "dialog-option-desc", option.description));
			btn.append(main);
			if (option.hint) btn.append(el("span", "dialog-option-hint", option.hint));
		} else {
			btn.textContent = option.label;
			if (isRecommended(option.label)) btn.classList.add("dialog-option-recommended");
		}
		if (option.disabled) btn.disabled = true;
		btn.addEventListener("click", () => {
			// One rule for the whole list: ↑/↓ (or a click) select, ⏎/click fire.
			// Hover only gets the CSS wash — it must never move the selection, or
			// sweeping the pointer across a list would silently choose for you.
			const index = rows.indexOf(btn);
			if (ops.onSelect) select(index);
			if (ops.onEnter) ops.onEnter(index);
			else if (!ops.onSelect) option.choose();
		});
		rows.push(btn);
		list.append(btn);
	}
	if (list !== box) box.append(list);
	// Open on the caller's row when it exists and can be picked, else the first enabled
	// row (the recommended one, given recommendedFirst()).
	const wanted = ops.initialIndex ?? 0;
	active = rows[wanted] && !rows[wanted]!.disabled ? wanted : Math.max(0, rows.findIndex((row) => !row.disabled));
	// The card's row stack is the scroller (a long transcript makes a long list), so a
	// highlight that walks past the bottom edge has to be brought along — otherwise ↑/↓
	// move a selection nobody can see. Rect math rather than scrollIntoView, which also
	// scrolls the ancestors it passes behind the overlay.
	const scroller = list;
	function reveal(index: number): void {
		const row = rows[index];
		if (!row || !scroller.isConnected || scroller.scrollHeight <= scroller.clientHeight + 1) return;
		const view = scroller.getBoundingClientRect();
		const rect = row.getBoundingClientRect();
		const pad = 8;
		if (rect.top < view.top) scroller.scrollTop -= view.top - rect.top + pad;
		else if (rect.bottom > view.bottom) scroller.scrollTop += rect.bottom - view.bottom + pad;
	}
	function select(index: number): void {
		if (index < 0 || index >= rows.length || rows[index]?.disabled) return;
		active = index;
		rows.forEach((row, i) => row.classList.toggle("dialog-option-active", i === index));
		reveal(index);
		ops.onSelect?.(index);
	}
	const move = (delta: number) => {
		if (!rows.length) return;
		for (let step = 1; step <= rows.length; step++) {
			const next = (active + delta * step + rows.length) % rows.length;
			if (!rows[next]?.disabled) {
				select(next);
				return;
			}
		}
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.defaultPrevented) return;
		if (!overlay.isConnected || overlay.style.display === "none") return;
		const target = event.target as HTMLElement | null;
		// A text field *in the box* owns its keys (arrows walk a caret). One
		// behind the overlay does not: a question asked mid-turn arrives while the
		// composer still holds focus — the same reason installYesNoKeys exists — so
		// bailing there is what made ↑/↓ and Enter do nothing. While the list is up
		// it takes those keys off that field too (`stopPropagation`): an Enter
		// behind the overlay would send the draft, arrows would walk the caret.
		if (target && box.contains(target) && target.closest("input, textarea, [contenteditable='true']")) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			event.stopPropagation();
			move(event.key === "ArrowDown" ? 1 : -1);
		} else if (event.key === "Enter") {
			// Cancel/other buttons own their Enter; only the list takes it.
			if (target?.closest("button:not(.dialog-option), a")) return;
			event.preventDefault();
			event.stopPropagation();
			if (ops.onEnter) ops.onEnter(active);
			else rows[active]?.click();
		}
	};
	select(active);
	// The card opens with focus on its footer button (the confirm), so the browser never
	// scrolls the list on its own: the opening row — the newest message, for the fork
	// picker — would sit off-screen under a list that looks scrolled to the top. Reveal
	// it once the card has a height (the overlay is still detached here, so reveal would
	// bail on `isConnected`), before the first paint.
	requestAnimationFrame(() => reveal(active));
	document.addEventListener("keydown", onKeyDown, true);
	onOverlayClose(overlay, () => document.removeEventListener("keydown", onKeyDown, true));
	overlayActivators.set(overlay, () => rows[active]?.focus());
}

/** A trailing "(Recommended)" is a marker the card turns into a chip, not words. */
const RECOMMENDED_TAIL = /\s*[([{]\s*recommended[^)\]}]*[)\]}]\s*$/i;

function optionParts(label: string): { name: string; recommended: boolean } {
	const match = RECOMMENDED_TAIL.exec(label);
	if (!match || match.index < 0) return { name: label, recommended: false };
	return { name: label.slice(0, match.index).trim(), recommended: true };
}

/**
 * ask_user's question card: the tool's header chip, the question itself, the
 * rows with the descriptions that make them worth reading, an automatic "Other"
 * row that swaps for a typing field (with the dictation mic), and a footer that
 * answers. Everything the flat `select` channel can carry — labels only — is
 * dropped on purpose: a question is read, then answered, so the card keeps the
 * reading. Esc steps back out of the field before it skips.
 */
function renderAskCard(
	box: HTMLElement,
	overlay: HTMLElement,
	ask: AskQuestionDTO,
	question: string,
	finish: (value: unknown) => void
): void {
	const total = ask.total && ask.total > 1 ? ask.total : 1;
	const position = ask.index && ask.index > 0 ? Math.min(ask.index, total) : 1;
	const multi = ask.multiSelect === true;

	const head = el("div", "dialog-head ask-head");
	const tile = el("div", "dialog-tile ask-glyph");
	tile.append(icon("sparkle", "sm"));
	const titles = el("div", "dialog-titles");
	titles.append(el("div", "dialog-title", t("dialog.askTitle")));
	const prog = el("div", "ask-prog");
	prog.append(el("span", "ask-who", ask.header));
	if (total > 1) {
		prog.append(el("span", "ask-sep", "·"));
		prog.append(el("span", "ask-what", t("dialog.questionOf", { index: String(position), total: String(total) })));
	}
	titles.append(prog);
	head.append(tile, titles);
	if (total > 1) {
		const dots = el("div", "ask-dots");
		for (let i = 0; i < total; i++) {
			const dot = el("span", "ask-dot");
			if (i === position - 1) dot.classList.add("ask-dot-on");
			else if (i < position - 1) dot.classList.add("ask-dot-done");
			dots.append(dot);
		}
		head.append(dots);
	}
	box.append(head);

	const body = el("div", "ask-body");
	body.append(el("div", "ask-q", question));
	const opts = el("div", "ask-opts");
	// One row per option, in the tool's order — the recommended one is marked, not
	// reordered, because the model wrote the order the choices make sense in.
	const rows: { btn: HTMLButtonElement; label: string; value: string }[] = [];
	const picked = new Set<string>();
	const activeIndex = () => rows.findIndex((row) => row.btn.classList.contains("ask-opt-active"));
	for (const option of ask.options ?? []) {
		const { name, recommended } = optionParts(option.label);
		const btn = el("button", "ask-opt") as HTMLButtonElement;
		btn.type = "button";
		btn.setAttribute("role", multi ? "checkbox" : "radio");
		btn.setAttribute("aria-checked", "false");
		btn.append(el("span", `ask-tick${multi ? " ask-tick-box" : ""}`));
		const main = el("div", "ask-main");
		// The label keeps the row's words; the chip is a separate mark beside them, so
		// nothing that reads the label ever finds "(Recommended)" inside it.
		const nameRow = el("div", "ask-name");
		nameRow.append(el("span", "ask-label", name));
		if (recommended) nameRow.append(el("span", "ask-chip", t("dialog.recommended")));
		main.append(nameRow);
		if (option.description) main.append(el("div", "ask-desc", option.description));
		btn.append(main);
		const row = { btn, label: option.label, value: option.label };
		rows.push(row);
		opts.append(btn);
	}

	const otherBtn = el("button", "ask-opt ask-opt-other") as HTMLButtonElement;
	otherBtn.type = "button";
	otherBtn.append(el("span", "ask-tick ask-tick-other"));
	const otherMain = el("div", "ask-main");
	otherMain.append(el("div", "ask-name", t("dialog.other")));
	otherMain.append(el("div", "ask-desc", t("dialog.otherDesc")));
	otherBtn.append(otherMain);
	const otherRow = { btn: otherBtn, label: t("dialog.other"), value: "" };
	rows.push(otherRow);
	opts.append(otherBtn);

	// The Other row swaps for a field instead of stacking one below it: the row is
	// what was picked, so it becomes the answer's box.
	const field = el("div", "dialog-field ask-field");
	field.style.display = "none";
	const input = el("input", "dialog-input ask-input") as HTMLInputElement;
	input.type = "text";
	input.placeholder = t("dialog.answerPlaceholder");
	field.append(input);
	opts.append(field);

	body.append(opts);
	box.append(body);

	let active = 0;
	const select = (index: number) => {
		if (index < 0 || index >= rows.length) return;
		active = index;
		rows.forEach((row, i) => {
			row.btn.classList.toggle("ask-opt-active", i === index);
			const on = multi ? picked.has(row.value) : i === index;
			row.btn.classList.toggle("ask-opt-on", on);
			row.btn.setAttribute("aria-checked", on ? "true" : "false");
		});
	};
	const repaint = () => {
		rows.forEach((row) => {
			const on = picked.has(row.value);
			row.btn.classList.toggle("ask-opt-on", on);
			row.btn.setAttribute("aria-checked", on ? "true" : "false");
		});
	};

	const openField = () => {
		otherBtn.style.display = "none";
		field.style.display = "";
		select(rows.indexOf(otherRow));
		input.focus();
	};
	const closeField = () => {
		field.style.display = "none";
		otherBtn.style.display = "";
		if (multi) repaint();
	};

	const answer = () => {
		const text = input.value.trim();
		if (text) {
			finish(picked.size > 0 ? { labels: [...picked], text } : { text, label: text });
			return;
		}
		if (multi) {
			if (picked.size === 0) finish({});
			else finish({ labels: [...picked] });
			return;
		}
		const row = rows[active];
		if (!row || row === otherRow) {
			openField();
			return;
		}
		finish({ label: row.label });
	};
	const skip = () => finish({});

	for (const row of rows.slice(0, -1)) {
		row.btn.addEventListener("click", () => {
			select(rows.indexOf(row));
			if (multi) {
				if (picked.has(row.value)) picked.delete(row.value);
				else picked.add(row.value);
				repaint();
				return;
			}
			// A click *picks* the row, it does not send it. This box is a question the
			// agent is blocked on, so the answer is the deliberate key — ⏎ or the
			// Answer button — and a click that also fired would answer a question
			// before the person finished reading it. Same for the tick in multiSelect.
		});
	}
	otherBtn.addEventListener("click", () => {
		select(rows.indexOf(otherRow));
		openField();
	});

	// Dictation: the same control the composer and the new-chat card carry, so a
	// spoken answer files itself at the caret instead of being re-typed. A take in
	// flight owns the field's keys — ⏎ stops-and-keeps before it means "answer".
	const dictate = new DictationControl({
		label: t("dialog.dictateAnswer"),
		row: false,
		commit: (text) => commitAtCaret(input, text),
		// The field is the only surface this box has, so the take has to be readable
		// in it while it is still being recognized — otherwise a person talks into a
		// placeholder and cannot see a word until the recognizer settles.
		onLive: (text) => {
			input.value = text;
			input.classList.toggle("ask-input-live", text !== "");
		},
	});
	field.append(dictate.mic);

	const foot = el("div", "ask-foot");
	const hints = el("div", "ask-hints");
	hints.append(el("kbd", "", "↑↓"), document.createTextNode(` ${t("dialog.hintMove")}`), el("span", "ask-hint-sep", "·"));
	hints.append(
		el("kbd", "", "⏎"),
		document.createTextNode(` ${t(multi ? "dialog.hintToggle" : "dialog.hintAnswer")}`),
		el("span", "ask-hint-sep", "·")
	);
	hints.append(el("kbd", "", "esc"), document.createTextNode(` ${t("dialog.hintSkip")}`));
	const skipBtn = el("button", "dialog-btn ask-skip", t("common.skip")) as HTMLButtonElement;
	skipBtn.addEventListener("click", skip);
	const answerBtn = el("button", "dialog-btn dialog-btn-primary ask-answer", t("dialog.answer")) as HTMLButtonElement;
	answerBtn.addEventListener("click", answer);
	foot.append(hints, skipBtn, answerBtn);
	box.append(foot);

	const move = (delta: number) => {
		if (field.style.display !== "none") return;
		select((active + delta + rows.length) % rows.length);
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.defaultPrevented) return;
		if (!overlay.isConnected || overlay.style.display === "none") return;
		// A recording owns the box's keys wherever the caret is: ⌘⇧D toggles, ⏎
		// keeps the words, esc throws them away — none of that is "answer".
		if (dictate.handleKeydown(event)) return;
		const target = event.target as HTMLElement | null;
		// "In the field" is about the field being *open*, not about where the node
		// lives: a hidden field keeps the input as a child (and often as the focus),
		// so containment alone would make a second Esc close a field twice and never
		// reach the skip.
		const inField = !!target && field.style.display !== "none" && field.contains(target);
		// A field that is not this card's keeps its keys (the composer behind the
		// overlay holds focus while a question is up). The card's own field is the
		// one exception, and it includes the field after it closes: the hidden input
		// keeps focus, and Esc there still has to skip the question.
		if (!inField && !box.contains(target) && target?.closest("input, textarea, [contenteditable='true']")) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (inField) return;
			event.preventDefault();
			event.stopPropagation();
			move(event.key === "ArrowDown" ? 1 : -1);
			return;
		}
		if (event.key === "Enter") {
			// The field submits its own words. The footer's buttons are answered
			// here rather than by their own activation: the card's key listener is
			// the document's, so a button that answered itself would answer twice.
			if (inField) return;
			event.preventDefault();
			event.stopPropagation();
			if (target?.closest(".ask-skip")) {
				skip();
				return;
			}
			if (multi) {
				const row = rows[active];
				if (row === otherRow) openField();
				else if (row) {
					if (picked.has(row.value)) picked.delete(row.value);
					else picked.add(row.value);
					repaint();
				}
				return;
			}
			answer();
			return;
		}
		if (event.key === "Escape") {
			// Esc is not a dismissal: it steps back out of the field first, and only
			// then skips the question (the call moves on to the next one).
			event.preventDefault();
			event.stopPropagation();
			if (inField || field.style.display !== "none") {
				input.value = "";
				closeField();
				return;
			}
			skip();
		}
	};
	input.addEventListener("keydown", (event) => {
		if (dictate.handleKeydown(event)) return;
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			answer();
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			input.value = "";
			closeField();
		}
	});
	document.addEventListener("keydown", onKeyDown, true);
	onOverlayClose(overlay, () => {
		document.removeEventListener("keydown", onKeyDown, true);
		dictate.dispose();
	});
	select(active);
	if (multi) repaint();
	overlayActivators.set(overlay, () => answerBtn.focus());
}

export class Dialogs {
	private root: HTMLElement;
	private getActiveTabId: () => string;
	/** One bridge dialog per tab; only the active tab's overlay is visible. */
	private bridge = new Map<string, BridgeDialogEntry>();
	/** Cancels a renderer-initiated local dialog when a bridge request preempts it. */
	/** The open remote-approval card: one at a time, owned by the pushed state. */
	private pairCard: { pairingId: string; overlay: HTMLElement; tick: ReturnType<typeof setInterval> } | null = null;
	private cancelLocal: (() => void) | null = null;

	constructor(root: HTMLElement, getActiveTabId: () => string) {
		this.root = root;
		this.getActiveTabId = getActiveTabId;
	}

	// ------------------------------------------------------------------
	// Local (renderer-initiated) dialogs — same overlay, promise-based
	// ------------------------------------------------------------------

	/** Single-line text prompt; resolves undefined on cancel ("" = accepted-empty). */
	promptLocal(title: string, prefill = "", placeholder = ""): Promise<string | undefined> {
		return this.showLocal<string>((box, finish, accept) => {
			const input = el("input", "dialog-input") as HTMLInputElement;
			input.type = "text";
			input.value = prefill;
			input.placeholder = placeholder;
			const buttons = el("div", "dialog-buttons");
			const ok = el("button", "dialog-btn dialog-btn-primary", t("dialog.ok"));
			ok.addEventListener("click", () => finish(input.value.trim()));
			const cancel = el("button", "dialog-btn", t("common.cancel"));
			cancel.addEventListener("click", () => finish(undefined));
			buttons.append(ok, cancel);
			box.append(input, buttons);
			accept(() => finish(input.value.trim()));
			setTimeout(() => input.focus(), 0);
		}, title);
	}

	/** Option list; resolves the chosen id, or undefined on cancel. */
	selectLocal(
		title: string,
		items: { id: string; label: string; disabled?: boolean }[],
		message?: string,
	): Promise<string | undefined> {
		return this.showLocal<string>((box, finish, _accept, overlay) => {
			if (message) box.append(el("div", "dialog-message", message));
			renderOptionList(
				box,
				overlay,
				items.map((item) => ({ label: item.label, disabled: item.disabled, choose: () => finish(item.id) }))
			);
			const cancel = el("button", "dialog-btn", t("common.cancel"));
			cancel.addEventListener("click", () => finish(undefined));
			box.append(cancel);
		}, title);
	}

	/**
	 * A described choice — glyph, name, one-line explanation and a right-hand chip
	 * per option, with a Cancel/Continue footer. Hover and ↑/↓ move the highlight;
	 * a click, Enter or Continue answers the lit row, so the row you clicked is the
	 * row that answers and the footer's choice can never disagree with it.
	 */
	chooseLocal(opts: {
		title: string;
		icon?: string;
		message?: string;
		confirmLabel?: string;
		/** Item to open on; the first one when absent. */
		selectedId?: string;
		items: { id: string; label: string; icon?: string; description?: string; hint?: string; disabled?: boolean }[];
	}): Promise<string | undefined> {
		return this.showLocal<string>(
			(box, finish, accept, overlay) => {
				const items = opts.items;
				const first = items.findIndex((item) => !item.disabled);
				let picked = items[Math.max(first, 0)]!.id;
				renderOptionList(
					box,
					overlay,
					items.map((item) => ({
						label: item.label,
						icon: item.icon,
						description: item.description,
						hint: item.hint,
						disabled: item.disabled,
						choose: () => finish(item.id),
					})),
					{
						onSelect: (index) => {
							picked = items[index]!.id;
						},
						onEnter: (index) => finish(items[index]!.id),
						initialIndex: opts.selectedId ? items.findIndex((item) => item.id === opts.selectedId) : undefined,
					}
				);
				const buttons = el("div", "dialog-buttons");
				const cancel = el("button", "dialog-btn", t("common.cancel"));
				cancel.addEventListener("click", () => finish(undefined));
				const ok = el("button", "dialog-btn dialog-btn-primary", opts.confirmLabel ?? t("common.continue"));
				ok.addEventListener("click", () => finish(picked));
				buttons.append(cancel, ok);
				box.append(buttons);
				// The keys that answer it also type otherwise (the composer keeps focus
				// behind the overlay), so the confirm button owns Enter from the start.
				overlayActivators.set(overlay, () => ok.focus());
				accept(() => finish(picked));
				// Esc backs out of the decision — the same answer the Cancel button gives.
				// Document-level (capture) for the same reason the yes/no keys are: nothing
				// in the box need hold focus, so a box-scoped listener would never see it.
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.defaultPrevented || event.key !== "Escape") return;
					if (!overlay.isConnected || overlay.style.display === "none") return;
					// Esc means the same thing from anywhere in the box, including a focused
					// button (no button answers Esc itself), so nothing is exempted here.
					event.preventDefault();
					event.stopPropagation();
					finish(undefined);
				};
				document.addEventListener("keydown", onKeyDown, true);
				onOverlayClose(overlay, () => document.removeEventListener("keydown", onKeyDown, true));
			},
			opts.title,
			{ icon: opts.icon, message: opts.message }
		);
	}

	/** Yes/no ask; false on cancel. Enter answers Yes, Esc answers No. */
	confirmLocal(title: string, message: string): Promise<boolean> {
		return this.showLocal((box, finish, _accept, overlay) => {
			box.append(el("div", "dialog-message", message));
			const buttons = el("div", "dialog-buttons");
			// A confirm is a yes/no question, so the chrome answers it in the same words
			// ask_user normalizes its labels to ("Yes"/"No"); text prompts keep "OK".
			const ok = el("button", "dialog-btn dialog-btn-primary", t("common.yes"));
			ok.addEventListener("click", () => finish(true));
			const cancel = el("button", "dialog-btn", t("common.no"));
			cancel.addEventListener("click", () => finish(false));
			buttons.append(ok, cancel);
			box.append(buttons);
			// Open on the default button: the keys that answer the dialog also type
			// otherwise — the composer keeps focus behind the overlay, so an
			// un-focused box would swallow what the user types into the dark.
			overlayActivators.set(overlay, () => ok.focus());
			installYesNoKeys(overlay, finish);
		}, title).then((value) => value === true);
	}

	/**
	 * Remote control approval — the ONE prompt a peer's token request gets here.
	 *
	 * Unlike every other dialog this one is pushed, not awaited: main sends the
	 * pending request with the rest of the remote state, and this reconciles the
	 * overlay against it (build, keep, or tear down). It is deliberately not
	 * backdrop-dismissible and ignores Esc — a dropped card would silently let the
	 * request expire, and Expire is a decision. The countdown is the only thing
	 * that updates while it stands; a second card can never stack on the first.
	 */
	showPairing(ask: RemotePairingAskDTO | undefined): void {
		if (!ask) {
			this.closePairing();
			return;
		}
		if (this.pairCard?.pairingId === ask.pairingId) return;
		this.closePairing();

		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-box-rich dialog-box-pair");
		const head = el("div", "dialog-head");
		const tile = el("div", "dialog-tile");
		tile.append(icon("shield", "sm"));
		const titles = el("div", "dialog-titles");
		titles.append(el("div", "dialog-title", t("remote.askTitle", { device: ask.name })));
		const sub = t(ask.returning ? "remote.askSubRepeat" : "remote.askSub", {
			host: ask.host,
			os: ask.os,
			version: ask.version ?? ask.app ?? "",
		});
		titles.append(el("div", "dialog-message", sub));

		// The countdown lives in the head so the card's headline fact — this
		// request dies in three minutes — never scrolls away from the buttons.
		const expires = el("div", "pair-count");
		const paintCount = () => {
			const left = Math.max(0, ask.expiresAt - Date.now());
			const mins = Math.floor(left / 60_000);
			const secs = Math.floor((left % 60_000) / 1000);
			expires.textContent = t("remote.askExpires", { time: `${mins}:${String(secs).padStart(2, "0")}` });
			expires.classList.toggle("pair-count-out", left === 0);
		};
		paintCount();
		const tick = setInterval(paintCount, 1000);
		head.append(tile, titles, expires);
		box.append(head);

		box.append(el("div", "dialog-message pair-body", t("remote.askBody", { device: ask.name })));

		const kv = el("div", "pair-kv");
		const kvRow = (label: string, value: string) => {
			const node = el("div", "pair-kv-row");
			node.append(el("span", "pair-kv-label", label), el("span", "pair-kv-value", value));
			kv.append(node);
		};
		kvRow(t("remote.askToken"), t("remote.askScopeValue"));
		kvRow(t("remote.askScope"), t("remote.askScope"));
		kvRow(t("remote.askLasts"), t("remote.askLastsValue"));
		box.append(kv);
		box.append(el("div", "pair-warn", t("remote.askWarn")));

		const answer = (scope: "once" | "remember" | "deny" | "block") => {
			this.closePairing();
			void window.pi.remoteAnswerPairing(ask.pairingId, scope).catch(() => undefined);
			// The card is gone immediately; the outcome arrives on the next state
			// push, so nothing here has to guess what main decided.
		};
		const buttons = el("div", "dialog-buttons");
		const block = el("button", "dialog-btn dialog-btn-danger", t("remote.askBlock"));
		block.addEventListener("click", () => answer("block"));
		const decline = el("button", "dialog-btn", t("common.no"));
		decline.addEventListener("click", () => answer("deny"));
		const once = el("button", "dialog-btn", t("remote.askOnce"));
		once.addEventListener("click", () => answer("once"));
		const remember = el("button", "dialog-btn dialog-btn-primary", t("remote.askRemember"));
		remember.addEventListener("click", () => answer("remember"));
		buttons.append(block, decline, once, remember);
		box.append(buttons);

		// Enter answers the safest useful thing (remember); there is no Esc answer,
		// because "nobody clicked" and "declined" must stay distinguishable.
		overlay.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				answer("remember");
			}
		});
		overlay.append(box);
		this.root.append(overlay);
		activateOverlay(overlay);
		installFocusTrap(box, overlay);
		remember.focus();
		this.pairCard = { pairingId: ask.pairingId, overlay, tick };
	}

	/** Drop the approval card (answered, expired, or the peer withdrew). */
	closePairing(): void {
		const card = this.pairCard;
		if (!card) return;
		this.pairCard = null;
		clearInterval(card.tick);
		closeOverlay(card.overlay);
		card.overlay.remove();
	}

	private showLocal<T>(
		render: (box: HTMLElement, finish: (value: T | undefined) => void, accept: (fn: () => void) => void, overlay: HTMLElement) => void,
		title: string,
		header?: { icon?: string; message?: string }
	): Promise<T | undefined> {
		return new Promise((resolve) => {
			// Two locals shouldn't stack; bridge dialogs live in their own overlays.
			this.cancelLocal?.();
			let settled = false;
			const overlay = el("div", "dialog-overlay");
			const finish = (value: T | undefined) => {
				if (settled) return;
				settled = true;
				this.cancelLocal = null;
				closeOverlay(overlay);
				resolve(value);
			};
			this.cancelLocal = () => finish(undefined);
			const box = el("div", "dialog-box");
			// A glyph + a standing sub-line make the question itself the header, the
			// way the prototype's dialogs read; a plain ask stays a bare title.
			if (header?.icon || header?.message) {
				box.classList.add("dialog-box-rich");
				const head = el("div", "dialog-head");
				if (header.icon) {
					const tile = el("div", "dialog-tile");
					tile.append(icon(header.icon, "sm"));
					head.append(tile);
				}
				const titles = el("div", "dialog-titles");
				titles.append(el("div", "dialog-title", title));
				if (header.message) titles.append(el("div", "dialog-message", header.message));
				head.append(titles);
				box.append(head);
			} else {
				box.append(el("div", "dialog-title", title));
			}
			installDialogDrag(box, overlay);
			installFocusTrap(box, overlay);
			let onAccept: (() => void) | null = null;
			render(
				box,
				finish,
				(fn) => {
					onAccept = fn;
				},
				overlay
			);
			box.addEventListener("keydown", (e) => {
				if (e.key === "Enter" && onAccept) {
					e.preventDefault();
					onAccept();
				}
			});
			overlay.addEventListener("mousedown", (e) => {
				if (e.target === overlay) finish(undefined);
			});
			overlay.append(box);
			this.root.append(overlay);
			activateOverlay(overlay);
		});
	}

	/** Show only the active tab's bridge dialog; a visible bridge dialog outranks a local one. */
	setActiveTab(tabId: string): void {
		for (const [id, entry] of this.bridge) {
			entry.overlay.style.display = id === tabId ? "" : "none";
		}
		const shown = this.bridge.get(tabId);
		if (shown) {
			this.cancelLocal?.();
			activateOverlay(shown.overlay);
		}
	}

	/** Drop a closed tab's overlay; the main process already settled its promise. */
	removeTab(tabId: string): void {
		const entry = this.bridge.get(tabId);
		if (!entry) return;
		closeOverlay(entry.overlay);
		this.bridge.delete(tabId);
	}

	/** Tab ids that currently hold a bridge dialog overlay. */
	openTabIds(): string[] {
		return [...this.bridge.keys()];
	}

	handleRequest(request: DialogRequestDTO): void {
		// One bridge dialog per tab; an unexpected duplicate cancels the older one.
		// Dialogs from OTHER tabs are untouched — they wait for their tab to be shown.
		const existing = this.bridge.get(request.tabId);
		if (existing) {
			closeOverlay(existing.overlay);
			this.bridge.delete(request.tabId);
			window.pi.respondDialog(existing.requestId, undefined);
		}
		const isActive = request.tabId === this.getActiveTabId();
		if (isActive) {
			// A bridge dialog outranks a renderer-local one.
			this.cancelLocal?.();
		}

		const overlay = el("div", "dialog-overlay");
		if (!isActive) overlay.style.display = "none";
		// An ask_user question is a card with its own head (glyph, who is waiting,
		// progress) — the flat title line would say the same thing twice.
		const askCard = request.kind === "select" && !!request.question;
		const box = el("div", `dialog-box${askCard ? " dialog-box-ask" : ""}`);
		if (!askCard) box.append(el("div", "dialog-title", request.title));
		installDialogDrag(box, overlay);
		installFocusTrap(box, overlay);

		const finish = (value: unknown) => {
			closeOverlay(overlay);
			if (this.bridge.get(request.tabId)?.requestId === request.requestId) {
				this.bridge.delete(request.tabId);
			}
			window.pi.respondDialog(request.requestId, value);
		};

		switch (request.kind) {
			case "select": {
				if (request.question) {
					renderAskCard(box, overlay, request.question, request.title, finish);
					break;
				}
				renderOptionList(
					box,
					overlay,
					(request.options ?? []).map((option) => ({ label: option, choose: () => finish(option) }))
				);
				break;
			}
			case "confirm": {
				if (request.message) box.append(el("div", "dialog-message", request.message));
				const buttons = el("div", "dialog-buttons");
				const ok = el("button", "dialog-btn dialog-btn-primary", "Yes");
				ok.addEventListener("click", () => finish(true));
				const cancel = el("button", "dialog-btn", t("common.no"));
				cancel.addEventListener("click", () => finish(false));
				buttons.append(ok, cancel);
				box.append(buttons);
				// A yes/no question (the plan-mode entry prompt, ask_user's confirm) is
				// answered by its buttons' keys too: Enter = Yes, Esc = No. That is an
				// *answer* through the box's own chrome, not a dismissal — the backdrop
				// click still does nothing, so a stray click cannot cancel the agent.
				installYesNoKeys(overlay, finish);
				break;
			}
			case "planReview": {
				box.classList.add("dialog-box-wide");
				const body = el("div", "dialog-plan-body");
				// The plan is model output — sanitize via the shared markdown pipeline.
				body.innerHTML = renderMarkdownToHtml(request.plan ?? "");
				enhanceCodeBlocks(body);
				const buttons = el("div", "dialog-buttons");
				const approveEdits = el("button", "dialog-btn dialog-btn-primary", t("dialog.planApproveEdits"));
				approveEdits.title = t("dialog.planApproveEditsTip");
				approveEdits.addEventListener("click", () => finish("approveAcceptEdits"));
				const approveAuto = el("button", "dialog-btn", t("dialog.planApproveAuto"));
				approveAuto.title = t("dialog.planApproveAutoTip");
				approveAuto.addEventListener("click", () => finish("approveAuto"));
				const approveBypass = el("button", "dialog-btn", t("dialog.planApproveBypass"));
				approveBypass.title = t("dialog.planApproveBypassTip");
				approveBypass.addEventListener("click", () => finish("approveBypass"));
				const stay = el("button", "dialog-btn", t("dialog.planStay"));
				stay.addEventListener("click", () => finish("stay"));
				buttons.append(approveEdits, approveAuto, approveBypass, stay);
				box.append(body, buttons);
				break;
			}
			case "input":
			case "editor": {
				const input =
					request.kind === "editor"
						? el("textarea", "dialog-input dialog-editor")
						: el("input", "dialog-input");
				if (request.kind === "input") {
					(input as HTMLInputElement).type = "text";
					(input as HTMLInputElement).placeholder = request.placeholder ?? "";
				} else {
					(input as HTMLTextAreaElement).value = request.prefill ?? "";
				}
				// A dictated answer is the same contract here as in the composer: the mic
				// hears, ⏎ stops-and-keeps, esc throws the recording away. The dialog's
				// own ⏎ meaning (send) only applies once nothing is being recorded.
				const dictate = new DictationControl({
					label: t("dialog.dictateAnswer"),
					row: false,
					commit: (text) => commitAtCaret(input as HTMLInputElement, text),
				});
				const field = el("div", "dialog-field");
				field.append(input, dictate.mic);
				const buttons = el("div", "dialog-buttons");
				// The answer ends the dialog, and the mic must not outlive it: a live
				// owner with no field would commit words into a detached input.
				const done = (value?: string) => {
					dictate.dispose();
					finish(value);
				};
				const ok = el("button", "dialog-btn dialog-btn-primary", "OK");
				const submit = () => done((input as HTMLInputElement).value || undefined);
				ok.addEventListener("click", submit);
				const cancel = el("button", "dialog-btn", t("common.cancel"));
				cancel.addEventListener("click", () => done(undefined));
				buttons.append(ok, cancel);
				box.append(field, buttons);
				input.addEventListener("keydown", (e) => {
					if (dictate.handleKeydown(e)) return;
					if (e.key === "Enter" && request.kind === "input") {
						e.preventDefault();
						submit();
					}
				});
				setTimeout(() => input.focus(), 0);
				overlayActivators.set(overlay, () => input.focus());
				break;
			}
		}

		// No backdrop dismissal: this is the agent's question, and it stays until
		// it is answered by one of its controls.
		overlay.append(box);
		this.root.append(overlay);
		this.bridge.set(request.tabId, { requestId: request.requestId, overlay });
		if (isActive) activateOverlay(overlay);
	}

	notify(message: string, type?: string, durationMs = 4000): void {
		notify(message, type, durationMs);
	}
}

/** Transient toast (top-center); standalone so any module can notify without a Dialogs instance. */
export function notify(message: string, type?: string, durationMs = 4000): void {
	const toast = el("div", `toast toast-${type ?? "info"}`, message);
	document.body.append(toast);
	setTimeout(() => toast.classList.add("toast-show"), 10);
	setTimeout(() => {
		toast.classList.remove("toast-show");
		setTimeout(() => toast.remove(), 300);
	}, durationMs);
}
