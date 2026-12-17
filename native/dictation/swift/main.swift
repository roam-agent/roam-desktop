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

// MARK: - locale

/// The region a language lives in when the caller named none: `zh` has no
/// recognizer of its own, `zh-CN` does.
let defaultLocaleByLanguage: [String: String] = [
	"ar": "ar-SA", "ca": "ca-ES", "cs": "cs-CZ", "da": "da-DK", "de": "de-DE",
	"el": "el-GR", "en": "en-US", "es": "es-ES", "fi": "fi-FI", "fr": "fr-FR",
	"he": "he-IL", "hi": "hi-IN", "hr": "hr-HR", "hu": "hu-HU", "id": "id-ID",
	"it": "it-IT", "ja": "ja-JP", "ko": "ko-KR", "ms": "ms-MY", "nb": "nb-NO",
	"nl": "nl-NL", "pl": "pl-PL", "pt": "pt-BR", "ro": "ro-RO", "ru": "ru-RU",
	"sk": "sk-SK", "sv": "sv-SE", "th": "th-TH", "tr": "tr-TR", "uk": "uk-UA",
	"vi": "vi-VN", "wuu": "wuu-CN", "yue": "yue-CN", "zh": "zh-CN",
]

/// Match the requested language against the recognizers the OS actually has.
///
/// A locale the OS does not know is *not* rejected by `SFSpeechRecognizer(locale:)`
/// — it answers a recognizer anyway and listens in some other language. That is
/// how a Mac set to "English (China)", whose locale string is `en-CN`, took
/// Chinese speech and returned English word salad: `en-CN` is in no list of
/// recognizers, and the fallback was silently English. Resolving first is what
/// makes the reported locale the language being listened to.
func resolveLocale(_ requested: String) -> String {
	let supported = SFSpeechRecognizer.supportedLocales().map(\.identifier)
	let want = requested.replacingOccurrences(of: "_", with: "-").trimmingCharacters(in: .whitespacesAndNewlines)
	guard !want.isEmpty else { return supported.first(where: { $0 == "en-US" }) ?? "en-US" }
	if let exact = supported.first(where: { $0.caseInsensitiveCompare(want) == .orderedSame }) { return exact }
	let parts = want.split(separator: "-").map(String.init)
	let language = parts[0].lowercased()
	// A region subtag is two letters (or three digits); a script subtag ("Hans",
	// "Latn") is longer and names no recognizer.
	let region = parts.dropFirst().first(where: { ($0.count == 2 && $0.allSatisfy { $0.isLetter }) || ($0.count == 3 && $0.allSatisfy { $0.isNumber }) })?.uppercased()
	if let region, let hit = supported.first(where: { $0.caseInsensitiveCompare("\(language)-\(region)") == .orderedSame }) { return hit }
	if let canonical = defaultLocaleByLanguage[language], let hit = supported.first(where: { $0.caseInsensitiveCompare(canonical) == .orderedSame }) { return hit }
	if let hit = supported.first(where: { $0.lowercased().hasPrefix("\(language)-") }) { return hit }
	// A language with no recognizer at all: English is the least wrong guess, and
	// the parent reports the substitution through `probe`.
	return supported.first(where: { $0 == "en-US" }) ?? supported.first ?? "en-US"
}

/// Every language in a comma/space separated list, resolved against the
/// recognizer's own list and de-duplicated in the caller's order. Always answers
/// with at least one locale, so a caller that named nothing still hears
/// something.
func resolveLocales(_ raw: String) -> [String] {
	var out: [String] = []
	for piece in raw.split(whereSeparator: { $0 == "," || $0 == ";" || $0.isWhitespace }) {
		let id = resolveLocale(String(piece))
		if !out.contains(where: { $0.caseInsensitiveCompare(id) == .orderedSame }) { out.append(id) }
	}
	if out.isEmpty { out = [resolveLocale("")] }
	return out
}

// MARK: - arguments

var localeArg = "en-US"
/// Every language to listen in at once, comma separated. macOS has a recognizer
/// per language and none that spans them, so "which language was that?" is
/// answered by listening in each candidate at the same time and keeping
/// whichever one actually heard words.
var localesArg = ""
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
	case "--locales": localesArg = args.first ?? localesArg; if !args.isEmpty { args.removeFirst() }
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

