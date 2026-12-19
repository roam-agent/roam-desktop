/**
 * Settings window
 *
 * Split out of `en.ts` only for size: the renderer's every pane, profile form, MCP and packages strings live here, the
 * shell's chrome there, and `en.ts` spreads every part into the one catalogue.
 * A key may live in exactly one part — `scripts/test-i18n.mjs` fails on a
 * duplicate, because a spread would silently let one part win.
 */

export const settingsMessages = {
	// ---- the window's own chrome ------------------------------------------------
	"set.search": "Search settings",
	"set.noMatch": "No setting matches",
	"set.settingsLiveIn": "Settings live in",
	"set.group.general": "General",
	"set.group.sessions": "Sessions",
	"set.group.network": "Network",
	"set.group.extensions": "Extensions",
	"set.group.about": "About",

	// ---- nav rows (id ↔ title, so the registry is never keyed by a translation) ---
	"set.pane.appearance": "Appearance",
	"set.paneSub.appearance": "How the workspace looks.",
	"set.pane.language": "Language",
	"set.paneSub.language": "The one this window speaks, and the one the microphone hears.",
	"set.pane.permissions": "Permissions",
	"set.paneSub.permissions": "What new sessions may do without asking.",
	"set.pane.compaction": "Compaction",
	"set.paneSub.compaction": "When the context window fills, older turns are summarised.",
	"set.pane.profiles": "Profiles",
	"set.paneSub.profiles":
		"Providers, keys and the models each one may run. New tabs resolve a profile from their folder.",
	"set.pane.editors": "Editors",
	"set.paneSub.editors": "Where the editor chord sends the draft.",
	"set.pane.shortcuts": "Shortcuts",
	"set.paneSub.shortcuts": "Every chord the window listens for.",
	"set.pane.remote": "Remote",
	"set.paneSub.remote": "Let other Roam Desktops on this network control this one — with a token you grant here.",
	"set.pane.mcp": "MCP",
	"set.paneSub.mcp": "Model Context Protocol servers available to every session.",
	"set.pane.packages": "Packages",
	"set.paneSub.packages":
		"Installed pi packages (extensions, skills, themes) and the npm/git tools they shell out to.",
	"set.pane.about": "About Roam",
	"set.paneSub.about": "Version, SDK and where settings live.",

	// ---- Appearance › Theme ------------------------------------------------------
	"set.theme": "Theme",
	"set.theme.dark": "Midnight",
	"set.theme.light": "Daylight",
	"set.theme.system": "System",
	"set.theme.hint":
		"System follows the macOS appearance. ⌘⇧L and the rail button cycle System → Daylight → Midnight.",

	// ---- Language ----------------------------------------------------------------
	"set.language.interface": "Interface",
	"set.language.label": "Interface language",
	"set.language.sub": "Applies to this window, the chat and the menu bar the moment you pick it — no restart.",
	"set.language.system": "Follow the system",
	"set.language.systemHint": "Uses the machine's language, {language}, when Roam speaks it; English otherwise.",
	"set.language.pinnedHint": "Every window and new session speaks {language} from now on.",
	"set.language.aria": "Interface language",

	// ---- Appearance › Panels ----------------------------------------------------
	"set.panels": "Panels",
	"set.panels.history": "History panel",
	"set.panels.files": "File tree",
	"set.panels.folded": "folded",
	"set.panels.rowSub": "Width and folded state are remembered; drag the divider to resize.",

	// ---- Permissions ------------------------------------------------------------
	"set.perm": "New sessions start in",
	"set.perm.recommended": "recommended",
	"set.perm.plan": "Read only",
	"set.perm.planSub": "Files can be opened; writes and commands are refused.",
	"set.perm.auto": "Ask before edits",
	"set.perm.autoSub": "Every write and command waits for approval. The safe default.",
	"set.perm.acceptEdits": "Auto-edit files",
	"set.perm.acceptEditsSub": "File edits run freely; commands and network calls still ask.",
	"set.perm.bypass": "Bypass permissions",
	"set.perm.bypassSub": "Everything runs unattended. Only use in a sandbox you trust.",
	"set.perm.hint": "Open tabs keep the mode they already run under; this only seeds new sessions.",

	// ---- Compaction -------------------------------------------------------------
	"set.compaction.auto": "Auto-compaction",
	"set.compaction.autoSub": "Summarise older turns before the context window fills up.",
	"set.compaction.noCap": "No cap",
	"set.compaction.trigger": "Trigger at",
	"set.compaction.triggerSub": "Share of the model window that fills before a summary runs.",
	"set.compaction.floor": "Keep at least",
	"set.compaction.floorSub": "The context never compacts below this many tokens.",
	"set.compaction.cap": "Window cap",
	"set.compaction.capSub": "Ignore model windows larger than this when budgeting.",
	"set.compaction.hint":
		"Threshold, floor and cap are shared with the pipi CLI through ~/.pi/agent/settings.json.",

	// ---- Editors ----------------------------------------------------------------
	"set.editor": "External editor",
	"set.editor.reset": "Reset",
	"set.editor.resetTip": "Restore this editor's command",
	"set.editor.command": "Command",
	"set.editor.commandSub": "Opened with ⌘⌥E; anything the shell can run works.",
	"set.editor.hint":
		"Only editors that block until the file closes can be used — the draft is re-read on exit.",

	// ---- Language › Dictation ---------------------------------------------------
	"set.dictation": "Dictation",
	"set.dictation.listenIn": "Listen in",
	"set.dictation.listenInSub": "Language the composer's microphone recognises.",
	"set.dictation.auto": "Follow the system",
	"set.dictation.aria": "Dictation language",
	"set.dictation.noEngine": "This platform has no dictation engine installed.",
	"set.dictation.probed": "A take is tried in {names} — whichever one heard words keeps it.",
	"set.dictation.one": "Listening in {language}: this machine is set up for one dictation language.",
	"set.dictation.pinned": "Pinned to {language}: a take is never tried in another language.",
	"set.listAnd": "{head} and {last}",

	// ---- Shortcuts --------------------------------------------------------------
	"set.keys.general": "General",
	"set.keys.sessions": "Sessions",
	"set.keys.composer": "Composer",
	"set.keys.palette": "Command palette",
	"set.keys.settings": "Settings",
	"set.keys.packages": "Packages (Extensions)",
	"set.keys.toggleTheme": "Toggle theme",
	"set.keys.newSession": "New session",
	"set.keys.closeTab": "Close tab",
	"set.keys.searchMessages": "Search messages",
	"set.keys.toggleHistory": "Toggle history panel",
	"set.keys.send": "Send",
	"set.keys.newLine": "New line",
	"set.keys.recall": "Recall a prompt",
	"set.keys.editDraft": "Open draft in the editor",
	"set.keys.hint": "Chords render per platform; the palette lists every command with its chord.",

	// ---- About ------------------------------------------------------------------
	"set.about.window": "About window",
	"set.about.tagline": "An agent workspace for your code.",
	"set.about.settings": "Settings",

	// ---- Profiles ---------------------------------------------------------------
	"set.profiles.lead": "Each profile is a provider, a key and the models it may run.",
	"set.profiles.new": "New profile",
	"set.profiles.default": "default",
	"set.profiles.removeModel": "Remove model",
	"set.profiles.removeModelAria": "Remove {model}",
	"set.profiles.addModelPlaceholder": "add a model id — pick or type any",
	"set.profiles.add": "Add",
	"set.profiles.addTip": "Add this model",
	"set.profiles.capTip": "A profile keeps up to three models",
	"set.profiles.noProvider": "no provider",
	"set.profiles.tokenSaved": "token saved",
	"set.profiles.noToken": "no token",
	"set.profiles.makeDefault": "Make default",
	"set.profiles.edit": "Edit",
	"set.profiles.delete": "Delete",
	"set.profiles.noModels": "No models configured yet",
	"set.profiles.emptyTitle": "No profiles yet",
	"set.profiles.emptySub": "A profile is a provider, credentials and the models it may run.",
	"set.profiles.createFirst": "Create the first profile",

	// ---- the profile form (create / edit / delete) ------------------------------
	"set.pf.newTitle": "New Profile",
	"set.pf.editTitle": "Edit Profile: {name}",
	"set.pf.deleteTitle": "Delete Profile: {name}?",
	"set.pf.deleteBody":
		"This removes the profile and its materialized agent dir at ~/.pi/pi-hub/profiles/{name}. Sessions are shared and stay intact.",
	"set.pf.missing": "Profile '{name}' no longer exists.",
	"set.pf.identity": "Identity",
	"set.pf.name": "Name",
	"set.pf.namePlaceholder": "my-profile",
	"set.pf.nameLocked": "Names cannot be changed from this form",
	"set.pf.nameSignedIn": "Signed-in profile name cannot change until saved",
	"set.pf.provider": "Provider",
	"set.pf.inherit": "(inherit default)",
	"set.pf.customProvider": "{provider} (custom)",
	"set.pf.models": "Models",
	"set.pf.addModel": "+ Add model",
	"set.pf.addModelRow": "Add another model row",
	"set.pf.maxModels": "A profile can have at most 3 models.",
	"set.pf.modelPlaceholder": "model id — pick or type any",
	"set.pf.modelDefaultTip": "Default model",
	"set.pf.modelDefaultBadge": "default",
	"set.pf.modelRemoveTip": "Remove this model",
	"set.pf.modelFoot": "First row is the default · right-click a model to set it",
	"set.pf.credentials": "Credentials",
	"set.pf.apiKey": "API key",
	"set.pf.tokenPlaceholder": "API key (optional)",
	"set.pf.tokenStoredPlaceholder": "(stored — type to replace, 'clear' to remove)",
	"set.pf.tokenStoredHint": "API key stored — type to replace, 'clear' to remove.",
	"set.pf.urlPlaceholder": "https://… (base URL override, optional)",
	"set.pf.or": "or",
	"set.pf.providerSignIn": "Provider sign-in",
	"set.pf.signIn": "Sign in with provider",
	"set.pf.signedIn": "Signed in via {provider} — API key and Base URL are ignored.",
	"set.pf.selectProviderFirst": "Select a provider first.",
	"set.pf.nameRequired": "Name is required.",
	"set.pf.waiting": "Waiting for the sign-in flow…",
	"set.pf.submit": "Submit",
} as const;

/** Plural entries for this surface (same rules as `enPlurals`). */
export const settingsMessagesPlurals = {
} as const;
