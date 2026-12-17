/**
 * Dictation — the composer's mic, backed by the OS recognizer.
 *
 * The recognizer is never ours. macOS ships Speech.framework, Windows ships
 * System.Speech; both are on-device, offline and already installed, and both are
 * unreachable from JavaScript. So the engine is a **child process**
 * (`native/dictation/`), spoken to over NDJSON on stdout with `stop` / `cancel`
 * on stdin. That shape buys three things a native addon would not:
 *
 *  - no ABI, no rebuild-on-electron-upgrade, no node-gyp;
 *  - the permission prompts are raised by a process that can be killed;
 *  - a hung or crashed recognizer cannot take the app with it — the parent sees
 *    an exit and paints "the mic stopped", which is the truth.
 *
 * One session at a time, app-wide: there is one microphone, so a second click
 * anywhere moves it and the first owner is told to go idle.
 */

import { app, BrowserWindow, shell } from "electron";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	IPC,
	type DictationEventDTO,
	type DictationStatusDTO,
	type DictationUnavailableReason,
} from "../shared/ipc-types.ts";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.join(ROOT, "bin");

/**
 * Test seam. A real recognizer needs a human voice in a room, which makes the UI
 * contract (interim words, stop-and-keep, discard) untestable. Setting
 * `ROAM_STT_FAKE="one|two|three"` swaps the child process for a scripted one
 * that speaks the same events on a timer — the renderer cannot tell.
 */
const FAKE_WORDS = (process.env.ROAM_STT_FAKE ?? "").split("|").filter(Boolean);
const FAKE_FAIL = process.env.ROAM_STT_FAKE_FAIL ?? "";

interface ActiveSession {
	owner: string;
	child: ChildProcess | null;
	phase: "listening" | "transcribing";
	text: string;
	/** Fake-engine timings, cleared on stop. */
	timers: NodeJS.Timeout[];
	/** Set once we settled, so a late `final` cannot resurrect it. */
	settled: boolean;
}

const MAC_DICTATION_PREFS = "com.apple.speech.recognition.AppleSpeechRecognition.prefs";

/** `zh_CN` / `en_US` → `zh-CN` / `en-US`: Apple's prefs spell the region the other way round. */
function bcp47(id: string): string {
	return id.trim().replace(/_/g, "-");
}

function readMacPref(key: string): string | null {
	if (process.platform !== "darwin") return null;
	try {
		// `defaults` rather than the plist file: cfprefsd may not have flushed it.
		return execFileSync("/usr/bin/defaults", ["read", MAC_DICTATION_PREFS, key], { encoding: "utf8", timeout: 1500 }).trim();
	} catch {
		return null;
	}
}

/**
 * The languages macOS itself is set up to dictate in, preferred first.
 *
 * System Settings → Keyboard → Dictation → Languages writes
 * `DictationIMPreferredLanguageIdentifiers`, and the language dictation is in
 * right now is `DictationIMLocaleIdentifier`. It is the only place on the
 * machine that answers "what language does this person speak into a mic", which
 * is exactly the question the recognizer needs answered.
 */
export function macDictationLanguages(read: (key: string) => string | null = readMacPref): string[] {
	// An array comes back as `(\n    zh_CN,\n    en_US\n)`, a scalar bare.
	const parse = (raw: string | null): string[] => (raw ?? "").match(/[A-Za-z]{2,3}[-_][A-Za-z0-9]{2,8}/g) ?? [];
	const langs: string[] = [];
	for (const id of [...parse(read("DictationIMPreferredLanguageIdentifiers")), ...parse(read("DictationIMLocaleIdentifier"))]) {
		const tag = bcp47(id);
		if (!langs.includes(tag)) langs.push(tag);
	}
	return langs;
}

let systemLocaleCache: { at: number; locale: string } | null = null;

/** The OS's first dictation language; a Settings change is picked up within a minute. */
function systemDictationLocale(): string {
	if (process.platform !== "darwin") return "";
	if (!systemLocaleCache || Date.now() - systemLocaleCache.at > 60_000) {
		systemLocaleCache = { at: Date.now(), locale: macDictationLanguages()[0] ?? "" };
	}
	return systemLocaleCache.locale;
}

