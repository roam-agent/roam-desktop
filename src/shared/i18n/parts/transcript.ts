/**
 * Transcript
 *
 * Split out of `en.ts` only for size: the renderer's messages · markdown · diffs · panels · diagrams · task cards strings live here, the
 * shell's chrome there, and `en.ts` spreads every part into the one catalogue.
 * A key may live in exactly one part — `scripts/test-i18n.mjs` fails on a
 * duplicate, because a spread would silently let one part win.
 */

export const transcriptMessages = {
	// ---- notices the store pushes into the transcript ----------------------------
	"store.compacting": "Compacting context…",
	"store.compactionAborted": "Compaction aborted.",
	"store.compactionFailed": "Compaction failed: {reason}",
	"store.compactedPlain": "Context compacted.",
	"store.compacted": "Context compacted ({before} → {after} tokens).",
	"store.retrying": "Retrying ({attempt}/{max}): {error}",
	"store.retryFailed": "Retry failed: {error}",
	"store.extensionError": "Extension error: {message}",
	"store.unknownError": "unknown error",
	"store.newSession": "New session",

	// ---- transcript rows ---------------------------------------------------------
	"chat.running": "Running…",
	"chat.thinking": "Thinking",
	"chat.imagePlaceholder": "[image]",
	"chat.saved": "Saved",
	"chat.saveAs": "Save as…",
	"chat.saveAsNamed": "Save {name} as…",
	"chat.jumpEnd": "Jump to end of messages",
	"chat.toolResult": "tool result",
	"chat.edit": "edit",
	"chat.write": "write",
	"chat.diffTruncated": "… [diff truncated]",
	"chat.exitOk": "exit 0",
	"chat.exitCode": "exit {code}",
	"chat.failed": "failed",
	"chat.noOutput": "(no output)",
	"chat.cancelled": "cancelled",
	"chat.truncated": "truncated",
	"chat.truncatedFull": "truncated — full output: {path}",
	"chat.notInContext": "· not in context",
	"chat.bashRunning": "running…",
	"chat.bashCancel": "Cancel this command",
	"chat.bashFooter": "“!” — shell command; Esc or ✕ to cancel",
	"chat.steering": "steering",
	"chat.followUp": "follow-up",
	"chat.tagSending": "sending · {mode}",
	"chat.tagQueued": "queued · {mode}",
	"chat.notDelivered": "not delivered",
	"chat.pendingTip": "Waiting for the session to accept this {mode} message (retried while it is busy)",
	"chat.steerTip": "Waiting for the next turn boundary to interrupt the run",
	"chat.followUpTip": "Waiting for the agent to stop before running (a long tool loop can delay this a lot)",
	"chat.droppedTip": "The run ended or the queue was cleared before this was delivered",

	// ---- markdown · snippets -----------------------------------------------------
	"md.copy": "Copy",
	"md.copyCode": "Copy code",
	"md.copied": "Copied",
	"md.copyFailed": "Copy failed",
	"md.saveFailed": "Save failed",
	"md.saveCopyOf": "Save a copy of {file}",

	// ---- inline panels (settings forms, lists, status dumps) ----------------------
	"panel.locked": "🔒 locked",
	"panel.lockedReason": "🔒 {reason}",
	"panel.save": "Save",
	"panel.saving": "Saving…",
	"panel.empty": "Nothing to list yet.",

	// ---- text_comment block ------------------------------------------------------
	"tc.showWhole": "Click to show the whole comment",
	"tc.notShown": "not shown",
	"tc.emptyAnchor": "(empty anchor)",

	// ---- diagram + image embeds --------------------------------------------------
	"diagram.openHtml": "Open HTML ↗",
	"image.preview": "image preview",
	"image.fallback": "Image",

	// ---- attachment chips --------------------------------------------------------
	"attach.remove": "Remove attachment",
} as const;

/** Plural entries for this surface (same rules as `enPlurals`). */
export const transcriptMessagesPlurals = {
	"panel.itemCount": { one: "{count} item", other: "{count} items" },
} as const;
