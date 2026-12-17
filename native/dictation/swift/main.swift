// roam-stt — the OS dictation engine behind Roam's mic.
//
// A child process rather than a native addon. The recognizer is the platform's
// (Speech.framework here, System.Speech on Windows), so this side owns no audio
// stack, no model files and no language packs — but it does own the two
// permissions, and a permission prompt belongs to the process that asks. Keeping
// that process separate is also what lets the desktop app ship one binary and
// kill the mic dead by killing the process.
//
// Contract: one JSON object per line on stdout. Commands come back on stdin as
// bare words (`stop` keeps the transcript, `cancel` throws it away), so the
// parent never has to signal a process it may already have lost track of.

import AVFoundation
import Foundation
import Speech

// MARK: - line protocol

let out = FileHandle.standardOutput

func emit(_ fields: [String: Any]) {
	var dict = fields
	dict["t"] = Date().timeIntervalSince1970
	guard let data = try? JSONSerialization.data(withJSONObject: dict),
		var line = String(data: data, encoding: .utf8)
	else { return }
	line += "\n"
	// One write per line: a partial that lands mid-JSON would make the parent's
	// parser drop the whole event, and a dropped `final` loses the user's words.
	out.write(Data(line.utf8))
}

func fail(_ code: String, _ message: String) -> Never {
	emit(["type": "error", "code": code, "message": message])
	emit(["type": "end"])
	exit(2)
}

// MARK: - arguments

var localeArg = "en-US"
var filePath: String?
var listOnly = false
var probeOnly = false
var selfTest = false
var allowCloud = true

var args = Array(CommandLine.arguments.dropFirst())
while let arg = args.first {
	args.removeFirst()
	switch arg {
	case "--locale": localeArg = args.first ?? localeArg; if !args.isEmpty { args.removeFirst() }
	case "--file": filePath = args.first; if !args.isEmpty { args.removeFirst() }
	case "--list": listOnly = true
	case "--probe": probeOnly = true
	case "--selftest": selfTest = true
	case "--no-cloud": allowCloud = false
	default: break
	}
}

/// The recognizer is the OS's, and so is its idea of which languages it knows.
/// A language the system has no model for is not an error the user can fix by
/// retyping, so the caller gets the list and picks from it.
if listOnly {
	let supported = SFSpeechRecognizer.supportedLocales().map(\.identifier).sorted()
	emit(["type": "locales", "locales": supported])
	emit(["type": "end"])
	exit(0)
}

let hasFile = filePath != nil
let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeArg))

func authName(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
	switch status {
	case .authorized: return "authorized"
	case .denied: return "denied"
	case .restricted: return "restricted"
	case .notDetermined: return "notDetermined"
	@unknown default: return "unknown"
	}
}

if probeOnly {
	// Answers without prompting: the app asks what it may draw a mic for, and a
	// probe that raises its own permission dialog on launch is a bad neighbour.
	emit([
		"type": "probe",
		"speech": authName(SFSpeechRecognizer.authorizationStatus()),
		"mic": AVCaptureDevice.authorizationStatus(for: .audio) == .authorized ? "granted" : "unknown",
		"locale": localeArg,
		"supported": recognizer != nil,
		"onDevice": recognizer?.supportsOnDeviceRecognition ?? false,
	])
	emit(["type": "end"])
	exit(0)
}

if selfTest {
	// The joining rules, without a microphone, a recognizer or a permission:
	// this is the guard for "the composer keeps every segment of what was
	// said". A take arrives as several segments (dictation closes a task at each
	// utterance), so the one wrong answer is keeping only the newest.
	var failures: [String] = []
	func expect(_ label: String, _ got: String, _ want: String) {
		if got != want { failures.append("\(label): got \"\(got)\" want \"\(want)\"") }
	}
	expect("first segment", merge("", "only"), "only")
	expect("repeat", merge("the words so far", "the words so far"), "the words so far")
	expect("cumulative growth", merge("the words so far", "the words so far and more"), "the words so far and more")
	expect("overlapping seam", merge("the quick brown fox", "brown fox jumps"), "the quick brown fox jumps")
	expect("a repeat of the tail", merge("kept words.", "kept words."), "kept words.")
	expect("restarted segment", merge("First sentence.", "Second sentence."), "First sentence. Second sentence.")
	expect("trimmed seam", merge("first part ", " second part"), "first part second part")
	emit(["type": "selftest", "ok": failures.isEmpty, "failures": failures])
	emit(["type": "end"])
	exit(failures.isEmpty ? 0 : 1)
}