let requestedLocale = localesArg.isEmpty ? localeArg : localesArg
/// The candidates in the order the caller offered them; the first is the
/// primary, so a single-language ask behaves exactly as it always has.
let candidateLocales = resolveLocales(requestedLocale)
localeArg = candidateLocales[0]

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
		"locales": candidateLocales,
		"requested": requestedLocale,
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
	// The self-test's stand-in for `hearingScore`: same arithmetic, no recognizer.
	func scoreOf(_ text: String, _ confidence: Double) -> Double {
		if text.isEmpty { return 0 }
		return confidence + min(0.12, Double(text.count) * 0.002)
	}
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
	// Chinese and Japanese are written without spaces, so a seam there is set
	// solid and a repeated character run is the repeat to remove.
	expect("unspaced seam", merge("你好，我是中国人", "我们来测试"), "你好，我是中国人我们来测试")
	expect("repeated unspaced seam", merge("我们来测试一下", "测试一下语音识别"), "我们来测试一下语音识别")
	expect("mixed script seam", merge("你好", "hello"), "你好 hello")
	// The recognizer's own locale list decides; these are the shapes the desktop
	// hands over (app locale, Apple prefs, a bare language).
	expect("underscored region", resolveLocale("zh_CN"), "zh-CN")
	expect("script subtag", resolveLocale("zh-Hans-CN"), "zh-CN")
	expect("bare language", resolveLocale("zh"), "zh-CN")
	expect("unsupported region", resolveLocale("en-CN"), "en-US")
	// A list, because listening in one language is a guess and listening in two
	// is a comparison: duplicates collapse, order is the caller's.
	expect("locale list", resolveLocales("zh_CN, en_US ,zh-Hans-CN").joined(separator: ","), "zh-CN,en-US")
	expect("empty list still answers", resolveLocales("").joined(separator: ","), "en-US")
	// The probe's rule: the language that heard words at a real confidence wins,
	// and a recognizer that heard nothing is no contender at all — that is what
	// stops a Mandarin take from arriving in Japanese.
	expect("a misfire scores almost nothing", scoreOf("Alice", 0.02) < 0.3 ? "yes" : "no", "yes")
	expect("a confident match scores high", scoreOf("Hello there, this is a test", 0.9) > 0.9 ? "yes" : "no", "yes")
	expect("nothing heard scores nothing", scoreOf("", 0.9) == 0 ? "yes" : "no", "yes")
	emit(["type": "selftest", "ok": failures.isEmpty, "failures": failures])
	emit(["type": "end"])
	exit(failures.isEmpty ? 0 : 1)
}

// MARK: - recognition

let engine = AVAudioEngine()

/// One language, listening. Every candidate is handed the same audio, so the
/// take is transcribed in each of them at once and the one that best matches
/// the audio wins — guessing wrong with a single recognizer is not recoverable,
/// while running two and comparing them is.
final class Candidate {
	let locale: String
	let recognizer: SFSpeechRecognizer
	var request: SFSpeechRecognitionRequest?
	var task: SFSpeechRecognitionTask?
	/// The words this candidate has already closed off, and the words it is
	/// hearing right now. macOS dictation ends a recognition task at each
	/// utterance — a breath is enough — and then reports what follows as a
	/// *fresh*, shorter transcript. A take is therefore several segments, and
	/// keeping only the newest one is how a long sentence arrived in the composer
	/// as its last clause.
	var committed = ""
	var live = ""
	var sawFinal = false
	/// Mean word confidence of the newest segment: what tells the language that
	/// was actually spoken from one that heard phonemes and invented plausible
	/// words for them. Negative until the first segment lands.
	var confidence: Double = -1
	/// Retired because its recognizer turned out to be unusable, never because it
	/// merely had nothing to say yet.
	var dead = false
	/// Why it was retired, when it was: the one thing a "why did it hear the
	/// wrong language" report needs.
	var error: String?
	var restartPending = false
	var restartTimer: DispatchWorkItem?
	/// Bumped for every recognition task: a superseded task's late callbacks (its
	/// cancellation included) must never speak for the one now listening.
	var generation = 0
	/// What the probe pass heard, and how well: the audio is probed in every
	/// candidate language before one of them is picked to listen to the rest of
	/// the take, so these are the numbers the choice is made on.
	var probeText = ""
	var probeScore: Double = 0

