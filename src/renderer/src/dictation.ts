/**
 * Dictation surface — the mic button and the listening row.
 *
 * One contract everywhere a person types a sentence: tap to listen, words land
 * dimmed while they are only *heard*, `⏎` stops and keeps them (it never
 * sends), `esc` throws the recording away. Only the commit target differs, so
 * that is the single thing a caller supplies — the composer commits at the
 * caret, a dialog field at its own caret.
 *
 * The recognizer is the OS one, reached through the main process (see
 * `src/main/dictation.ts`); this module never knows which engine it is talking
 * to, and every word it shows came from a recognizer that actually listened.
 */

import { t } from "../../shared/i18n/index.ts";
import type { DictationEventDTO, DictationStatusDTO } from "../../shared/ipc-types.ts";
import { notify } from "./dialogs.ts";
import { icon } from "./icons.ts";

export interface DictationTarget {
	/** Put the settled transcript in the user's text, at the caret. */
	commit(text: string): void;
	/** The verb for the tooltip: "Dictate" or "Dictate the answer". */
	label?: string | (() => string);
	/** Draw the listening row (a full-width box) or leave it to the field. */
	row?: boolean;
	/**
	 * Words as they arrive, for a box with no room for the row: the field itself
	 * is where a take should be readable while it is still being recognized.
	 * Called with the running text, and with "" when the take ends.
	 */
	onLive?: (text: string) => void;
}

type Phase = "idle" | "listening" | "transcribing" | "denied" | "blocked";

/**
 * One probe for the whole app. The microphone is one device, so its capability
 * is one fact — asking per box would paint "you can't dictate" on the second
 * one for no reason.
 */
let probe: Promise<DictationStatusDTO> | null = null;
export function dictationStatus(): Promise<DictationStatusDTO> {
	if (!probe) {
		// A bridge without dictation (an older preload, a test stub) is simply a
		// machine that cannot dictate — never a thrown renderer.
		const ask = window.pi?.dictationStatus;
		probe =
			typeof ask === "function"
				? ask.call(window.pi).catch((): DictationStatusDTO => ({ available: false, reason: "no-engine" }))
				: Promise.resolve({ available: false, reason: "no-engine" } as DictationStatusDTO);
	}
	return probe;
}
export function forgetDictationStatus(): void {
	probe = null;
}

/** Events are pushed app-wide; the owner token is what routes them to one box. */
const live = new Map<string, DictationControl>();
let wired = false;
let seq = 0;
function wire(): void {
	if (wired) return;
	wired = true;
	window.pi.onDictationEvent?.((event: DictationEventDTO) => live.get(event.owner)?.receive(event));
}

/** Files a finished dictation into a field at its caret, space-padded so it
 *  never glues itself to a word on either side. Shared by every field that can
 *  listen (composer box, dialog input, dialog editor). */
export function commitAtCaret(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
	const value = field.value;
	const start = field.selectionStart ?? value.length;
	const end = field.selectionEnd ?? start;
	const before = value.slice(0, start);
	const after = value.slice(end);
	const lead = before && !/\s$/.test(before) ? " " : "";
	const trail = after && !/^\s/.test(after) ? " " : "";
	field.value = `${before}${lead}${text}${trail}${after}`;
	const caret = before.length + lead.length + text.length + trail.length;
	field.setSelectionRange(caret, caret);
	field.focus();
}

export class DictationControl {
	readonly mic: HTMLButtonElement;
	readonly row: HTMLDivElement;
	private readonly owner = `dictate-${++seq}`;
	private readonly words: HTMLSpanElement;
	private readonly clock: HTMLSpanElement;
	private readonly wave: HTMLSpanElement;
	private phase: Phase = "idle";
	private text = "";
	private startedAt = 0;
	private ticker: number | null = null;
	/** The two take buttons keep their labels so a language switch can redo them. */
	private readonly keepButton: HTMLButtonElement;
	private readonly dropButton: HTMLButtonElement;
	/** A field that has no room for the row still needs to say it is listening. */
	private readonly wantsRow: boolean;