// MARK: - recognition

let engine = AVAudioEngine()
var request: SFSpeechRecognitionRequest?
var task: SFSpeechRecognitionTask?
/// The words the recognizer has already closed off, and the words it is hearing
/// right now. macOS dictation ends a recognition task at each utterance — a
/// breath is enough — and then reports what follows as a *fresh*, shorter
/// transcript. A take is therefore several segments, and keeping only the newest
/// one is how a long sentence arrived in the composer as its last clause.
var committed = ""
var live = ""
var stopped = false
var ended = false
var sawFinal = false
/// Bumped for every recognition task: a superseded task's late callbacks (its
/// cancellation included) must never speak for the one now listening.
var generation = 0
var tapInstalled = false
var maxTimer: DispatchWorkItem?
var settleTimer: DispatchWorkItem?
var restartTimer: DispatchWorkItem?
var restartPending = false

func closeMic() {
	if tapInstalled {
		engine.inputNode.removeTap(onBus: 0)
		tapInstalled = false
	}
	engine.stop()
	(request as? SFSpeechAudioBufferRecognitionRequest)?.endAudio()
}

/// The take so far: everything already closed off plus the live segment.
func fullText() -> String { merge(committed, live) }

/// Join a segment to the words before it, tolerating a recognizer that reports
/// cumulatively (the whole take again) or overlaps a word at the seam.
func merge(_ base: String, _ extra: String) -> String {
	let a = base.trimmingCharacters(in: .whitespacesAndNewlines)
	let b = extra.trimmingCharacters(in: .whitespacesAndNewlines)
	if b.isEmpty { return a }
	if a.isEmpty { return b }
	// Still cumulative: the segment already holds the earlier words.
	if b == a || b.hasPrefix(a) { return b }
	if a.hasSuffix(b) { return a }
	// "…jumps over the" + "the lazy dog" would otherwise say the word twice.
	let aWords = a.split(separator: " ")
	let bWords = b.split(separator: " ")
	var n = min(aWords.count, bWords.count)
	while n > 0 {
		if aWords.suffix(n).elementsEqual(bWords.prefix(n)) { break }
		n -= 1
	}
	if n > 0 { return (aWords + bWords.dropFirst(n)).joined(separator: " ") }
	return a + " " + b
}

/// Finish exactly once: `final` then `end`. Anything that stops the mic — a
/// stop command, the max-duration cap, a recognition failure — comes through
/// here, so the parent can treat `final` as "the words I have are the words".
func finish(_ code: String? = nil, _ message: String? = nil) {
	if ended { return }
	ended = true
	maxTimer?.cancel()
	settleTimer?.cancel()
	restartTimer?.cancel()
	restartPending = false
	closeMic()
	if let code, let message { emit(["type": "error", "code": code, "message": message]) }
	emit(["type": "final", "text": fullText()])
	emit(["type": "end"])
	// The recognition task can outlive its usefulness; nothing waits on it.
	task?.cancel()
	exit(code == nil ? 0 : 1)
}

func stopKeeping() {
	if stopped || ended { return }
	stopped = true
	closeMic()
	// Stopped in the gap between segments: the fresh request has no task yet, so
	// there is nothing to finalize — the words already heard are the answer.
	if restartPending { finish(); return }
	if sawFinal { finish(); return }
	// `endAudio` finalizes on the recognizer's own schedule. Whatever it has said
	// by then is the transcript, so wait for `isFinal` — but never longer than a
	// beat, because a spinner that never resolves is worse than a short answer.
	let settle = DispatchWorkItem { finish() }
	settleTimer = settle
	DispatchQueue.global().asyncAfter(deadline: .now() + 1.6, execute: settle)
}

