/**
 * Markdown rendering for assistant messages: marked + DOMPurify, both
 * framework-free. All model output is untrusted — never inject without
 * sanitizing.
 */

import DOMPurify from "dompurify";
import { onLocaleChange, t } from "../../shared/i18n/index.ts";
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

/**
 * Where a transcript's *relative* paths are read from. A snippet usually repeats
 * a path the agent just used inside the session's folder, so that folder is the
 * only sensible base — injected by the host instead of imported, because
 * markdown.ts is also bundled by harnesses that have no store.
 */
let baseDir: (() => string | undefined) | null = null;

export function setCodeBaseDir(fn: () => string | undefined): void {
	baseDir = fn;
}

let homeDir: Promise<string | undefined> | null = null;

/** Resolve a snippet's text to the absolute path it names, or null when the text
 *  is prose rather than a path. Deliberately conservative: a wrong guess draws a
 *  Save-as button over a sentence. */
function snippetPath(text: string): string | null {
	const raw = text.trim().replace(/^[`"'<>]+|[`"'<>]+$/g, "");
	if (!raw || raw.length > 512 || /\s/.test(raw)) return null;
	// Brackets and commas mean "…see src/main.ts:42" or a list, not a filename.
	if (/[()[\]{},;]/.test(raw)) return null;
	if (!/\.[A-Za-z0-9]{1,12}$/.test(raw)) return null;
	if (raw.startsWith("/") || raw.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(raw)) return raw;
	// A bare name with an extension is a file in the session folder; anything
	// deeper must show its separators.
	const base = baseDir?.();
	return base ? `${base.replace(/[\\/]+$/, "")}/${raw.replace(/^\.\//, "")}` : null;
}

/** Snippet text → the existing file it names, or null. Existence is what makes
 *  the button honest, so it is checked once per path and cached: the transcript
 *  re-renders constantly and each render would otherwise hit the disk. */
const snippetFiles = new Map<string, Promise<string | null>>();

function existingFile(text: string): Promise<string | null> {
	const candidate = snippetPath(text);
	if (!candidate) return Promise.resolve(null);
	const cached = snippetFiles.get(candidate);
	if (cached) return cached;
	const pending = (async (): Promise<string | null> => {
		let full = candidate;
		if (candidate.startsWith("~")) {
			homeDir ??= window.pi?.homeDirectory?.().catch(() => undefined) ?? Promise.resolve(undefined);
			const home = await homeDir;
			if (home) full = `${home}${candidate.slice(1)}`;
		}
		// Harnesses (and any host built before this bridge method existed) have no
		// bridge here; a snippet is then just a snippet.
		const fileExists = window.pi?.fileExists;
		if (typeof fileExists !== "function") return null;
		try {
			return (await fileExists(full)) ? full : null;
		} catch {
			return null;
		}
	})();
	snippetFiles.set(candidate, pending);
	return pending;
}

/** "Save as…" on a snippet: the same copy-out the transcript's attachments get,
 *  with the label flashing in place so the control never moves. */
function saveSnippet(path: string, btn: HTMLButtonElement, idle: string): void {
	if (btn.dataset.busy === "1") return;
	btn.dataset.busy = "1";
	void window.pi.savePathAs(path).then(
		(res) => {
			delete btn.dataset.busy;
			// A dismissed dialog is a cancel — say nothing.
			if (res?.canceled) return;
			btn.textContent = t("chat.saved");
			setTimeout(() => {
				if (btn.isConnected) btn.textContent = idle;
			}, 1200);
		},
		() => {
			delete btn.dataset.busy;
			btn.textContent = t("md.saveFailed");
			setTimeout(() => {
				if (btn.isConnected) btn.textContent = idle;
			}, 1200);
		}
	);
}

/**
 * Post-process a container holding sanitized markdown: wrap every fenced code
 * block and give it a copy button (top right, revealed on hover). A block whose
 * whole body is a path gains a "Save as…" beside that Copy — the block is a
 * handle on the file, exactly like a sent attachment. Runs after DOMPurify on
 * purpose: the button markup is ours, never the model's. Idempotent, so repeated
 * re-renders of the same node are safe.
 */
export function enhanceCodeBlocks(root: HTMLElement): void {
	for (const pre of Array.from(root.querySelectorAll("pre"))) {
		if (pre.parentElement?.classList.contains("code-block")) continue;
		const wrap = document.createElement("div");
		wrap.className = "code-block";
		pre.replaceWith(wrap);
		wrap.append(pre);
		const actions = document.createElement("div");
		actions.className = "code-block-actions";
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "code-copy";
		btn.textContent = t("md.copy");
		btn.title = t("md.copyCode");
		btn.addEventListener("click", () => {
			// marked terminates the code text with a trailing newline; copying it
			// would paste a blank first line in most editors.
			const raw = pre.textContent ?? "";
			const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
			void copyText(text).then((ok) => {
				btn.textContent = ok ? t("md.copied") : t("md.copyFailed");
				setTimeout(() => {
					btn.textContent = t("md.copy");
				}, 1200);
			});
		});
		actions.append(btn);
		wrap.append(actions);
		// A path block earns its Save-as once the disk confirms the file, and the
		// button joins the same row (which grows leftwards from the corner).
		void existingFile(pre.textContent ?? "").then((file) => {
			if (!file || actions.querySelector(".code-save")) return;
			const save = document.createElement("button");
			save.type = "button";
			save.className = "code-copy code-save";
			save.textContent = t("chat.saveAs");
			save.title = t("md.saveCopyOf", { file });
			save.addEventListener("click", () => saveSnippet(file, save, t("chat.saveAs")));
			actions.append(save);
		});
	}
}

/**
 * Inline code snippets (`<code>` not inside a `<pre>`) get the same controls:
 * one floating group that appears next to whichever snippet is hovered (a
 * per-snippet button would break the text flow). "Copy" is always there; a
 * snippet that names a real file also gets "Save as…", because a path in the
 * transcript is a handle on the file it names. Installed once at app init;
 * delegates via a document-level mouseover, so per-token re-renders of the chat
 * need no wiring.
 *
 * The group floats just above the snippet, so leaving the snippet for it
 * crosses a few px of surrounding text — a plain "hide on leave" timer dropped
 * the buttons mid-move. Hiding therefore hit-tests the pointer against a keep
 * region (snippet and group, each padded) and only starts the timer outside it.
 */
export function installInlineCodeCopy(): void {
	const float = document.createElement("div");
	float.className = "code-float";
	float.hidden = true;
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = "code-copy-inline";
	btn.textContent = t("md.copy");
	btn.title = t("md.copyCode");
	const save = document.createElement("button");
	save.type = "button";
	save.className = "code-copy-inline code-save";
	save.textContent = t("chat.saveAs");
	save.hidden = true;
	float.append(btn, save);
	// Built once for the whole document, so a language switch re-labels it.
	onLocaleChange(() => {
		btn.textContent = t("md.copy");
		btn.title = t("md.copyCode");
		save.textContent = t("chat.saveAs");
	});
	document.body.append(float);
	let target: HTMLElement | null = null;
	let file: string | null = null;
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	/** Hover-intent tolerance. The snippet gets a couple of px of slack (it
	 *  re-shows the group on every mouseover anyway), the group more, so a slow
	 *  diagonal move off the snippet and onto it never starts the hide timer —
	 *  together they also cover the 2px seam between them. */
	const SNIPPET_PAD = 2;
	const BUTTON_PAD = 6;
	const within = (r: DOMRect, x: number, y: number, pad: number): boolean =>
		x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
	const inKeepRegion = (x: number, y: number): boolean => {
		if (float.hidden || !target) return false;
		return within(target.getBoundingClientRect(), x, y, SNIPPET_PAD) || within(float.getBoundingClientRect(), x, y, BUTTON_PAD);
	};
	const hide = (e?: MouseEvent): void => {
		clearTimeout(hideTimer);
		if (e && inKeepRegion(e.clientX, e.clientY)) return;
		hideTimer = setTimeout(() => {
			float.hidden = true;
			target = null;
			file = null;
		}, 120);
	};
	/** Anchor the group to the snippet's right edge. Runs again when the Save-as
	 *  button arrives, because the group just got wider. */
	const place = (): void => {
		if (!target) return;
		const r = target.getBoundingClientRect();
		float.hidden = false; // unhide first: offsetWidth/Height are 0 while hidden
		float.style.left = "0px"; // measure at full width, never squeezed by its anchor
		float.style.left = `${Math.max(4, Math.min(window.innerWidth - float.offsetWidth - 4, r.right - float.offsetWidth))}px`;
		// Above the snippet when there is room (the usual case); a snippet
		// hugging the window's top edge puts the group below it instead, so it
		// never lands off-screen and out of reach.
		const above = r.top - float.offsetHeight - 2; // 2px gap
		float.style.top = `${above >= 4 ? above : r.bottom + 2}px`;
	};
	const show = (code: HTMLElement): void => {
		clearTimeout(hideTimer);
		const changed = target !== code;
		target = code;
		if (changed) {
			btn.textContent = "Copy";
			// Until the disk answers, the snippet is just a snippet.
			save.hidden = true;
			file = null;
		}
		place();
		if (!changed) return;
		const mine = code;
		void existingFile(code.textContent ?? "").then((path) => {
			// The pointer may have moved on, and a stale path would save the
			// wrong file — the group is shared, so it must only ever describe
			// the snippet under it right now.
			if (target !== mine || !path) return;
			file = path;
			save.hidden = false;
			save.title = `Save a copy of ${path}`;
			place();
		});
	};
	document.addEventListener("mouseover", (e) => {
		const el = e.target as HTMLElement | null;
		if (el && float.contains(el)) {
			clearTimeout(hideTimer);
			return;
		}
		const code = el?.closest?.(".md code, .msg-notice code");
		// Only true inline snippets: fenced blocks have their own buttons.
		if (code instanceof HTMLElement && !code.closest("pre")) show(code);
		else if (!float.hidden) hide(e);
	});
	float.addEventListener("mouseleave", (e) => hide(e));
	btn.addEventListener("click", () => {
		if (!target) return;
		const text = target.textContent ?? "";
		void copyText(text).then((ok) => {
			btn.textContent = ok ? t("md.copied") : t("md.copyFailed");
			setTimeout(() => {
				btn.textContent = t("md.copy");
			}, 1200);
		});
	});
	save.addEventListener("click", () => {
		if (!file) return;
		saveSnippet(file, save, t("chat.saveAs"));
	});
}

/** Inline rendering for one-line previews (sidebar, notices). */
export function escapeHtml(text: string): string {
	const div = document.createElement("div");
	div.textContent = text;
	return div.innerHTML;
}