/**
 * SFSpeechRecognizer/System.Speech locale for this take — why Chinese dictation
 * worked on Windows and not on macOS.
 *
 * Windows hands the job to the single recognizer the machine installed, so a
 * Chinese language pack means Chinese speech whatever locale is asked for.
 * macOS has ~60 recognizers and refuses none of them: `app.getLocale()` on a Mac
 * set to "English (China)" answers `en-CN`, which is in no recognizer list at
 * all, and the recognizer quietly listened in English — Chinese speech came back
 * as English word salad. So the language is asked for where it is known, in
 * order: an explicit override, the language picked in Settings, the dictation
 * language the OS is set up for, then the app locale. The helper maps whatever
 * this answers onto a recognizer it actually has (`resolveLocale` in
 * native/dictation/swift/main.swift).
 */
function localeArg(picked?: string): string {
	const override = (process.env.ROAM_STT_LOCALE ?? "").trim();
	if (override) return bcp47(override);
	const chosen = (picked ?? "").trim();
	if (chosen && chosen !== "auto") return bcp47(chosen);
	return bcp47(systemDictationLocale() || app.getLocale() || "en-US");
}

/**
 * Cap on how many languages one take may be probed in. Each candidate costs a
 * probe over the first seconds of speech, so a machine set up for five languages
 * would make the first word late; four covers "the languages I actually speak"
 * without ever being felt.
 */
const MAX_LOCALES = 4;

/**
 * Every language this take may be spoken in, most likely first.
 *
 * A recognizer handed the wrong language does not fail — it returns
 * phonetically plausible nonsense ("Niihau was she drunk Gordon woman" for
 * Mandarin), which is exactly how Chinese dictation "worked" on Windows (one
 * installed pack, so no choice to get wrong) and produced English word salad on
 * macOS (sixty recognizers, none of them refused). So the take is not guessed
 * once: the helper is handed the languages this machine is set up for and
 * probes the audio in each (`--locales`), then listens in the one that heard
 * words. The order is only a hint about which is most likely, and the first
 * entry is what `resolvedLocale()` reports.
 */
function localeCandidates(picked?: string): string[] {
	const override = (process.env.ROAM_STT_LOCALE ?? "").trim();
	if (override) return [bcp47(override)];
	const chosen = (picked ?? "").trim();
	// A pinned pick is an answer, not a hint: it is the only candidate.
	if (chosen && chosen !== "auto") return [bcp47(chosen)];
	const out: string[] = [];
	const add = (raw: string): void => {
		const tag = bcp47(raw);
		if (!tag || out.includes(tag)) return;
		out.push(tag);
	};
	// System Settings → Dictation → Languages is the person's own answer to
	// "what do I speak into a mic"; the system languages cover the rest of how
	// this Mac is used.
	for (const id of macDictationLanguages()) add(id);
	for (const id of preferredSystemLanguages()) add(id);
	add(app.getLocale() || "en-US");
	return out.slice(0, MAX_LOCALES);
}

/** What else this Mac is set to, newest Electron only. */
function preferredSystemLanguages(): string[] {
	const read = (app as unknown as { getPreferredSystemLanguages?: () => string[] }).getPreferredSystemLanguages;
	if (typeof read !== "function") return [];
	try {
		return read.call(app) ?? [];
	} catch {
		return [];
	}
}

/** Locales the OS recognizer knows, for the Settings picker: only the helper knows them. */
function parseHelperLocales(out: string): string[] {
	const ids: string[] = [];
	for (const line of out.split("\n")) {
		const text = line.replace(/^\uFEFF/, "").trim();
		if (!text) continue;
		try {
			const event = JSON.parse(text) as { type?: string; locales?: unknown };
			if (event.type !== "locales" || !Array.isArray(event.locales)) continue;
			for (const id of event.locales) if (typeof id === "string" && id) ids.push(id);
		} catch {
			/* a stray line is not a locale list */
		}
	}
	return ids;
}

function helperPath(): string | null {
	const name = process.platform === "win32" ? "roam-stt.ps1" : "roam-stt";
	const p = path.join(BIN_DIR, name);
	return existsSync(p) ? p : null;
}