	init(locale: String, recognizer: SFSpeechRecognizer) {
		self.locale = locale
		self.recognizer = recognizer
	}

	var fullText: String { merge(committed, live) }

	/// How much this reading of the audio looks like the truth. Confidence alone
	/// is not enough — a candidate may have heard nothing yet, which is not a
	/// wrong answer — so length breaks ties, capped so a long rambling misfire
	/// cannot outrank a confident match.
	var score: Double {
		let text = fullText
		if text.isEmpty { return 0 }
		return max(0, confidence) + min(0.12, Double(text.count) * 0.002)
	}
}

var candidates: [Candidate] = []
/// Which language is listening now. Nil until the take's language has been
/// decided — a single candidate is decided on the spot, with no probe at all.
var liveCandidate: Candidate?
/// What the probe heard, so the box is not blank while the language is chosen.
var provisional = ""
/// Where the take is: no audio yet, comparing languages, or listening.
enum Phase { case idle, probing, live }
var phase: Phase = .idle
/// Languages still to probe, in order, and the audio to probe them with.
var probeLeft: [Candidate] = []
var probeAudio: [AVAudioPCMBuffer] = []
var probeSeconds = 0.0
/// The probe pass runs once: the audio it replays is the beginning of the take,
/// and a later pass would be a different, shorter take.
var probeRunning = false
/// Set when a file is read instead of the microphone.
var probeURL: URL?
/// The last text handed to the parent: a partial identical to the one before it
/// is not news, and the composer should not be re-rendered for it.
var lastEmitted = ""
var stopped = false
var ended = false
var tapInstalled = false
var maxTimer: DispatchWorkItem?
var settleTimer: DispatchWorkItem?

func closeMic() {
	if tapInstalled {
		engine.inputNode.removeTap(onBus: 0)
		tapInstalled = false
	}
	engine.stop()
	for c in candidates { (c.request as? SFSpeechAudioBufferRecognitionRequest)?.endAudio() }
}

/// The take so far: the live candidate's words, or what the probe has heard
/// while it is still deciding.
func fullText() -> String {
	if let c = liveCandidate, !c.fullText.isEmpty { return c.fullText }
	// Before the live task has words — and for a file, which is only ever probed
	// — the probe's reading is everything heard so far.
	if !provisional.isEmpty { return provisional }
	return liveCandidate?.probeText ?? ""
}

/// The language the take is in, as far as it is known.
func spokenLocale() -> String { liveCandidate?.locale ?? localeArg }

func emitPartial(force: Bool = false) {
	let text = fullText()
	if !force && text == lastEmitted { return }
	lastEmitted = text
	emit(["type": "partial", "text": text, "locale": spokenLocale()])
}

/// Nobody is still working: the live candidate has finalized, been retired, or
/// is between tasks with its words already committed.
func allSettled() -> Bool {
	guard let c = liveCandidate else { return true }
	return c.dead || c.sawFinal || c.restartPending
}

/// Join a segment to the words before it, tolerating a recognizer that reports
/// cumulatively (the whole take again) or overlaps a word at the seam.
/// Scripts written without spaces (Chinese, Japanese, CJK punctuation):
/// "你好" + "，世界" is "你好，世界", with nothing between.
func isSolidScript(_ s: Character) -> Bool {
	guard let v = s.unicodeScalars.first?.value else { return false }
	return (0x2E80...0x9FFF).contains(v) // radicals, kana, CJK punctuation, unified ideographs
		|| (0xF900...0xFAFF).contains(v) // compatibility ideographs
		|| (0xFF00...0xFFEF).contains(v) // fullwidth forms
		|| (0x20000...0x2FA1F).contains(v) // extension B and beyond
}

