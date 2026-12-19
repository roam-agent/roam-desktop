import type { PluralForm } from "./locales.ts";
import { composerMessages, composerMessagesPlurals } from "./parts/composer.ts";
import { dialogMessages, dialogMessagesPlurals } from "./parts/dialogs.ts";
import { mcpMessages, mcpMessagesPlurals } from "./parts/mcp.ts";
import { packagesMessages, packagesMessagesPlurals } from "./parts/packages.ts";
import { remoteMessages, remoteMessagesPlurals } from "./parts/remote.ts";
import { settingsMessages, settingsMessagesPlurals } from "./parts/settings.ts";
import { shellMessages, shellMessagesPlurals } from "./parts/shell.ts";
import { transcriptMessages, transcriptMessagesPlurals } from "./parts/transcript.ts";

/**
 * The English catalogue — the source of truth for both the wording and the
 * *shape* of every other language.
 *
 * `MessageKey`/`PluralKey` are derived from this file, and `Catalog` requires each
 * translation to carry exactly these keys, so a language that forgets a string
 * fails `npm run typecheck` instead of shipping English in the middle of Japanese.
 *
 * Conventions:
 * - Flat, dotted keys prefixed by surface (`composer.placeholder`,
 *   `settings.appearance.language`). One file, grep-able, and a reviewer can read
 *   the same slice of all eleven catalogues side by side.
 * - `{placeholders}` are interpolated by `t()`. Keep the English placeholder names
 *   when translating; the catalogue test asserts parity.
 * - Plural strings live in `enPlurals` as `{ one, other }` (Arabic adds
 *   zero/two/few/many); `tn(key, count)` picks the form the locale's rule asks for
 *   and interpolates `{count}`.
 * - Product names (Roam, MCP, SDK, pi), model ids, paths, chord glyphs
 *   (⌘⌥⇧⌃) and code spans are never translated.
 */

/**
 * The catalogue is assembled from parts so no single file has to hold a
 * 15k-line renderer's worth of strings. The core sections below are the ones every
 * surface shares; each `parts/*.ts` is one surface and is spread in here.
 */