// CreateProcessW cannot execute a .ps1 directly. Use inbox Windows PowerShell
// 5.1 (powershell.exe): the script relies on .NET Framework's System.Speech,
// which PowerShell 7 (pwsh) does not provide.
function helperCommand(bin: string, args: string[]): { command: string; args: string[] } {
	if (process.platform === "win32") {
		return {
			command: "powershell.exe",
			args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", bin, ...args],
		};
	}
	return { command: bin, args };
}

export class Dictation {
	private session: ActiveSession | null = null;
	private probe: { at: number; status: DictationStatusDTO } | null = null;
	/** A build without the speech usage string aborts every spawn; remember that
	 *  so the renderer hides the mic instead of offering a broken button. */
	private aborted: DictationUnavailableReason | null = null;

	constructor(
		private readonly push: (event: DictationEventDTO) => void,
		/** The dictation language picked in Settings, or `auto`. */
		private readonly pickedLocale: () => string | undefined = () => undefined,
	) {}

	/** The locale this take will listen in: Settings' pick, else the OS's own. */
	private locale(requested?: string): string {
		return localeArg(requested?.trim() || this.pickedLocale());
	}

	/**
	 * The languages the OS recognizer has, for the Settings picker. Only the
	 * helper can answer this (Speech.framework's list, System.Speech's installed
	 * packs), so it is spawned once per ask and cached by the caller.
	 */
	async locales(): Promise<string[]> {
		const bin = helperPath();
		if (!bin || (process.platform !== "darwin" && process.platform !== "win32")) return [];
		const { command, args } = helperCommand(bin, [process.platform === "win32" ? "-List" : "--list"]);
		return new Promise((resolve) => {
			const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
			let out = "";
			const timer = setTimeout(() => {
				child.kill();
				resolve([]);
			}, 5000);
			child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
			child.on("error", () => {
				clearTimeout(timer);
				resolve([]);
			});
			child.on("exit", () => {
				clearTimeout(timer);
				resolve(parseHelperLocales(out));
			});
		});
	}

	/** The locale a take would listen in right now — what Settings shows. */
	resolvedLocale(): string {
		return this.locale();
	}

	/** A new dictation language invalidates what the last probe learned about the old one. */
	refreshProbe(): void {
		this.probe = null;
		systemLocaleCache = null;
	}

	// -- capability ---------------------------------------------------------

	async status(): Promise<DictationStatusDTO> {
		const candidates = localeCandidates(this.pickedLocale());
		if (FAKE_WORDS.length) {
			return FAKE_FAIL
				? { available: false, reason: FAKE_FAIL as DictationUnavailableReason, message: "simulated failure" }
				: { available: true, locale: this.locale(), locales: candidates, onDevice: true, busy: this.busy() };
		}
		if (process.platform !== "darwin" && process.platform !== "win32") {
			return { available: false, reason: "unsupported-platform", message: "the OS has no speech recognizer here" };
		}
		if (this.aborted) return { available: false, reason: this.aborted, message: this.abortMessage() };
		const bin = helperPath();
		if (!bin) {
			return { available: false, reason: "no-engine", message: "the dictation helper is not built (run npm run build)" };
		}
		if (this.probe && Date.now() - this.probe.at < 5000) return { ...this.probe.status, busy: this.busy() };

		const result = await this.runProbe(bin);
		this.probe = { at: Date.now(), status: { ...result, locales: candidates } };
		if (!result.available && result.reason === "usage-description") this.aborted = "usage-description";
		return { ...result, busy: this.busy() };
	}