var isFileMode = false

func startTask(_ req: SFSpeechRecognitionRequest, keep: Bool = false) {
	// A new generation first: cancelling the previous task must not call back
	// into this one.
	generation += 1
	let mine = generation
	task?.cancel()
	task = nil
	request = req
	if !keep { committed = "" }
	live = ""
	sawFinal = false
	task = recognizer!.recognitionTask(with: req) { result, error in
		guard mine == generation else { return }
		if let result {
			let text = result.bestTranscription.formattedString
			if result.isFinal {
				sawFinal = true
				if !text.isEmpty {
					committed = merge(committed, text)
					live = ""
				}
				if stopped || isFileMode { finish(); return }
				// The task closed at an utterance and has nothing more to say, so
				// carrying on means a new task over the same microphone audio.
				// Without it the rest of the take is never transcribed at all.
				emit(["type": "partial", "text": committed])
				restartAudioTask()
				return
			}
			if !text.isEmpty { live = text }
			// Interim words, never the answer: the UI shows them dimmed so a
			// misheard word is visibly not yet committed.
			emit(["type": "partial", "text": fullText()])
		}
		if let error, !stopped {
			// A failure at a task boundary still leaves the words already heard;
			// ending the take with them beats throwing the take away.
			if fullText().isEmpty { finish("recognizer-failed", error.localizedDescription) }
			else { finish() }
		}
	}
}

/// A fresh recognition task over the live microphone.
///
/// The next segment's audio needs a request of its own immediately — the tap
/// appends on every buffer and a finalized request drops what it is handed — so
/// the request is built here and only *starting* the task is deferred, which
/// coalesces a recognizer that finalizes the instant a task begins into one
/// restart instead of a spin.
func restartAudioTask() {
	if stopped || ended || restartPending { return }
	let req = makeRequest()
	request = req
	restartPending = true
	let work = DispatchWorkItem {
		restartPending = false
		guard !stopped, !ended, request === req else { return }
		startTask(req, keep: true)
	}
	restartTimer = work
	DispatchQueue.global().asyncAfter(deadline: .now() + 0.15, execute: work)
}

/// A dictation request: partials on, on-device when the system can — the words
/// never leave the machine, which is the whole reason to use the OS recognizer
/// instead of a cloud API.
func makeRequest() -> SFSpeechAudioBufferRecognitionRequest {
	let req = SFSpeechAudioBufferRecognitionRequest()
	req.shouldReportPartialResults = true
	req.taskHint = .dictation
	if #available(macOS 13.0, *) { req.addsPunctuation = true }
	if recognizer!.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
	return req
}

/// The pre-27 way of installing a tap. It reports nothing, so the caller can only
/// hope it worked; `installMicTap` prefers the 27 API and falls back to this.
@available(macOS, introduced: 10.15, deprecated: 27.0)
func legacyInstallTap(_ node: AVAudioNode, format: AVAudioFormat?, block: @escaping AVAudioNodeTapBlock) {
	node.installTap(onBus: 0, bufferSize: 1024, format: format, block: block)
}

/// macOS 27 deprecated `installTap(onBus:bufferSize:format:block:)` for a throwing
/// form that reports *why* a tap was refused. The new call is kept behind
/// `#available` because the helper still has to start on older systems, and the
/// legacy call sits in a wrapper that is itself marked deprecated — the one context
/// in which Swift does not repeat the deprecation diagnostic.
func installMicTap(_ node: AVAudioNode, format: AVAudioFormat?, block: @escaping AVAudioNodeTapBlock) throws {
	if #available(macOS 27.0, *) {
		// The refined import keeps the error slot in the signature but speaks
		// through `throws`, so the slot takes an empty tuple.
		try node.__installTap(onBus: 0, bufferSize: 1024, format: format, error: (), block: block)
	} else {
		legacyInstallTap(node, format: format, block: block)
	}
}