	constructor(private readonly target: DictationTarget) {
		wire();
		const label = this.labelText();

		this.mic = document.createElement("button");
		this.mic.type = "button";
		this.mic.className = "dictate-mic";
		this.mic.title = `${label} (⌘⇧D)`;
		this.mic.setAttribute("aria-label", label);
		this.mic.setAttribute("aria-pressed", "false");
		// The owner is on the element as well as in the closure: a harness (and a
		// person debugging a session) can see which take this mic is listening for.
		this.mic.dataset.owner = this.owner;
		this.mic.append(icon("mic"));
		// While the recognizer settles the last words the glyph becomes a spinner —
		// the same refresh mark the rest of the app uses for "work in flight".
		const micSpin = document.createElement("span");
		micSpin.className = "dictate-mic-spin";
		micSpin.append(icon("refresh", "sm", "spin"));
		this.mic.append(micSpin);
		// Clicking the mic must not take the caret out of the box: the transcript is
		// about to be inserted where the person was typing.
		this.mic.addEventListener("mousedown", (e) => e.preventDefault());
		this.mic.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.toggle();
		});

		this.wantsRow = target.row !== false;

		this.wave = document.createElement("span");
		this.wave.className = "dictate-wave";
		for (let i = 0; i < 5; i++) this.wave.append(document.createElement("i"));

		this.words = document.createElement("span");
		this.words.className = "dictate-words";
		this.words.setAttribute("aria-live", "polite");

		this.clock = document.createElement("span");
		this.clock.className = "dictate-time";
		this.clock.textContent = "0:00";

		const keep = document.createElement("button");
		keep.type = "button";
		keep.className = "dictate-act";
		keep.title = t("dict.keepTip");
		keep.setAttribute("aria-label", t("dict.keep"));
		this.keepButton = keep;
		keep.append(icon("check"));
		keep.addEventListener("click", (e) => {
			e.preventDefault();
			this.stop();
		});

		const drop = document.createElement("button");
		drop.type = "button";
		drop.className = "dictate-act dictate-drop";
		drop.title = t("dict.discardTip");
		drop.setAttribute("aria-label", t("dict.discard"));
		this.dropButton = drop;
		drop.append(icon("x"));
		drop.addEventListener("click", (e) => {
			e.preventDefault();
			this.cancel();
		});

		const spin = document.createElement("span");
		spin.className = "dictate-spin";
		spin.append(icon("refresh", "sm", "spin"));

		const dot = document.createElement("span");
		dot.className = "dictate-dot";

		this.row = document.createElement("div");
		this.row.className = "dictate-row";
		this.row.append(dot, this.wave, spin, this.words, this.clock, keep, drop);
		this.row.addEventListener("mousedown", (e) => e.preventDefault());

		// One writer for the mic's state: a resting mic painted only half-way (a
		// row that says idle over a button with no dataset state) is what a stylesheet
		// keyed on `data-state` cannot colour.
		this.setPhase("idle");

		live.set(this.owner, this);
		void this.refresh();
	}

	/** Is this box dictating, settling, or quiet? */
	get state(): Phase {
		return this.phase;
	}

	/**
	 * The verb this box's mic offers — a function when the owner's wording is a
	 * translation, so a live language switch reads the current language rather
	 * than the one the control was built in.
	 */
	private labelText(): string {
		const label = this.target.label;
		return (typeof label === "function" ? label() : label) ?? t("dict.dictate");
	}

	/** Re-label the mic and the two take buttons after a live language switch. */
	relabel(): void {
		this.keepButton.title = t("dict.keepTip");
		this.keepButton.setAttribute("aria-label", t("dict.keep"));
		this.dropButton.title = t("dict.discardTip");
		this.dropButton.setAttribute("aria-label", t("dict.discard"));
		this.setPhase(this.phase);
	}

	async refresh(): Promise<DictationStatusDTO> {
		const status = await dictationStatus();
		this.applyStatus(status);
		return status;
	}

	private applyStatus(status: DictationStatusDTO): void {
		if (status.available) {
			this.mic.hidden = false;
			if (this.phase === "denied" || this.phase === "blocked") this.setPhase("idle");
			return;
		}
		if (status.reason === "denied" || status.reason === "usage-description") {
			// The two reasons that are about *this app*, not this machine: a permission
			// macOS is holding, and a build that never told macOS why it wants the
			// microphone. Both keep the button — hiding it is how a feature disappears
			// from the app and looks like it was never built.
			const build = status.reason === "usage-description";
			this.mic.hidden = false;
			this.mic.dataset.state = build ? "blocked" : "denied";
			this.mic.title = build
				? t("dict.buildTip", { message: status.message ?? t("dict.noUsage") })
				: t("dict.deniedTip", { message: status.message ?? t("dict.denied") });
			this.phase = build ? "blocked" : "denied";
			return;
		}
		// No engine and no model: nothing the person can click.
		this.mic.hidden = true;
		if (this.phase === "denied" || this.phase === "blocked") this.setPhase("idle");
	}

	toggle(): void {
		if (this.phase === "denied") {
			void window.pi.openDictationSettings("microphone");
			return;
		}
		if (this.phase === "blocked") {
			// System Settings cannot fix a missing usage string, so the click asks
			// again instead — the build may have just been replaced — and says why.
			forgetDictationStatus();
			void this.refresh().then((status) => {
				if (!status.available && status.message) notify(status.message, "error");
			});
			return;
		}
		if (this.phase === "transcribing") return;
		if (this.phase === "listening") this.stop();
		else void this.start();
	}

	private async start(): Promise<void> {
		// Light the mic on the click: the probe and the spawn together take a beat
		// and a silent button reads as a dead one.
		this.setPhase("listening");
		this.text = "";
		this.words.textContent = "";
		const status = await window.pi.dictationStart(this.owner);
		if (!status.available) {
			this.setPhase("idle");
			this.applyStatus(status);
			if (status.message) notify(status.message, "error");
		}
	}

	stop(): void {
		if (this.phase !== "listening") return;
		this.setPhase("transcribing");
		void window.pi.dictationStop(this.owner);
	}

	cancel(): void {
		if (this.phase === "idle" || this.phase === "denied") return;
		this.setPhase("idle");
		this.text = "";
		void window.pi.dictationCancel(this.owner);
	}

	/**
	 * Keys the surface should offer to dictation before its own meaning.
	 * Returns true when the key was consumed — a recording's `⏎` must never fall
	 * through to "send".
	 */
	handleKeydown(e: KeyboardEvent): boolean {
		const mod = e.metaKey || e.ctrlKey;
		if (mod && e.shiftKey && (e.key === "d" || e.key === "D")) {
			e.preventDefault();
			this.toggle();
			return true;
		}
		if (this.phase !== "listening" && this.phase !== "transcribing") return false;
		if (e.key === "Escape") {
			e.preventDefault();
			this.cancel();
			return true;
		}
		if (e.key === "Enter" && !e.shiftKey && !mod && !e.altKey) {
			e.preventDefault();
			// The row holds a recording, not a draft. ⏎ ends the recording and keeps
			// the words; sending them stays a second, deliberate ⏎.
			if (this.phase === "listening") this.stop();
			return true;
		}
		return false;
	}

	/** Main-process push: the only source of words. */
	receive(event: DictationEventDTO): void {
		if (event.phase === "listening") {
			if (this.phase !== "listening") this.setPhase("listening");
			if (event.level !== undefined) {
				this.row.style.setProperty("--lvl", Math.max(0.06, Math.min(1, event.level)).toFixed(3));
			}
			if (event.text) this.text = event.text;
			this.paintWords();
			return;
		}
		if (event.phase === "transcribing") {
			this.setPhase("transcribing");
			if (event.text) this.text = event.text;
			this.paintWords();
			return;
		}
		// idle: the session is over. Any text is final and belongs to the draft;
		// no text means it was discarded or the recognizer failed.
		const text = event.text || this.text;
		this.setPhase("idle");
		this.text = "";
		this.words.textContent = "";
		this.target.onLive?.("");
		if (event.error) {
			if (event.error.code === "usage-description" || event.error.code.startsWith("speech-")) {
				forgetDictationStatus();
				void this.refresh();
			}
			notify(event.error.message, "error");
			return;
		}
		if (text.trim()) this.target.commit(text.trim());
	}

	dispose(): void {
		live.delete(this.owner);
		this.stopClock();
		if (this.phase === "listening" || this.phase === "transcribing") void window.pi.dictationCancel(this.owner);
	}

	private setPhase(phase: Phase): void {
		this.phase = phase;
		this.mic.dataset.state = phase;
		this.mic.setAttribute("aria-pressed", phase === "listening" ? "true" : "false");
		// denied/blocked carry the reason in their tooltip (applyStatus writes it);
		// every other state names the action the button offers.
		if (phase !== "denied" && phase !== "blocked") {
			this.mic.title =
				phase === "listening" ? t("dict.stopTip") : `${this.labelText()} (⌘⇧D)`;
		}
		this.row.dataset.state = phase;
		this.row.hidden = !this.wantsRow || phase === "idle" || phase === "denied" || phase === "blocked";
		if (phase === "listening") this.startClock();
		else this.stopClock();
	}

	private paintWords(): void {
		this.words.textContent = this.text;
		// The row keeps only the newest words in view; the transcript lands whole.
		this.words.scrollTop = this.words.scrollHeight;
		this.target.onLive?.(this.text);
	}

	private startClock(): void {
		if (this.ticker !== null) return;
		this.startedAt = Date.now();
		this.ticker = window.setInterval(() => {
			const seconds = Math.floor((Date.now() - this.startedAt) / 1000);
			this.clock.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
		}, 250);
	}

	private stopClock(): void {
		if (this.ticker !== null) window.clearInterval(this.ticker);
		this.ticker = null;
		this.clock.textContent = "0:00";
		this.row.style.setProperty("--lvl", "0");
	}
}