	private async runProbe(bin: string): Promise<DictationStatusDTO> {
		return new Promise((resolve) => {
			const { command, args } = helperCommand(bin, [
				process.platform === "win32" ? "-Probe" : "--probe",
				process.platform === "win32" ? "-Locale" : "--locale",
				this.locale(),
			]);
			const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			let err = "";
			let done = false;
			const finish = (status: DictationStatusDTO) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				try {
					child.kill();
				} catch {
					/* already gone */
				}
				resolve(status);
			};
			const timer = setTimeout(
				() => finish({ available: false, reason: "no-engine", message: "the dictation helper did not answer" }),
				4000,
			);
			child.stdout?.on("data", (chunk: Buffer) => {
				out += chunk.toString("utf8");
				const line = out.split("\n").find((l) => l.includes('"probe"'));
				if (!line) return;
				try {
					const probe = JSON.parse(line) as {
						speech?: string;
						mic?: string;
						locale?: string;
						supported?: boolean;
						onDevice?: boolean;
					};
					if (probe.supported === false) {
						finish({
							available: false,
							reason: "no-recognizer",
							message: `no speech model for ${probe.locale ?? this.locale()}`,
						});
						return;
					}
					if (probe.speech === "denied" || probe.speech === "restricted") {
						finish({ available: false, reason: "denied", message: "speech recognition is turned off for the app" });
						return;
					}
					if (probe.mic === "denied") {
						finish({ available: false, reason: "denied", message: "microphone access is turned off for the app" });
						return;
					}
					finish({ available: true, locale: probe.locale, onDevice: probe.onDevice });
				} catch {
					finish({ available: false, reason: "no-engine", message: "unreadable helper answer" });
				}
			});
			child.stderr?.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
			child.on("error", () =>
				finish({ available: false, reason: "no-engine", message: "the dictation helper could not start" }),
			);
			child.on("exit", (_code, signal) => {
				// A TCC abort is the one failure that looks like a crash: macOS kills the
				// process because the *responsible app*'s Info.plist has no
				// NSSpeechRecognitionUsageDescription. Naming it is what stops the next
				// hour going into "why did the mic vanish".
				if (signal === "SIGABRT" || /TCC|usage description/i.test(err)) {
					finish({ available: false, reason: "usage-description", message: this.abortMessage() });
					return;
				}
				finish({
					available: false,
					reason: "no-engine",
					message: err.trim().split("\n")[0] || "the dictation helper exited",
				});
			});
		});
	}

	private abortMessage(): string {
		return "this build does not declare speech recognition, so macOS will not let it listen";
	}

	private busy(): DictationStatusDTO["busy"] {
		return this.session ? { owner: this.session.owner } : null;
	}

	// -- session ------------------------------------------------------------

	async start(owner: string, locale?: string): Promise<DictationStatusDTO> {
		const status = await this.status();
		if (!status.available) return status;
		// One mic: the newest click wins and the previous owner is told to stop.
		if (this.session) this.stop(this.session.owner, { silent: true });

		const session: ActiveSession = { owner, child: null, phase: "listening", text: "", timers: [], settled: false };
		this.session = session;
		this.push({ owner, phase: "listening", text: "" });

		if (FAKE_WORDS.length) {
			this.startFake(session);
			return { ...status, busy: this.busy() };
		}
		const bin = helperPath();
		if (!bin) {
			this.session = null;
			return { available: false, reason: "no-engine" };
		}
		const candidates = localeCandidates(locale?.trim() || this.pickedLocale());
		const { command, args } = helperCommand(bin, [
			process.platform === "win32" ? "-Locales" : "--locales",
			candidates.join(","),
		]);
		const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
		session.child = child;

		let buffer = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) this.onLine(owner, line.replace(/^\uFEFF/, ""));
		});
		let err = "";
		child.stderr?.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
		child.on("error", () => this.fail(owner, "engine-failed", "the dictation helper could not start"));
		child.on("exit", (_code, signal) => {
			if (!this.session || this.session.owner !== owner) return;
			if (this.session.phase === "listening") {
				if (signal === "SIGABRT" || /TCC|usage description/i.test(err)) {
					this.aborted = "usage-description";
					this.fail(owner, "usage-description", this.abortMessage());
				} else {
					this.fail(owner, "engine-failed", err.trim().split("\n")[0] || "the microphone stopped");
				}
			}
			this.session = null;
		});
		return { ...status, busy: this.busy() };
	}

	private onLine(owner: string, line: string): void {
		const session = this.session;
		if (!session || session.owner !== owner) return;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return; /* a half line is not worth crashing over */
		}
		switch (event.type) {
			case "level": {
				if (session.phase !== "listening") return;
				this.push({ owner, phase: "listening", text: session.text, level: Number(event.rms) || 0 });
				return;
			}
			case "partial": {
				// Interim words: shown dimmed, never committed. The UI is what makes a
				// misheard word visibly not-yet-an-answer.
				session.text = String(event.text ?? "");
				if (session.phase === "listening") this.push({ owner, phase: "listening", text: session.text });
				return;
			}
			case "final": {
				this.settle(owner, String(event.text ?? ""));
				return;
			}
			case "error": {
				this.fail(owner, String(event.code ?? "engine-failed"), String(event.message ?? "dictation failed"));
				return;
			}
			case "end": {
				if (session.text) this.settle(owner, session.text);
				return;
			}
			default:
				return;
		}
	}

	/** Stop listening but keep the words: the child finalizes, then we settle. */
	stop(owner: string, opts?: { silent?: boolean }): void {
		const session = this.session;
		if (!session || session.owner !== owner) return;
		session.phase = "transcribing";
		this.clearTimers(session);
		if (session.child) {
			try {
				session.child.stdin?.write("stop\n");
			} catch {
				/* the child may already be gone; its exit settles us */
			}
			// A recognizer that never answers must not leave a spinner up forever.
			session.timers.push(setTimeout(() => this.settle(owner, session.text), 4000));
		} else if (FAKE_WORDS.length) {
			session.timers.push(setTimeout(() => this.settle(owner, session.text), 120));
			return;
		}
		this.push({ owner, phase: opts?.silent ? "idle" : "transcribing", text: opts?.silent ? "" : session.text });
	}

	/** Throw the recording away: nothing is committed, the draft is untouched. */
	cancel(owner: string): void {
		const session = this.session;
		if (!session || session.owner !== owner) return;
		this.clearTimers(session);
		const child = session.child;
		if (child) {
			try {
				child.stdin?.write("cancel\n");
			} catch {
				/* ignore */
			}
			setTimeout(() => child.kill(), 400);
		}
		this.session = null;
		this.push({ owner, phase: "idle", text: "" });
	}

	dispose(): void {
		const session = this.session;
		if (!session) return;
		this.clearTimers(session);
		session.child?.kill();
		this.session = null;
	}

	// -- internals ----------------------------------------------------------

	private settle(owner: string, text: string): void {
		const session = this.session;
		if (!session || session.owner !== owner || session.settled) return;
		session.settled = true;
		this.clearTimers(session);
		session.child?.kill();
		this.session = null;
		this.push({ owner, phase: "idle", text });
	}

	private fail(owner: string, code: string, message: string): void {
		const session = this.session;
		if (session && session.owner === owner && session.settled) return;
		this.clearTimers(session);
		session?.child?.kill();
		this.session = null;
		this.push({ owner, phase: "idle", text: "", error: { code, message } });
	}

	private clearTimers(session: ActiveSession | null): void {
		if (!session) return;
		for (const timer of session.timers) clearTimeout(timer);
		session.timers.length = 0;
	}

	/** Scripted recognizer for the UI test: same events, no microphone. */
	private startFake(session: ActiveSession): void {
		let index = 0;
		const tick = () => {
			if (this.session !== session || session.phase !== "listening") return;
			const word = FAKE_WORDS[index++];
			if (word === undefined) return;
			session.text = session.text ? `${session.text} ${word}` : word;
			this.push({ owner: session.owner, phase: "listening", text: session.text, level: 0.4 });
			session.timers.push(setTimeout(tick, 60));
		};
		session.timers.push(setTimeout(tick, 40));
	}
}

/** One service for the app: the mic is a single shared device. */
export function attachDictation(pickedLocale?: () => string | undefined): Dictation {
	return new Dictation((event) => {
		for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.dictationEvent, event);
	}, pickedLocale);
}

/** Deep-link the one System Settings pane that can fix a denial. */
export async function openDictationSettings(which: "microphone" | "speech"): Promise<void> {
	if (process.platform === "darwin") {
		const anchor = which === "microphone" ? "Privacy_Microphone" : "Privacy_SpeechRecognition";
		await shell.openExternal(`x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?${anchor}`);
		return;
	}
	if (process.platform === "win32") await shell.openExternal("ms-settings:privacy-microphone");
}