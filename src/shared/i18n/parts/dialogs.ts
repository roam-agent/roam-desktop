/**
 * Dialogs and toasts
 *
 * Split out of `en.ts` only for size: the renderer's questions · forks · pickers · notices strings live here, the
 * shell's chrome there, and `en.ts` spreads every part into the one catalogue.
 * A key may live in exactly one part — `scripts/test-i18n.mjs` fails on a
 * duplicate, because a spread would silently let one part win.
 */

export const dialogMessages = {
	// ---- the ask_user question card -------------------------------------------
	"dialog.askTitle": "Roam is waiting on you",
	"dialog.questionOf": "question {index} of {total}",
	"dialog.recommended": "Recommended",
	"dialog.other": "Other",
	"dialog.otherDesc": "Say it in your own words",
	"dialog.answerPlaceholder": "Your answer",
	"dialog.dictateAnswer": "Dictate the answer",
	"dialog.answer": "Answer",
	"dialog.hintMove": "move",
	"dialog.hintToggle": "toggle",
	"dialog.hintAnswer": "answer",
	"dialog.hintSkip": "skip",

	// ---- plain dialog chrome --------------------------------------------------
	"dialog.ok": "OK",

	// ---- plan review ----------------------------------------------------------
	"dialog.planApproveEdits": "Approve & auto-accept edits",
	"dialog.planApproveEditsTip": "Run the plan with permission mode accept-edits (file edits unattended)",
	"dialog.planApproveAuto": "Approve & run in auto mode",
	"dialog.planApproveAutoTip": "Run the plan with permission mode auto (unclassified actions judged by the model, blocks offered for override)",
	"dialog.planApproveBypass": "Approve & bypass permissions",
	"dialog.planApproveBypassTip": "Run the plan fully automatically (permission mode bypass)",
	"dialog.planStay": "Stay in plan mode",
} as const;

/** Plural entries for this surface (same rules as `enPlurals`). */
export const dialogMessagesPlurals = {
} as const;
