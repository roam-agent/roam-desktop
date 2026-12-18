/**
 * Settings › MCP
 *
 * Split out of `en.ts` only for size: the MCP pane's copy (server rows, scope
 * picker, check pill, the add/edit form) lives here, and `en.ts` spreads it into
 * the one catalogue. A key may live in exactly one part —
 * `scripts/test-i18n.mjs` fails on a duplicate, because a spread would silently
 * let one part win.
 *
 * Two strings here are deliberately *not* prose: `${VAR}` and `!command` are pi's
 * own template syntaxes and are stored and shown exactly as typed, so a
 * translation keeps them verbatim. They look like `{placeholders}` to the
 * interpolator, which leaves an unknown name alone — the pane passes only
 * `{where}`, so the template survives untouched.
 */

export const mcpMessages = {
	// ---- pane head --------------------------------------------------------------
	"mcp.section.servers": "MCP servers",
	"mcp.lead":
		"Servers come from two mcp.json files: the agent dir's (global) and an optional project's .pi/mcp.json, whose entries replace same-named global ones. The list always shows the merged view; writes go to whichever file the scope checkbox selects. A session loads its servers when it starts, so reopen the tab after editing.",
	"mcp.section.creds": "Sign-in records",
	"mcp.creds.hint":
		"OAuth records in this agent dir's mcp-auth.json. Token material never leaves the main process.",
	"mcp.empty.creds": "No stored sign-ins.",
	"mcp.empty.config": "No MCP config to show.",
	"mcp.empty.servers": "No servers configured — \"Add server\" writes the first entry.",

	// ---- scope picker -----------------------------------------------------------
	"mcp.cwd.placeholder": "Project directory (optional)",
	"mcp.scope.local": " write to project file",
	"mcp.scope.tipUnchecked": "Unchecked: writes go to the agent dir's mcp.json",
	"mcp.scope.tipPickFirst": "Pick a project directory first",
	"mcp.option.baseDir": "Base agent dir (~/.pi/agent)",
	"mcp.option.profile": "Profile: {name}",
	"mcp.option.profileDefault": "Profile: {name} · default",

	// ---- toolbar ----------------------------------------------------------------
	"mcp.btn.addServer": "Add server",
	"mcp.btn.browse": "Browse…",
	"mcp.btn.check": "Check connections",
	"mcp.btn.checking": "Checking…",
	"mcp.toolbar.profileTip": "Whose agent dir holds the global config",
	"mcp.toolbar.browseTip": "Pick a project whose .pi/mcp.json joins the view",
	"mcp.toolbar.checkTip": "Connect to every enabled server (starts stdio processes)",
	"mcp.toolbar.reloadTip": "Re-read the config files",

	// ---- paths + errors ---------------------------------------------------------
	"mcp.path.global": "global: {path}",
	"mcp.path.project": "project: {path}",
	"mcp.path.writesHere": "(writes here)",
	"mcp.btn.open": "Open",
	"mcp.btn.openTip": "Open {path}",

	// ---- status pill ------------------------------------------------------------
	"mcp.state.none": "not checked",
	"mcp.state.error": "{state} · error",
	"mcp.state.tools": "{state} · {tools}",

	// ---- server row -------------------------------------------------------------
	"mcp.pill.overridden": "overridden by project",
	"mcp.pill.overrideOnly": "override only",
	"mcp.transport.empty": "(no command or url)",
	"mcp.transport.tip": "{source}\n{kind} · exposure {exposure}",
	"mcp.btn.enable": "Enable",
	"mcp.btn.disable": "Disable",
	"mcp.exposure.tip": "How the model sees this server's tools",
	"mcp.exposure.codemode": "Code mode",
	"mcp.exposure.deferred": "Deferred",
	"mcp.exposure.direct": "Direct",
	"mcp.exposure.hidden": "Hidden",
	"mcp.btn.signIn": "Sign in",
	"mcp.btn.signInTip": "Opens your browser and waits for the OAuth callback (5-minute deadline)",
	"mcp.btn.signOut": "Sign out",
	"mcp.row.editTipExtension": "Registered by an extension — not editable in mcp.json",
	"mcp.cred.expire": "tokens expire {when}",
	"mcp.cred.stored": "tokens stored",
	"mcp.cred.clientOnly": "client registered only",

	// ---- toasts -----------------------------------------------------------------
	"mcp.toast.failed": "MCP: {error}",
	"mcp.toast.checkFailed": "MCP check failed: {error}",
	"mcp.toast.signedIn": "Signed in to {name} — {tools}",
	"mcp.toast.signedOut": "Signed out of {name}",
	"mcp.toast.noCredentials": "{name} had no stored credentials",
	"mcp.toast.saved": "Saved \"{name}\"",
	"mcp.toast.added": "Added \"{name}\"",

	// ---- remove dialog ----------------------------------------------------------
	"mcp.remove.title": "Remove MCP server?",
	"mcp.remove.message":
		"Remove \"{name}\" from {where}? The entry is deleted; stored OAuth credentials are kept (use \"Sign out\" for those).",
	"mcp.remove.projectConfig": "the project config",
	"mcp.remove.agentConfig": "the agent-dir config",

	// ---- add / edit form --------------------------------------------------------
	"mcp.form.addTitle": "Add MCP server",
	"mcp.form.editTitle": "Edit MCP server \"{name}\"",
	"mcp.form.namePlaceholder": "name (letters, digits, _ or -)",
	"mcp.form.nameRequired": "A name is required.",
	"mcp.form.invalidJson": "Invalid JSON: {error}",
	"mcp.form.hint":
		"Writes to {where}. Values may be ${VAR} templates or !command substitutions — they are stored as written and only expand when the server connects.",
	"mcp.form.hintProject": "the project's .pi/mcp.json",
	"mcp.form.hintAgentDir": "the agent dir's mcp.json",
	"mcp.form.add": "Add",
} as const;

/** Plural entries for this surface (same rules as `enPlurals`). */
export const mcpMessagesPlurals = {
	"mcp.tools": { one: "{count} tool", other: "{count} tools" },
} as const;