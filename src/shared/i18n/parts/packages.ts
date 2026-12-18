/**
 * Settings › Packages
 *
 * Split out of `en.ts` only for size: the Packages pane's copy (installed rows,
 * the activity log, the add/update dialogs) lives here, and `en.ts` spreads it
 * into the one catalogue. A key may live in exactly one part —
 * `scripts/test-i18n.mjs` fails on a duplicate, because a spread would silently
 * let one part win.
 *
 * Two kinds of string here are deliberately *not* prose and stay untranslated in
 * the code: npm/git spec examples (`npm:@scope/pkg`) and the `pipi install`
 * command name. They are pi's own vocabulary, not ours to translate.
 */

export const packagesMessages = {
	// ---- toolbar ----------------------------------------------------------------
	"pkg.btn.add": "Add package",
	"pkg.btn.updateAll": "Update all",
	"pkg.btn.cancel": "Cancel",
	"pkg.cancel.tip": "Cancel the running operation",
	"pkg.cancel.cancelling": "Cancelling…",

	"pkg.section.installed": "Installed",

	// ---- activity log -----------------------------------------------------------
	"pkg.log.title": "Activity log",
	"pkg.log.copy": "Copy",
	"pkg.log.copied": "Copied",
	"pkg.log.copyFailed": "Copy failed",
	"pkg.log.copyTip": "Copy the whole log",
	"pkg.log.aria": "Package activity log",
	"pkg.log.empty": "Nothing yet — installs, updates and their npm/git output land here.",

	// ---- package tools ----------------------------------------------------------
	"pkg.section.tools": "Package tools",
	"pkg.tools.hint":
		"Installing npm or git packages shells out to these tools. Auto-detect finds them on PATH; Manual lets you point at a specific binary (its directory is used to run installs).",
	"pkg.tools.auto": "Auto-detect (PATH)",
	"pkg.tools.manual": "Manual path",
	"pkg.tools.using": "Using {path}",
	"pkg.tools.checking": "Checking…",
	"pkg.tools.notFound": "Not found",
	"pkg.tools.npmHint":
		"npm isn't available on this machine — npm packages can't be installed. Install Node.js (https://nodejs.org or `brew install node`), or set a manual npm path in the Package tools section, then retry.",
	"pkg.tools.gitHint":
		"git isn't available on this machine — git packages can't be installed. Install git (`xcode-select --install` or https://git-scm.com), or set a manual git path in the Package tools section, then retry.",

	// ---- installed rows ---------------------------------------------------------
	"pkg.empty.title": "No packages installed",
	"pkg.empty.sub": "Add an npm package, a git repo, or a local path — anything `pipi install` accepts.",
	"pkg.badge.user": "user",
	"pkg.badge.project": "project",
	"pkg.badge.filtered": "filtered",
	"pkg.btn.update": "Update",
	"pkg.btn.remove": "Remove",
	"pkg.tip.update": "Upgrade this package",
	"pkg.tip.remove": "Remove this package",
	"pkg.tip.locked": "Wait for the running operation to finish",
	"pkg.loadFailed": "Couldn't load packages. Check the main process logs.",

	// ---- operation status lines -------------------------------------------------
	"pkg.status.updating": "Updating {source}",
	"pkg.status.updatingAll": "Updating all packages",
	"pkg.status.installing": "Installing {source}",
	"pkg.status.removing": "Removing {source}",
	"pkg.status.cancelled": "Cancelled.",

	// ---- add / remove dialogs ---------------------------------------------------
	"pkg.add.title": "Add package",
	"pkg.add.message": "An npm package, a git repo, or a local path — anything `pipi install` accepts.",
	"pkg.add.label": "Source",
	"pkg.add.placeholder": "npm:@scope/pkg, github.com/user/repo, or ./local/path",
	"pkg.add.install": "Install",
	"pkg.add.alreadyInstalled": "\"{source}\" is already installed.",
	"pkg.remove.title": "Remove package?",
	"pkg.remove.message": "Remove {source}? Its declaration and checkout under ~/.pi/agent are deleted.",

	// ---- source classifier errors -----------------------------------------------
	"pkg.src.required": "Source is required.",
	"pkg.src.whitespace": "Source must not contain whitespace.",
	"pkg.src.npmPrefixEmpty": "\"npm:\" needs a package name after it (e.g. npm:lodash).",
	"pkg.src.npmInvalid": "Invalid npm package spec \"{spec}\" — use name or @scope/name, optionally @version.",
	"pkg.src.npmLowercase": "Invalid npm package name \"{source}\" — npm names are lowercase; use name, @scope/name, optionally @version.",
	"pkg.src.unrecognized":
		"Unrecognized source — use an npm name (@scope/name@version), a git URL (https://…, git@host:path, or owner/repo), or a local path (./…).",
} as const;

/** Plural entries for this surface (same rules as `enPlurals`). */
export const packagesMessagesPlurals = {
	"pkg.log.lines": { one: "{count} line", other: "{count} lines" },
} as const;