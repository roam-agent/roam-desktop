/**
 * Composer
 *
 * Split out of `en.ts` only for size: the renderer's prompt box · meta band · attachments · completion · model picker strings live here, the
 * shell's chrome there, and `en.ts` spreads every part into the one catalogue.
 * A key may live in exactly one part — `scripts/test-i18n.mjs` fails on a
 * duplicate, because a spread would silently let one part win.
 */

export const composerMessages = {
	// ---- the "@" file picker -----------------------------------------------------
	"comp.attachFolder": "Attach folder \"{name}\"",
	"comp.noMatches": "No matches",
	"comp.moreItems": "More items — keep typing to narrow",
	"comp.noCommands": "No matching commands",

	// ---- the model picker (composer "/model" + profile form) ---------------------
	"model.available": "Available models",
	"model.loading": "Loading available models…",
	"model.noModels": "No available models listed — type any model id.",
	"model.noMatch": "No match for \"{query}\" — press Enter to keep it.",
	"model.ctx": "{provider} · {tokens} ctx",
	"model.showAvailable": "Show available models",
	"model.setDefault": "Set as default",
	"model.alreadyDefault": "Already the profile default",
	"model.makeDefault": "Make this the profile's default model",
	"model.remove": "Remove model",

// ---- the box itself ----------------------------------------------------------
	"comp.placeholder": "Message pi… (Enter to send, Shift+Enter for newline, ! runs a command)",
	"comp.placeholderCowork": "Message pi… (cowork)",
	"comp.placeholderProject": "Message pi… ({cwd})",
	"comp.placeholderHint":
		"Enter to send · Shift+Enter for newline · ↑/↓ recall your earlier prompts · ! runs a shell command (Esc cancels it) · ⌥⌘C to jump here",
	"comp.send": "Send",
	"comp.sendTip": "Send (Enter)",
	"comp.stopTip": "Stop this turn (Esc)",
	"comp.attach": "Attach files or folders",
	"comp.attachNoTab": "Open a chat tab before attaching files.",
	"comp.attachFailed": "Could not attach \"{name}\"",
	"comp.tooLarge": "\"{name}\" is too large to attach (max {max} MB).",

	// ---- the bottom strip's buttons ---------------------------------------------
	"comp.sessionActions": "Session actions",
	"comp.editor": "Open the draft in the external editor (⌘⌥E · pick it under Settings → Editors)",
	"comp.search": "Search messages in this session (⌘F)",
	"comp.blocksTitle": "Show or hide the agent's work blocks (thinking and tool activity) in the chat",
	"comp.blocksAria": "Toggle work blocks",
	"comp.blocksHidden": "Thinking and tool blocks are hidden — click to show them (⌘⇧H)",
	"comp.blocksShown": "Hide thinking and tool blocks ⌘⇧H (a spinner shows while the agent runs)",
	"comp.ctxUnknown": "context usage unknown (send a message to measure)",

	// ---- Steer ⇄ Queue, the mid-turn delivery switch -----------------------------
	"comp.deliverMode": "Delivery mode while the agent is working",
	"comp.steer": "Steer",
	"comp.queue": "Queue",
	"comp.steerHint": "Steer — the agent reads this at its next step",
	"comp.queueHint": "Queue — delivered when this turn ends",
	"comp.steerSub": "interrupts at the next turn boundary",
	"comp.queueSub": "runs only after the agent stops (a long tool loop delays it)",
	"comp.steerLabel": "steer",
	"comp.followUpLabel": "follow-up",
	"comp.steerLine": "Steering",
	"comp.followUpLine": "Follow-up",
	"comp.queuedChip": "{count} queued",
	"comp.queueTip": "{count} pending · next sends as {mode} and {when}",
	"comp.queueStatus": "Queue status",
	"comp.queueClear": "Drop all queued messages",

	// ---- permission modes (chip + one-line hint) --------------------------------
	"comp.perm.bypass.chip": "» bypass",
	"comp.perm.bypass.hint": "every tool runs without asking",
	"comp.perm.acceptEdits.chip": "✓ accept edits",
	"comp.perm.acceptEdits.hint": "file edits run freely; shell and other tools ask first",
	"comp.perm.auto.chip": "◎ auto",
	"comp.perm.auto.hint": "in-project reads and edits run unattended; everything else is judged by the model",
	"comp.perm.plan.chip": "∥ plan mode",
	"comp.perm.plan.hint": "read-only research; changes are blocked",
	"comp.permChipTip": "{chip} — {hint} (Shift+Tab cycles)",
	"comp.permMenuTip": "{chip} — {hint} (Switch: Shift+Tab; in chat: /permissions {mode})",

	// ---- the contextual slash commands the composer merges in --------------------
	"comp.slash.compact": "Compact the context now (optional focus instructions)",
	"comp.slash.export": "Export the session as a shareable .roam file (optional path)",
	"comp.compactChip": "⤓ Compact",
	"comp.compactPick": "Compact the context now",
	"comp.abortCompact": "✕ Abort compaction",
	"comp.compactFocus": "Optional focus instructions — leave empty to skip",
	"comp.exportNeedsTranscript": "Export needs a stored transcript — available after the first assistant reply.",

	// ---- the session menu (⋯) ----------------------------------------------------
	"comp.menu.rename": "Rename session…",
	"comp.menu.clone": "Clone (branch copy, same history)",
	"comp.menu.cloneTip": "New transcript file with the full history",
	"comp.menu.afterFirstReply": "Available after the first assistant reply",
	"comp.menu.cd": "Change folder… (/cd)",
	"comp.menu.cdCowork": "A cowork tab works in its own scratch folder. Open a project tab to pick a folder.",
	"comp.menu.fork": "Fork from message…",
	"comp.menu.rewind": "Rewind to message…",
	"comp.menu.export": "Export session… (/export)",
	"comp.menu.exportTip": "Save this session as a .roam share file",
	"comp.menu.init": "Create/improve AGENTS.md (/init)",

	// ---- the profile chip --------------------------------------------------------
	"comp.profileChip": "● profile",
	"comp.profileFallback": "profile",
	"comp.profileHead": "Session profile",
	"comp.profilePick": "Session profile — click to switch this tab's profile",
	"comp.noProfiles": "No profiles configured.",

	// ---- the model chip ----------------------------------------------------------
	"comp.modelChip": "◈ Model",
	"comp.modelFallback": "Model",
	"comp.modelPick": "Pick the session model",
	"comp.modelTip": "Model — {model}",
	"comp.modelsLoading": "Loading models…",
	"comp.noProfileModels": "No models for this profile.",
	"comp.modelCycle": "Cycle to the next model",
	"comp.manageModels": "Manage models…",

	// ---- the thinking chip -------------------------------------------------------
	"comp.thinkingChip": "✦ Thinking",
	"comp.thinkingPick": "Pick the thinking level",
	"comp.thinkingLevel": "Thinking level",
	"comp.noThinking": "No thinking levels available for the current model.",
	"comp.thinkingFolded": "Thinking stays folded",
	"comp.thinkingFoldedSub": "after a turn",
	"comp.think.off": "no reasoning",
	"comp.think.minimal": "lightest",
	"comp.think.low": "light",
	"comp.think.medium": "balanced",
	"comp.think.high": "slower",

	// ---- the skills popover ------------------------------------------------------
	"comp.skillsChip": "⌘ Skills",
	"comp.skillsPick": "Insert a /skill invocation",
	"comp.skillsLoading": "Loading skills…",
	"comp.noSkills": "(no skills found — add SKILL.md under <agentDir>/skills or .pi/skills)",

	// ---- the shell keeps its own copy of the bash-mode refusals -------------------
	"comp.bashHasAttachments": "Remove the attachments first to run a shell command (!)",
	"comp.bashRunning": "A command is already running — Esc cancels it",

	// ---- the blank pane's startup card -------------------------------------------
	"nc.title": "New chat",
	"nc.startCowork": "Start cowork",
	"nc.question": "What should we work on?",
	"nc.kind": "Tab kind",
	"nc.folder": "Folder",
	"nc.profile": "Profile",
	"nc.permissions": "Permissions",
	"nc.promptAria": "First prompt",
	"nc.attach": "Attach a file",
	"nc.dictate": "Dictate your first prompt",
	"nc.folderSub": "A tab is a conversation with a working directory. Pick a folder or accept the one below.",
	"nc.coworkSub": "Its own scratch workspace — no folder to pick",
	"nc.coworkFolderSub":
		"A cowork tab works in its own scratch folder — a fresh workspace, no project to pick.",
	"nc.hint": "Enter to start a chat · Shift+Enter for newline",
	"nc.hintCowork": "Enter to start · Tab switches back to a project tab",
	"nc.hintProject": "Enter to start a chat · Shift+Enter for newline · Tab for a cowork tab",
	"nc.noFolder": "No folder",
	"nc.noProfile": "No profile",
	"nc.tooLarge": "\"{name}\" is too large to attach (max 25 MB).",
	"nc.attachFailed": "Could not attach \"{name}\"",

	// ---- dictation: one contract everywhere a person types a sentence ------------
	"dict.dictate": "Dictate",
	"dict.keep": "Keep the words",
	"dict.keepTip": "Keep the words (⏎)",
	"dict.discard": "Discard the recording",
	"dict.discardTip": "Throw the recording away (esc)",
	"dict.stopTip": "Stop dictating (⏎ keeps the words)",
	"dict.noUsage": "This build does not declare speech recognition",
	"dict.denied": "Microphone access is off",
	"dict.buildTip": "{message} — rebuild to dictate",
	"dict.deniedTip": "{message} — click to open System Settings",
} as const;

/** Plural entries for this surface (same rules as `enPlurals`). */
export const composerMessagesPlurals = {
} as const;