func merge(_ base: String, _ extra: String) -> String {
	let a = base.trimmingCharacters(in: .whitespacesAndNewlines)
	let b = extra.trimmingCharacters(in: .whitespacesAndNewlines)
	if b.isEmpty { return a }
	if a.isEmpty { return b }
	// Still cumulative: the segment already holds the earlier words.
	if b == a || b.hasPrefix(a) { return b }
	if a.hasSuffix(b) { return a }
	// A seam between two solid-script characters: no space to add, and the word
	// rule below cannot help — there are no words to overlap. A repeated run of
	// characters at the seam is the repeat to drop.
	if let last = a.last, let first = b.first, isSolidScript(last), isSolidScript(first) {
		let aChars = Array(a)
		let bChars = Array(b)
		var k = min(8, aChars.count, bChars.count)
		while k >= 2 {
			if aChars.suffix(k).elementsEqual(bChars.prefix(k)) { return String(aChars) + String(bChars.dropFirst(k)) }
			k -= 1
		}
		return a + b
	}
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
	closeMic()
	if let code, let message { emit(["type": "error", "code": code, "message": message]) }
	// `heard` is what each language made of the same audio. It is diagnostics, but
	// it is the only way to see why the take came back in one language and not
	// another, so it travels with the answer.
	emit([
		"type": "final",
		"text": fullText(),
		"locale": spokenLocale(),
		"heard": candidates.map {
			[
				"locale": $0.locale,
				"text": $0.probeText.isEmpty ? $0.fullText : $0.probeText,
				"score": $0.probeScore > 0 ? $0.probeScore : $0.score,
				"error": $0.error ?? "",
			]
		},
	])
	emit(["type": "end"])
	// The recognition tasks can outlive their usefulness; nothing waits on them.
	for c in candidates {
		c.restartTimer?.cancel()
		c.task?.cancel()
	}
	exit(code == nil ? 0 : 1)
}

func stopKeeping() {
	if stopped || ended { return }
	stopped = true
	closeMic()
	// Stopped before the language was even decided: the probe's reading of the
	// audio *is* the take, and there is no live task to wait for.
	if phase == .probing { finish(); return }
	// Stopped between segments everywhere: the fresh requests have no tasks yet,
	// so there is nothing to finalize — the words already heard are the answer.
	if allSettled() { finish(); return }
	// `endAudio` finalizes on each recognizer's own schedule. Whatever has been
	// said by then is the transcript, so wait for `isFinal` — but never longer
	// than a beat, because a spinner that never resolves is worse than a short
	// answer.
	let settle = DispatchWorkItem { finish() }
	settleTimer = settle
	DispatchQueue.global().asyncAfter(deadline: .now() + 1.6, execute: settle)
}

var isFileMode = false

/// Mean word confidence of the newest segment: the number that separates the
/// language that was spoken from one that heard phonemes and guessed at words.
func meanConfidence(_ transcription: SFTranscription) -> Double {
	let scores = transcription.segments.map { Double($0.confidence) }.filter { $0 > 0 }
	guard !scores.isEmpty else { return 0 }
	return scores.reduce(0, +) / Double(scores.count)
}

func startTask(_ c: Candidate, _ req: SFSpeechRecognitionRequest, keep: Bool = false) {
	// A new generation first: cancelling the previous task must not call back
	// into this one.
	c.generation += 1
	let mine = c.generation
	c.task?.cancel()
	c.task = nil
	c.request = req
	if !keep { c.committed = "" }
	c.live = ""
	c.sawFinal = false
	c.task = c.recognizer.recognitionTask(with: req) { result, error in
		guard mine == c.generation else { return }
		if let result {
			c.confidence = meanConfidence(result.bestTranscription)
			let text = result.bestTranscription.formattedString
			if result.isFinal {
				c.sawFinal = true
				if !text.isEmpty {
					c.committed = merge(c.committed, text)
					c.live = ""
				}
				if stopped || isFileMode {
					if allSettled() { finish() }
					return
				}
				// The task closed at an utterance and has nothing more to say, so
				// carrying on means a new task over the same microphone audio.
				// Without it the rest of the take is never transcribed at all.
				emitPartial(force: true)
				restartAudioTask(c)
				return
			}
			if !text.isEmpty { c.live = text }
			// Interim words, never the answer: the UI shows them dimmed so a
			// misheard word is visibly not yet committed.
			emitPartial()
		}
		if let error, !stopped, !ended, !c.dead, c.fullText.isEmpty {
			// The language that was picked cannot listen after all — no model for
			// it, or the microphone went away. Nothing was heard, so there is
			// nothing to keep: the take says why instead of arriving empty.
			c.dead = true
			c.error = error.localizedDescription
			finish("recognizer-failed", error.localizedDescription)
		}
	}
}