export const en = {
	...shellMessages,
	...composerMessages,
	...transcriptMessages,
	...dialogMessages,
	...settingsMessages,
	...mcpMessages,
	...packagesMessages,
	...remoteMessages,
	// ---- shared -----------------------------------------------------------------
	"common.cancel": "Cancel",
	"common.close": "Close",
	"common.save": "Save",
	"common.delete": "Delete",
	"common.remove": "Remove",
	"common.edit": "Edit",
	"common.create": "Create",
	"common.update": "Update",
	"common.install": "Install",
	"common.uninstall": "Uninstall",
	"common.continue": "Continue",
	"common.back": "Back",
	"common.done": "Done",
	"common.yes": "Yes",
	"common.no": "No",
	"common.retry": "Retry",
	"common.reload": "Reload",
	"common.copy": "Copy",
	"common.copied": "Copied",
	"common.search": "Search",
	"common.skip": "Skip",
	"common.loading": "Loading…",
	"common.empty": "Nothing here yet",
	"common.none": "None",
	"common.default": "Default",
	"common.on": "On",
	"common.off": "Off",
	"common.apply": "Apply",
	"common.add": "Add",
	"common.import": "Import",
	"common.export": "Export",
	"common.rename": "Rename",
	"common.open": "Open",
	"common.select": "Select",
	"common.required": "Required",

	// ---- app chrome -------------------------------------------------------------
	"app.name": "Roam",
	"app.windowTitle": "Roam",
	"app.settingsWindowTitle": "Settings",
	"app.aboutWindowTitle": "About Roam",
	"app.brandTitle": "Roam workspace",
	"app.railLabel": "App",
	"app.tagline": "An agent workspace for your code: sessions, tools and context in one window.",
	"app.copyright": "© {year} Roam",

	// ---- native menu ------------------------------------------------------------
	"menu.about": "About Roam",
	"menu.settings": "Settings…",
	"menu.settingsPlain": "Settings",
	"menu.packages": "Packages…",
	"menu.packagesPlain": "Packages",
	"menu.file": "File",
	"menu.newChat": "New Chat",
	"menu.closeTab": "Close Tab",
	"menu.edit": "Edit",
	"menu.view": "View",
	"menu.window": "Window",
	"menu.previousTab": "Previous Tab",
	"menu.nextTab": "Next Tab",
	"menu.commandPalette": "Command Palette…",
	"menu.toggleHistory": "Toggle History",
	"menu.toggleFileTree": "Toggle File Tree",
	"menu.toggleTheme": "Toggle Theme",
	"menu.toggleBlocks": "Toggle Blocks",
	"menu.reloadHistory": "Reload History",
	"menu.editDraft": "Edit Draft in External Editor",
	"menu.focusComposer": "Focus Chat Box",
	"menu.searchMessages": "Search in Session",
	"menu.searchHistory": "Search History",
	"menu.undo": "Undo",
	"menu.redo": "Redo",
	"menu.cut": "Cut",
	"menu.copy": "Copy",
	"menu.paste": "Paste",
	"menu.selectAll": "Select All",
	"menu.devtools": "Toggle Developer Tools",
	"menu.zoomReset": "Actual Size",
	"menu.zoomIn": "Zoom In",
	"menu.zoomOut": "Zoom Out",
	"menu.fullscreen": "Toggle Full Screen",

	// ---- native dialogs (main process) -----------------------------------------
	"native.export.title": "Export session",
	"native.export.confirm": "Export",
	"native.import.title": "Load session",
	"native.import.confirm": "Load",
	"native.pickFolder.title": "Select a folder for CWD",
	"native.pickFolder.confirm": "Start chat here",
	"native.attach.title": "Attach files to the prompt",
	"native.attach.confirm": "Attach",
	"native.saveAs.title": "Save a copy",
	"native.saveAs.confirm": "Save",
	"native.filter.session": "Roam session",
	"native.filter.all": "All files",
	"native.saveAs.fileType": "{ext} file",
	"native.nodeTooOld.title": "Roam cannot start",
	"native.nodeTooOld.body": "This build needs Node.js {required} or newer, but found {found}.",

	// ---- plan review + panel cards ----------------------------------------------
	"panel.plan.title": "Plan ready for review",
	"panel.plan.description": "Approve to leave plan mode, or stay to keep planning.",
	"panel.plan.approveEdits": "Approve & auto-accept edits",
	"panel.plan.approveEditsHint": "Run the plan with permission mode accept-edits (file edits unattended)",
	"panel.plan.approveAuto": "Approve & run in auto mode",
	"panel.plan.approveAutoHint": "Run the plan with permission mode auto (unclassified actions judged by the model, blocks offered for override)",
	"panel.plan.approveBypass": "Approve & bypass permissions",
	"panel.plan.approveBypassHint": "Run the plan fully automatically (permission mode bypass)",
	"panel.plan.stay": "Stay in plan mode",
	"panel.plan.stayHint": "Keep planning: the agent waits for your direction",
	"panel.config.saveNote": "Written to disk on save. The extension reads this file when it next loads.",

	// ---- language ---------------------------------------------------------------
	"language.title": "Language",
	"language.sub": "The language of Roam's own interface. The agent keeps answering in whatever language you write to it.",
	"language.followSystem": "Follow the system",
	"language.changedTo": "Interface language set to {language}.",

	// ---- main-process notices --------------------------------------------------
	"notice.error": "Something went wrong",
	"notice.copyFailed": "Could not copy to the clipboard",
	"notice.saveFailed": "Could not save the file",
	"notice.attachFailed": "Could not attach that file",
	"packages.cancelled": "Cancelled — the operation was stopped.",
	"startup.noProfile": "No profile yet — create one in Settings › Profiles to start a chat.",
} as const;

/**
 * Plural entries. A count picks the form through `pluralForm(locale, count)`, so a
 * catalogue only has to carry the forms its own rule can select — English needs
 * `one`/`other`, `zh-CN`/`ja`/`ko` only `other`, Arabic all six.
 */
export const enPlurals = {
	...shellMessagesPlurals,
	...composerMessagesPlurals,
	...transcriptMessagesPlurals,
	...dialogMessagesPlurals,
	...settingsMessagesPlurals,
	...mcpMessagesPlurals,
	...packagesMessagesPlurals,
	...remoteMessagesPlurals,
	"plural.messages": { one: "{count} message", other: "{count} messages" },
	"plural.files": { one: "{count} file", other: "{count} files" },
	"plural.sessions": { one: "{count} session", other: "{count} sessions" },
	"plural.selected": { one: "{count} selected", other: "{count} selected" },
	"plural.rows": { one: "{count} row", other: "{count} rows" },
	"plural.minutes": { one: "{count} minute ago", other: "{count} minutes ago" },
	"plural.hours": { one: "{count} hour ago", other: "{count} hours ago" },
	"plural.days": { one: "{count} day ago", other: "{count} days ago" },
	"plural.matches": { one: "{count} match", other: "{count} matches" },
	"plural.results": { one: "{count} result", other: "{count} results" },
} as const;

export type MessageKey = keyof typeof en;
export type PluralKey = keyof typeof enPlurals;

/** The forms one plural entry carries; `other` is mandatory, the rest optional. */
export type PluralForms = Partial<Record<PluralForm, string>> & { other: string };

/**
 * One language's catalogue. Every English key must be present, and a plural key
 * must map to a form table rather than a string — the compiler is the parity test.
 */
export type Catalog = Record<MessageKey, string> & Record<PluralKey, PluralForms>;