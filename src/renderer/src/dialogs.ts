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
 * compaction instructions). chooseLocal is the read-then-confirm variant a
 * described pair uses (the New-tab kind question): rows carry an icon, a
 * description and a chip, a click only highlights, and Continue/Enter answers
 * the highlighted row.
 */

import type { DialogRequestDTO } from "../../shared/ipc-types.ts";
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
const DRAG_IGNORE = "button, input, textarea, select, a, [contenteditable='true'], .dialog-plan-body";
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
	 * A list that picks-then-confirms: every highlight change (click, hover, arrow)
	 * reports the row it landed on, so the pending answer is always the highlighted
	 * row and the confirm button can't disagree with what is lit.
	 */
	onSelect?: (index: number) => void;	/** Enter activates through this instead of clicking (a list that picks, then confirms). */
	onEnter?: (index: number) => void;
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
			// A described list answers through its footer, so a click only moves the
			// highlight (select() reports it through onSelect).
			if (ops.onSelect) select(rows.indexOf(btn));
			else option.choose();
		});
		btn.addEventListener("mouseenter", () => {
			select(rows.indexOf(btn));
		});
		rows.push(btn);
		list.append(btn);
	}
	if (list !== box) box.append(list);
	active = Math.max(0, rows.findIndex((row) => !row.disabled));
	function select(index: number): void {
		if (index < 0 || index >= rows.length || rows[index]?.disabled) return;
		active = index;
		rows.forEach((row, i) => row.classList.toggle("dialog-option-active", i === index));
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
	document.addEventListener("keydown", onKeyDown, true);
	onOverlayClose(overlay, () => document.removeEventListener("keydown", onKeyDown, true));
	overlayActivators.set(overlay, () => rows[active]?.focus());
}

export class Dialogs {
	private root: HTMLElement;
	private getActiveTabId: () => string;
	/** One bridge dialog per tab; only the active tab's overlay is visible. */
	private bridge = new Map<string, BridgeDialogEntry>();
	/** Cancels a renderer-initiated local dialog when a bridge request preempts it. */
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
			const ok = el("button", "dialog-btn dialog-btn-primary", "OK");
			ok.addEventListener("click", () => finish(input.value.trim()));
			const cancel = el("button", "dialog-btn", "Cancel");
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
			const cancel = el("button", "dialog-btn", "Cancel");
			cancel.addEventListener("click", () => finish(undefined));
			box.append(cancel);
		}, title);
	}

	/**
	 * A described choice — glyph, name, one-line explanation and a right-hand chip
	 * per option, with a Cancel/Continue footer. A click only *highlights*; Continue
	 * (or Enter) answers, because the pairing is a decision to read, not a list of
	 * commands to fire from a stray click.
	 */
	chooseLocal(opts: {
		title: string;
		icon?: string;
		message?: string;
		confirmLabel?: string;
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
					}
				);
				const buttons = el("div", "dialog-buttons");
				const cancel = el("button", "dialog-btn", "Cancel");
				cancel.addEventListener("click", () => finish(undefined));
				const ok = el("button", "dialog-btn dialog-btn-primary", opts.confirmLabel ?? "Continue");
				ok.addEventListener("click", () => finish(picked));
				buttons.append(cancel, ok);
				box.append(buttons);
				// The keys that answer it also type otherwise (the composer keeps focus
				// behind the overlay), so the confirm button owns Enter from the start.
				overlayActivators.set(overlay, () => ok.focus());
				accept(() => finish(picked));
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
			const ok = el("button", "dialog-btn dialog-btn-primary", "Yes");
			ok.addEventListener("click", () => finish(true));
			const cancel = el("button", "dialog-btn", "No");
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
		const box = el("div", "dialog-box");
		box.append(el("div", "dialog-title", request.title));
		installDialogDrag(box, overlay);

		const finish = (value: unknown) => {
			closeOverlay(overlay);
			if (this.bridge.get(request.tabId)?.requestId === request.requestId) {
				this.bridge.delete(request.tabId);
			}
			window.pi.respondDialog(request.requestId, value);
		};

		switch (request.kind) {
			case "select": {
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
				const cancel = el("button", "dialog-btn", "No");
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
				const approveEdits = el("button", "dialog-btn dialog-btn-primary", "Approve & auto-accept edits");
				approveEdits.title = "Run the plan with permission mode accept-edits (file edits unattended)";
				approveEdits.addEventListener("click", () => finish("approveAcceptEdits"));
				const approveAuto = el("button", "dialog-btn", "Approve & run in auto mode");
				approveAuto.title = "Run the plan with permission mode auto (unclassified actions judged by the model, blocks offered for override)";
				approveAuto.addEventListener("click", () => finish("approveAuto"));
				const approveBypass = el("button", "dialog-btn", "Approve & bypass permissions");
				approveBypass.title = "Run the plan fully automatically (permission mode bypass)";
				approveBypass.addEventListener("click", () => finish("approveBypass"));
				const stay = el("button", "dialog-btn", "Stay in plan mode");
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
				const buttons = el("div", "dialog-buttons");
				const ok = el("button", "dialog-btn dialog-btn-primary", "OK");
				const submit = () => finish((input as HTMLInputElement).value || undefined);
				ok.addEventListener("click", submit);
				const cancel = el("button", "dialog-btn", "Cancel");
				cancel.addEventListener("click", () => finish(undefined));
				buttons.append(ok, cancel);
				box.append(input, buttons);
				input.addEventListener("keydown", (e) => {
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