/// A fresh recognition task over the live microphone, for one candidate.
///
/// The next segment's audio needs a request of its own immediately — the tap
/// appends on every buffer and a finalized request drops what it is handed — so
/// the request is built here and only *starting* the task is deferred, which
/// coalesces a recognizer that finalizes the instant a task begins into one
/// restart instead of a spin.
func restartAudioTask(_ c: Candidate) {
	if stopped || ended || c.restartPending || c.dead { return }
	let req = makeRequest(c)
	c.request = req
	c.restartPending = true
	let work = DispatchWorkItem {
		c.restartPending = false
		guard !stopped, !ended, c.request === req else { return }
		startTask(c, req, keep: true)
	}
	c.restartTimer = work
	DispatchQueue.global().asyncAfter(deadline: .now() + 0.15, execute: work)
}

/// How much a probe's reading looks like speech in that language.
///
/// Confidence is the whole point: a recognizer told to listen in a language that
/// is not being spoken does not come back empty, it comes back with phonetically
/// plausible nonsense at very low confidence — which is exactly how a Mandarin
/// take ends up in Japanese. The length bonus only breaks ties between two
/// languages that both heard something, and is capped so a long rambling misfire
/// cannot outrank a confident match.
func hearingScore(_ transcription: SFTranscription) -> Double {
	let text = transcription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
	if text.isEmpty { return 0 }
	return meanConfidence(transcription) + min(0.12, Double(text.count) * 0.002)
}

/// Probe the beginning of the take in every candidate language, one at a time.
///
/// Only one recognition task can make progress at a time: created together they
/// starve each other and all but one finalize empty, so a simultaneous race
/// silently drops languages. Probing in sequence gives each candidate its own
/// undivided run over the same audio, and the comparison then actually holds.
func startProbing() {
	if probeRunning || ended || stopped { return }
	probeRunning = true
	phase = .probing
	probeLeft = candidates
	runNextProbe()
}

func runNextProbe() {
	guard !ended else { return }
	guard let candidate = probeLeft.first else { return decideLanguage() }
	probeLeft.removeFirst()
	let req: SFSpeechRecognitionRequest
	if let url = probeURL {
		let file = SFSpeechURLRecognitionRequest(url: url)
		file.shouldReportPartialResults = true
		file.taskHint = .dictation
		if #available(macOS 13.0, *) { file.addsPunctuation = true }
		if candidate.recognizer.supportsOnDeviceRecognition { file.requiresOnDeviceRecognition = true }
		req = file
	} else {
		let buffered = makeRequest(candidate)
		for buffer in probeAudio { buffered.append(buffer) }
		buffered.endAudio()
		req = buffered
	}
	candidate.generation += 1
	let mine = candidate.generation
	candidate.task?.cancel()
	candidate.request = req
	candidate.task = candidate.recognizer.recognitionTask(with: req) { result, error in
		guard mine == candidate.generation, !ended else { return }
		if let result {
			let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
			if !text.isEmpty {
				candidate.probeText = text
				candidate.probeScore = hearingScore(result.bestTranscription)
				// Words this early are a guess about the language as much as they
				// are the words: show them as interim, so the box is not blank
				// while the decision is made.
				if phase == .probing, liveCandidate == nil {
					provisional = text
					localeArg = candidate.locale
					emitPartial()
					localeArg = spokenLocale()
				}
			}
		}
		if let error { candidate.error = error.localizedDescription }
		guard (result?.isFinal ?? false) || error != nil else { return }
		// A probe this confident needs no challenger: the point of probing every
		// language is to cover the ones that hear nothing, not to delay a clear
		// answer. File runs keep going, because their report compares them all.
		if !isFileMode, candidate.probeScore >= 0.7 { return decideLanguage() }
		runNextProbe()
	}
}

/// Listen in the language the probe chose, and replay everything the mic has
/// already produced into it: choosing the language costs the first seconds, and
/// those words are not thrown away for it.
func decideLanguage() {
	guard !ended else { return }
	let best = candidates
		.filter { $0.probeScore > 0 }
		.max(by: { $0.probeScore < $1.probeScore })
	if isFileMode {
		// A file is read once, by the probe itself: there is no live task to hand
		// the audio on to, so the probe's reading is the answer.
		liveCandidate = best
		provisional = best?.probeText ?? ""
		finish()
		return
	}
	goLive(best ?? candidates[0])
}

func goLive(_ winner: Candidate) {
	guard !ended, !stopped else { return }
	liveCandidate = winner
	phase = .live
	localeArg = winner.locale
	provisional = ""
	let req = makeRequest(winner)
	for buffer in probeAudio { req.append(buffer) }
	probeAudio = []
	startTask(winner, req)
	emit(["type": "language", "locale": winner.locale])
	emitPartial(force: true)
}

