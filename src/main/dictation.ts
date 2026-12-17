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
import { spawn, type ChildProcess } from "node:child_process";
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

function localeArg(): string {
	return process.env.ROAM_STT_LOCALE || app.getLocale() || "en-US";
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

	constructor(private readonly push: (event: DictationEventDTO) => void) {}

	// -- capability ---------------------------------------------------------

	async status(): Promise<DictationStatusDTO> {
		if (FAKE_WORDS.length) {
			return FAKE_FAIL
				? { available: false, reason: FAKE_FAIL as DictationUnavailableReason, message: "simulated failure" }
				: { available: true, locale: localeArg(), onDevice: true, busy: this.busy() };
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
		this.probe = { at: Date.now(), status: result };
		if (!result.available && result.reason === "usage-description") this.aborted = "usage-description";
		return { ...result, busy: this.busy() };
	}

	private async runProbe(bin: string): Promise<DictationStatusDTO> {
		return new Promise((resolve) => {
			const { command, args } = helperCommand(bin, [
				process.platform === "win32" ? "-Probe" : "--probe",
				process.platform === "win32" ? "-Locale" : "--locale",
				localeArg(),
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
							message: `no speech model for ${probe.locale ?? localeArg()}`,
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
		const { command, args } = helperCommand(bin, [
			process.platform === "win32" ? "-Locale" : "--locale",
			locale ?? localeArg(),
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
export function attachDictation(): Dictation {
	return new Dictation((event) => {
		for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.push.dictationEvent, event);
	});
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