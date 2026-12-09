/**
 * Markdown rendering for assistant messages: marked + DOMPurify, both
 * framework-free. All model output is untrusted — never inject without
 * sanitizing.
 */

import DOMPurify from "dompurify";
import { marked } from "marked";

marked.setOptions({ gfm: true, breaks: false });

export function renderMarkdownToHtml(text: string): string {
	const html = marked.parse(text, { async: false });
	return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

/** Clipboard write with a selection-based fallback: the async Clipboard API
 *  can reject for an unfocused document, so keep execCommand as the safety
 *  net instead of surfacing a failure. */
async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.append(ta);
		ta.select();
		const ok = document.execCommand("copy");
		ta.remove();
		return ok;
	}
}

/** The code host a node sits in: the enclosing `<pre>` (fenced block, bash
 *  output, ASCII frame) or else the enclosing inline `<code>` snippet. */
function codeHostOf(node: Node | null): Element | null {
	const el = node instanceof Element ? node : (node?.parentElement ?? null);
	return el?.closest("pre") ?? el?.closest("code") ?? null;
}

/** A selection that stays inside ONE snippet/code block copies as **plain
 *  text only** — the code's look is not what a reader selecting it asked for,
 *  and Chromium's default copy ships a `<pre>`/`<code>` html flavor that
 *  arrives as styled markup in the paste target. A selection that reaches
 *  past the code host (prose, several blocks) keeps the default rich copy, and
 *  so does anything not code at all. Ranges are normalized, so a backwards
 *  selection is fine; the copy buttons are unaffected (they never dispatch a
 *  `copy` event). */
export function installSelectionCopy(): void {
	document.addEventListener("copy", (e) => {
		const selection = document.getSelection();
		if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
		const range = selection.getRangeAt(0);
		const host = codeHostOf(range.startContainer);
		if (!host || host !== codeHostOf(range.endContainer)) return;
		const text = selection.toString();
		// `clipboardData` is null when the copy is driven programmatically with
		// no reachable clipboard — leave the default alone rather than throwing.
		if (!text || !e.clipboardData) return;
		e.preventDefault();
		e.clipboardData.setData("text/plain", text);
	});
}

/** Post-process a container holding sanitized markdown: wrap every fenced code
 *  block and give it a copy button (top right, revealed on hover). Runs after
 *  DOMPurify on purpose — the button markup is ours, never the model's.
 *  Idempotent, so repeated re-renders of the same node are safe. */
export function enhanceCodeBlocks(root: HTMLElement): void {
	for (const pre of Array.from(root.querySelectorAll("pre"))) {
		if (pre.parentElement?.classList.contains("code-block")) continue;
		const wrap = document.createElement("div");
		wrap.className = "code-block";
		pre.replaceWith(wrap);
		wrap.append(pre);
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "code-copy";
		btn.textContent = "Copy";
		btn.title = "Copy code";
		btn.addEventListener("click", () => {
			// marked terminates the code text with a trailing newline; copying it
			// would paste a blank first line in most editors.
			const raw = pre.textContent ?? "";
			const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
			void copyText(text).then((ok) => {
				btn.textContent = ok ? "Copied" : "Copy failed";
				setTimeout(() => {
					btn.textContent = "Copy";
				}, 1200);
			});
		});
		wrap.append(btn);
	}
}

/**
 * Inline code snippets (`<code>` not inside a `<pre>`) get a copy button too:
 * a single floating button that appears next to whichever snippet is hovered
 * (a per-snippet button would break the text flow). Installed once at app
 * init; delegates via a document-level mouseover, so per-token re-renders of
 * the chat need no wiring.
 *
 * The button floats just above the snippet, so leaving the snippet for the
 * button crosses a few px of surrounding text — a plain "hide on leave" timer
 * dropped the button mid-move. Hiding therefore hit-tests the pointer against
 * a keep region (the snippet and the button, each padded) and only starts the
 * timer outside it.
 */
export function installInlineCodeCopy(): void {
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = "code-copy-inline";
	btn.textContent = "Copy";
	btn.title = "Copy code";
	btn.hidden = true;
	document.body.append(btn);
	let target: HTMLElement | null = null;
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	/** Hover-intent tolerance. The snippet gets a couple of px of slack (it
	 *  re-shows the button on every mouseover anyway), the button more, so a
	 *  slow diagonal move off the snippet and onto the button never starts the
	 *  hide timer — together they also cover the 2px seam between them. */
	const SNIPPET_PAD = 2;
	const BUTTON_PAD = 6;
	const within = (r: DOMRect, x: number, y: number, pad: number): boolean =>
		x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
	const inKeepRegion = (x: number, y: number): boolean => {
		if (btn.hidden || !target) return false;
		return within(target.getBoundingClientRect(), x, y, SNIPPET_PAD) || within(btn.getBoundingClientRect(), x, y, BUTTON_PAD);
	};
	const hide = (e?: MouseEvent): void => {
		clearTimeout(hideTimer);
		if (e && inKeepRegion(e.clientX, e.clientY)) return;
		hideTimer = setTimeout(() => {
			btn.hidden = true;
			target = null;
		}, 120);
	};
	const show = (code: HTMLElement): void => {
		clearTimeout(hideTimer);
		if (target !== code) {
			target = code;
			btn.textContent = "Copy";
		}
		const r = code.getBoundingClientRect();
		btn.hidden = false; // unhide first: offsetWidth/Height are 0 while hidden
		btn.style.left = `${Math.max(4, Math.min(window.innerWidth - btn.offsetWidth - 4, r.right - btn.offsetWidth))}px`;
		// Above the snippet when there is room (the usual case); a snippet
		// hugging the window's top edge puts the button below it instead, so it
		// never lands off-screen and out of reach.
		const above = r.top - btn.offsetHeight - 2; // 2px gap
		btn.style.top = `${above >= 4 ? above : r.bottom + 2}px`;
	};
	document.addEventListener("mouseover", (e) => {
		const el = e.target as HTMLElement | null;
		if (el === btn) {
			clearTimeout(hideTimer);
			return;
		}
		const code = el?.closest?.(".md code, .msg-notice code");
		// Only true inline snippets: fenced blocks have their own button.
		if (code instanceof HTMLElement && !code.closest("pre")) show(code);
		else if (!btn.hidden) hide(e);
	});
	btn.addEventListener("mouseleave", (e) => hide(e));
	btn.addEventListener("click", () => {
		if (!target) return;
		const text = target.textContent ?? "";
		void copyText(text).then((ok) => {
			btn.textContent = ok ? "Copied" : "Copy failed";
			setTimeout(() => {
				btn.textContent = "Copy";
			}, 1200);
		});
	});
}

/** Inline rendering for one-line previews (sidebar, notices). */
export function escapeHtml(text: string): string {
	const div = document.createElement("div");
	div.textContent = text;
	return div.innerHTML;
}