/// What arrives from the microphone: the probe's copy of the take while the
/// language is being decided, the live task's once it has been.
func feed(_ buffer: AVAudioPCMBuffer) {
	switch phase {
	case .live:
		(liveCandidate?.request as? SFSpeechAudioBufferRecognitionRequest)?.append(buffer)
	case .probing:
		// Still collecting: a probe takes a moment, and the words said during it
		// are the beginning of the take, not something to lose.
		probeAudio.append(buffer)
	default:
		break
	}
}

/// A dictation request: partials on, on-device when the system can — the words
/// never leave the machine, which is the whole reason to use the OS recognizer
/// instead of a cloud API.
func makeRequest(_ c: Candidate) -> SFSpeechAudioBufferRecognitionRequest {
	let req = SFSpeechAudioBufferRecognitionRequest()
	req.shouldReportPartialResults = true
	req.taskHint = .dictation
	if #available(macOS 13.0, *) { req.addsPunctuation = true }
	if c.recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
	return req
}

func beginAudio() {
	let input = engine.inputNode
	let format = input.outputFormat(forBus: 0)
	if format.sampleRate <= 0 {
		fail("no-input", "no microphone input device")
	}
	var lastLevel = 0.0
	// Keep the classic tap API: the throwing installTap(onBus:bufferSize:format:
	// error:block:) was introduced in the macOS 27 SDK, so referencing it fails
	// to compile with the macOS 26 SDK (Xcode 26) even inside #available.
	// One language needs no decision, so it listens from the first buffer: the
	// probe is the price of not knowing, and it is not paid when we do.
	if candidates.count == 1 {
		goLive(candidates[0])
	} else {
		phase = .probing
	}
	input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
		feed(buffer)
		if phase == .probing, !probeRunning {
			probeSeconds += Double(buffer.frameLength) / max(1, buffer.format.sampleRate)
			// Two seconds of speech is enough to tell languages apart and short
			// enough that a listener does not wait on it.
			if probeSeconds >= 2.0 { DispatchQueue.main.async { startProbing() } }
		}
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
		// Whatever the caller named, one recognizer per locale, ready to listen at
		// the same time. A locale the system cannot do on-device drops out here
		// rather than turning the whole take into a cloud request.
		var built: [Candidate] = []
		var named = 0
		for locale in candidateLocales {
			guard let r = SFSpeechRecognizer(locale: Locale(identifier: locale)) else { continue }
			named += 1
			guard r.isAvailable else { continue }
			guard r.supportsOnDeviceRecognition || allowCloud else { continue }
			built.append(Candidate(locale: locale, recognizer: r))
		}
		guard !built.isEmpty else {
			fail(named == 0 ? "recognizer-unavailable" : "no-ondevice-model",
				"no recognizer for \(candidateLocales.joined(separator: ", "))")
		}
		candidates = built
		// The primary answers for the group: what `probe` reported and what the
		// readiness line names.
		localeArg = candidates[0].locale
		emit([
			"type": "auth", "speech": "authorized", "mic": "granted",
			"onDevice": candidates.contains { $0.recognizer.supportsOnDeviceRecognition },
			"locale": localeArg, "locales": candidates.map(\.locale),
		])

		if let filePath {
			// Same recognizers, a file instead of the mic: this is how the engine
			// is tested without anyone having to talk to it — and how a wrong
			// language is told from a right one, since every candidate reads the
			// same audio and the answer carries what each of them heard.
			guard FileManager.default.fileExists(atPath: filePath) else {
				fail("no-such-file", filePath)
			}
			isFileMode = true
			probeURL = URL(fileURLWithPath: filePath)
			emit([
				"type": "ready", "locale": localeArg, "locales": candidates.map(\.locale),
				"onDevice": candidates.map { $0.recognizer.supportsOnDeviceRecognition }, "file": filePath,
			])
			startProbing()
			return
		}

		beginAudio()
		emit([
			"type": "ready", "locale": localeArg, "locales": candidates.map(\.locale),
			"onDevice": candidates.contains { $0.recognizer.supportsOnDeviceRecognition },
		])
	}
}

// Keep the process alive for the recognition callbacks.
RunLoop.current.run()