func beginAudio() {
	let req = makeRequest()
	startTask(req)

	let input = engine.inputNode
	let format = input.outputFormat(forBus: 0)
	if format.sampleRate <= 0 {
		fail("no-input", "no microphone input device")
	}
	var lastLevel = 0.0
	do {
		try installMicTap(input, format: format) { buffer, _ in
			(request as? SFSpeechAudioBufferRecognitionRequest)?.append(buffer)
			// The wave bars are the only proof the mic is actually hearing something
			// rather than the process merely having started, so they are measured
			// from real samples, not animated.
			let now = Date().timeIntervalSince1970
			if now - lastLevel < 0.05 { return }
			lastLevel = now
			guard let channel = buffer.floatChannelData?[0] else { return }
			let n = Int(buffer.frameLength)
			if n == 0 { return }
			var sum: Float = 0
			for i in 0 ..< n { sum += channel[i] * channel[i] }
			emit(["type": "level", "rms": Double(sqrt(sum / Float(n)))])
		}
	} catch {
		// The tap is what feeds the recognizer: without it the take would record
		// silence and end looking like the user said nothing.
		fail("no-tap", "could not open the microphone tap: \(error.localizedDescription)")
	}
	tapInstalled = true
	do {
		engine.prepare()
		try engine.start()
	} catch {
		fail("engine-failed", error.localizedDescription)
	}
	// A mic nobody stopped must not stay open: five minutes is well past any
	// dictation and still bounded.
	maxTimer = DispatchWorkItem { stopKeeping() }
	DispatchQueue.global().asyncAfter(deadline: .now() + 300, execute: maxTimer!)
}

// MARK: - stdin commands

DispatchQueue.global().async {
	while true {
		let data = FileHandle.standardInput.availableData
		if data.isEmpty {
			// Parent gone: the mic must not survive it. A file run has no parent
			// to outlive, so it ends on its own `final` instead.
			if hasFile { return }
			exit(3)
		}
		guard let text = String(data: data, encoding: .utf8) else { continue }
		for raw in text.split(whereSeparator: \.isNewline) {
			switch raw.trimmingCharacters(in: .whitespaces) {
			case "stop": DispatchQueue.main.async { stopKeeping() }
			case "cancel": DispatchQueue.main.async { exit(4) }
			default: break
			}
		}
	}
}

// MARK: - permissions, then go

func requestMic(_ done: @escaping (Bool) -> Void) {
	switch AVCaptureDevice.authorizationStatus(for: .audio) {
	case .authorized: done(true)
	case .notDetermined: AVCaptureDevice.requestAccess(for: .audio) { ok in done(ok) }
	default: done(false)
	}
}

SFSpeechRecognizer.requestAuthorization { status in
	guard status == .authorized else {
		// Denied speech recognition has no silent fallback — say so plainly and
		// let the app explain where to grant it.
		fail("speech-\(authName(status))", "speech recognition is \(authName(status))")
	}
	requestMic { mic in
		guard mic else { fail("mic-denied", "microphone access is not granted") }
		guard let recognizer, recognizer.isAvailable else {
			fail("recognizer-unavailable", "no speech recognizer for \(localeArg)")
		}
		guard recognizer.supportsOnDeviceRecognition || allowCloud else {
			fail("no-ondevice-model", "no on-device model for \(localeArg)")
		}
		emit([
			"type": "auth", "speech": "authorized", "mic": "granted",
			"onDevice": recognizer.supportsOnDeviceRecognition, "locale": localeArg,
		])

		if let filePath {
			// Same recognizer, a file instead of the mic: this is how the engine
			// is tested without anyone having to talk to it.
			guard FileManager.default.fileExists(atPath: filePath) else {
				fail("no-such-file", filePath)
			}
			isFileMode = true
			let req = SFSpeechURLRecognitionRequest(url: URL(fileURLWithPath: filePath))
			req.shouldReportPartialResults = true
			req.taskHint = .dictation
			if #available(macOS 13.0, *) { req.addsPunctuation = true }
			startTask(req)
			emit(["type": "ready", "locale": localeArg, "file": filePath])
			return
		}

		beginAudio()
		emit([
			"type": "ready", "locale": localeArg,
			"onDevice": recognizer.supportsOnDeviceRecognition,
		])
	}
}

// Keep the process alive for the recognition callbacks.
RunLoop.current.run()