#!/usr/bin/env bash
# Give the DEV Electron build the two usage strings dictation needs.
#
# macOS TCC keys the permission grant to the *responsible app bundle*, and the
# recognizer aborts (SIGABRT, "This app has crashed because it attempted to
# access privacy-sensitive data without a usage description") when that bundle
# never declared NSMicrophoneUsageDescription / NSSpeechRecognitionUsageDescription.
# A packaged Roam carries them (devops/scripts/pack-macos.sh writes Info.plist);
# `npm run dev` however runs node_modules/electron/dist/Electron.app, whose plist
# does not — so the mic would read "this build cannot record" for every dev run.
#
# This script is idempotent: it adds the keys once, re-signs the copy ad-hoc (the
# upstream signature stops matching the moment the plist changes) and leaves the
# bundle alone on later runs. Re-run it after `npm install electron` replaces the
# dist directory.
#
# Usage: devops/scripts/dev-speech-plist.sh [--check]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP="$ROOT/node_modules/electron/dist/Electron.app"
PLIST="$APP/Contents/Info.plist"

if [ ! -f "$PLIST" ]; then
	echo "[speech-plist] no dev Electron at $APP — nothing to do" >&2
	exit 0
fi

has() { /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" >/dev/null 2>&1; }

if [ "${1:-}" = "--check" ]; then
	has NSMicrophoneUsageDescription && has NSSpeechRecognitionUsageDescription &&
		echo "[speech-plist] dev Electron declares microphone + speech usage" ||
		echo "[speech-plist] dev Electron is MISSING usage strings — run: devops/scripts/dev-speech-plist.sh"
fi

if has NSMicrophoneUsageDescription && has NSSpeechRecognitionUsageDescription; then
	exit 0
fi

echo "[speech-plist] patching $PLIST…"
[ -f "$PLIST.orig" ] || cp "$PLIST" "$PLIST.orig"
[ -n "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleName' "$PLIST" 2>/dev/null || true)" ] && NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleName' "$PLIST")" || NAME="Roam"
has NSMicrophoneUsageDescription ||
	/usr/libexec/PlistBuddy -c "Add :NSMicrophoneUsageDescription string $NAME listens only while you hold the mic in the composer, and stops the moment you do not." "$PLIST"
has NSSpeechRecognitionUsageDescription ||
	/usr/libexec/PlistBuddy -c "Add :NSSpeechRecognitionUsageDescription string $NAME turns what the microphone hears into words in the box you are typing in." "$PLIST"

# A modified bundle no longer matches its signature; ad-hoc re-sign so it launches.
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || {
	echo "[speech-plist] re-sign failed — restore with: cp \"$PLIST.orig\" \"$PLIST\"" >&2
	exit 1
}
echo "[speech-plist] done — dev dictation can now ask for the microphone"