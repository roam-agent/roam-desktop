/**
 * packages-app.ts — standalone pi package maintenance window (its own
 * top-level window, opened from the app menu: Packages… / ⌘⇧,).
 *
 * pi packages contribute extensions, skills, prompt templates and themes.
 * They live in the base ~/.pi/agent settings + npm dir, so they are shared
 * by every profile and tab (the same declarations `pipi install` writes);
 * this window only manages the global (user-scope) set. Open sessions are
 * offered a restart when a change lands; otherwise changes take effect when
 * a new session starts.
 *
 * Backed by `src/main/packages.ts` (PackageStore); every mutation resolves
 * to the fresh package list, which re-renders the grid.
 */
import "../styles.css";
import { ensureSprite } from "./sprite.ts";

ensureSprite();
import type { PackageDTO, PackageLogEntryDTO, PackageToolsSettingsDTO } from "../../shared/ipc-types.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

type SourceClass = "npm" | "git" | "local";

/** npm package spec: optional @scope/, lowercase name (npm's own rule), optional @version/range. */
const NPM_SPEC_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[^@/\s]+)?$/;
/** Looser npm-ish shape, used only to produce a targeted lowercase error. */
const NPM_LOOSE_RE = /^@?[A-Za-z0-9][\w./-]*$/;

function isLocalPathLike(s: string): boolean {
	return s.startsWith(".") || s.startsWith("~") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith("file:");
}

function isGitLike(s: string): boolean {
	return (
		/^(github|gitlab|bitbucket):/i.test(s) ||
		/^(https?|ssh|git):\/\//i.test(s) ||
		/^[\w.-]+@[\w.-]+:/.test(s) || // user@host:path
		s.endsWith(".git") ||
		/^[\w.-]+\/[\w.-]+(#.+)?$/.test(s) // owner/repo[#ref] shorthand
	);
}

/**
 * Classify an entered source, mirroring the SDK's parseSource order (npm:
 * prefix → npm spec → local path → git), with stricter shape validation so
 * typos surface inline instead of as a failed install.
 */
function classifySource(source: string): { cls: SourceClass; error?: string } {
	const s = source.trim();
	if (!s) return { cls: "local", error: "Source is required." };
	if (/\s/.test(s)) return { cls: "local", error: "Source must not contain whitespace." };
	if (s.startsWith("npm:")) {
		const spec = s.slice(4);
		if (!spec) return { cls: "npm", error: "'npm:' needs a package name after it (e.g. npm:lodash)." };
		if (!NPM_SPEC_RE.test(spec)) return { cls: "npm", error: `Invalid npm package spec '${spec}' — use name or @scope/name, optionally @version.` };
		return { cls: "npm" };
	}
	if (isLocalPathLike(s)) return { cls: "local" };
	if (isGitLike(s)) return { cls: "git" };
	if (NPM_SPEC_RE.test(s)) return { cls: "npm" };
	if (NPM_LOOSE_RE.test(s))
		return { cls: "npm", error: `Invalid npm package name '${s}' — npm names are lowercase; use name, @scope/name, optionally @version.` };
	return {
		cls: "local",
		error: "Unrecognized source — use an npm name (@scope/name@version), a git URL (https://…, git@host:path, or owner/repo), or a local path (./…).",
	};
}

const TOOL_HINTS = {
	npm: "npm isn't available on this machine — npm packages can't be installed. Install Node.js (https://nodejs.org or `brew install node`), or set a manual npm path in the Package tools section, then retry.",
	git: "git isn't available on this machine — git packages can't be installed. Install git (`xcode-select --install` or https://git-scm.com), or set a manual git path in the Package tools section, then retry.",
} as const;

function init(): void {
	const root = document.querySelector<HTMLElement>("#packages-root");
	if (!root) return;

	// Same document column as the Settings window: `.sx-pane` owns the
	// padding, the 720px measure and the top inset, so both windows line up
	// when they sit side by side.
	const content = el("div", "settings-content");
	const pane = el("div", "sx-pane");
	content.append(pane);
	root.append(content);

	// Page header: title + subtitle on the left, the two page actions on the
	// right of the same row (the prototype's `.pk-head`), so the buttons read
	// as actions on the document rather than as a second title line.
	const pkgHeader = el("div", "pkg-header");
	const pkgHeadText = el("div", "pkg-head-text");
	pkgHeadText.append(el("div", "pkg-title", "Packages"));
	const pkgSubtitle = el("div", "pkg-subtitle");
	pkgSubtitle.append("Extensions, skills, prompt templates and themes — installed globally in ");
	pkgSubtitle.append(el("code", "pkg-code", "~/.pi/agent"));
	pkgSubtitle.append(", shared by every profile and tab (the same list ");
	pkgSubtitle.append(el("code", "pkg-code", "pipi"));
	pkgSubtitle.append(" manages). Open sessions are offered a restart when a change lands; otherwise changes take effect when a new session starts.");
	pkgHeadText.append(pkgSubtitle);

	const pkgToolbar = el("div", "pkg-toolbar");
	const pkgAddBtn = el("button", "dialog-btn dialog-btn-primary", "Add package") as HTMLButtonElement;
	const pkgUpdateAllBtn = el("button", "dialog-btn", "Update all") as HTMLButtonElement;
	pkgToolbar.append(pkgAddBtn, pkgUpdateAllBtn);

	pkgHeader.append(pkgHeadText, pkgToolbar);
	pane.append(pkgHeader);
	const pkgStatus = el("div", "pkg-status");
	pkgStatus.style.display = "none"; // shown by the status renderer while an op runs
	const pkgStatusText = el("span", "pkg-status-text");
	// Sits right after the running op's message so the cancel affordance is
	// where the eye already is; hidden whenever no op runs.
	const pkgCancelBtn = el("button", "dialog-btn pkg-status-cancel", "Cancel") as HTMLButtonElement;
	pkgCancelBtn.title = "Cancel the running operation";
	pkgCancelBtn.style.display = "none";
	pkgStatus.append(pkgStatusText, pkgCancelBtn);
	const pkgListBox = el("div", "pkg-list");
	pane.append(pkgStatus, pkgListBox);

	// Activity log: one timestamped line per SDK progress event and per
	// host-level notice. The record lives main-side, so a window closed
	// mid-install replays what happened when it reopens, and every operation
	// resets it when it starts. Copy hands the whole thing to the clipboard.
	const pkgLogBox = el("div", "pkg-log");
	const pkgLogHead = el("div", "pkg-log-head");
	const pkgLogCount = el("span", "pkg-log-count");
	const pkgLogCopyBtn = el("button", "dialog-btn pkg-log-copy", "Copy") as HTMLButtonElement;
	pkgLogCopyBtn.title = "Copy the whole log";
	pkgLogHead.append(el("span", "pkg-log-title", "Activity log"), pkgLogCount, pkgLogCopyBtn);
	const pkgLogLines = el("div", "pkg-log-lines");
	pkgLogLines.setAttribute("role", "log");
	pkgLogLines.setAttribute("aria-live", "polite");
	pkgLogLines.setAttribute("aria-label", "Package activity log");
	const pkgLogEmpty = el("div", "pkg-log-empty", "Nothing yet — installs, updates and their npm/git output land here.");
	pkgLogBox.append(pkgLogHead, pkgLogLines, pkgLogEmpty);
	pane.append(pkgLogBox);

	// Package tools section: where npm/git live (auto-detect on PATH or a manual
	// binary path) with a live resolved/missing pill per tool.
	pane.append(el("div", "settings-section-title", "Package tools"));
	pane.append(
		el(
			"div",
			"settings-hint",
			"Installing npm or git packages shells out to these tools. Auto-detect finds them on PATH; Manual lets you point at a specific binary (its directory is used to run installs).",
		),
	);
	const pkgToolRows = el("div", "pkg-tools");
	const toolStatusEls: Record<"npm" | "git", HTMLSpanElement> = {
		npm: el("span", "pkg-tool-pill") as HTMLSpanElement,
		git: el("span", "pkg-tool-pill") as HTMLSpanElement,
	};
	pane.append(pkgToolRows);

	let pkgBusy = false; // a mutation is running — every entry point is locked
	let pkgCancelling = false; // a cancel was requested, the op hasn't settled yet
	let pkgLoaded = false;
	let pkgList: PackageDTO[] | null = null;
	let pkgTools: { npm: string | null; git: string | null } | null = null;

	const syncCancelBtn = (): void => {
		pkgCancelBtn.style.display = pkgBusy && pkgStatusText.textContent ? "" : "none";
		pkgCancelBtn.disabled = pkgCancelling;
		pkgCancelBtn.textContent = pkgCancelling ? "Cancelling…" : "Cancel";
	};

	const setPkgStatus = (message: string, kind: "info" | "error" = "info"): void => {
		pkgStatusText.textContent = message;
		pkgStatus.classList.toggle("pkg-status-error", kind === "error");
		pkgStatus.style.display = message ? "" : "none";
		syncCancelBtn();
	};

	// ---- Activity log -------------------------------------------------------
	// The main-process store owns the record; this is its view. It is the
	// running operation's tail, so it always follows its newest line.
	const LOG_DOM_LIMIT = 1000;
	let pkgLogShown = 0; // lines in the DOM (capped; the main-side log caps too)

	const formatLogTime = (time: number): string => {
		const d = new Date(time);
		const pad = (n: number): string => String(n).padStart(2, "0");
		return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	};

	const syncLogChrome = (): void => {
		pkgLogEmpty.hidden = pkgLogShown > 0;
		pkgLogCopyBtn.disabled = pkgLogShown === 0;
		pkgLogCount.textContent = pkgLogShown === 0 ? "" : pkgLogShown >= LOG_DOM_LIMIT ? `${LOG_DOM_LIMIT}+ lines` : `${pkgLogShown} ${pkgLogShown === 1 ? "line" : "lines"}`;
	};

	/**
	 * Place a line by its id (ids ascend, so this is an append in the common
	 * case). It also closes the replay race: live lines can arrive while the
	 * initial `packageLog()` fetch is in flight, and the replay must slot in
	 * behind them — and skip the ones already painted — instead of appending
	 * stale history below the newest line.
	 */
	const placeLogLine = (line: HTMLElement, id: number): boolean => {
		const kids = pkgLogLines.children;
		for (let i = kids.length - 1; i >= 0; i--) {
			const kidId = Number((kids[i] as HTMLElement).dataset.id);
			if (kidId === id) return false;
			if (kidId < id) {
				pkgLogLines.insertBefore(line, kids[i + 1] ?? null);
				return true;
			}
		}
		pkgLogLines.prepend(line);
		return true;
	};

	const appendLogLine = (entry: PackageLogEntryDTO): void => {
		const line = el("div", `pkg-log-line pkg-log-${entry.type}`);
		line.dataset.id = String(entry.id);
		if (entry.action) line.dataset.action = entry.action;
		const time = el("span", "pkg-log-time", formatLogTime(entry.time));
		time.title = new Date(entry.time).toLocaleString();
		line.append(time, el("span", "pkg-log-msg", entry.message));
		if (!placeLogLine(line, entry.id)) return; // already painted
		pkgLogShown = pkgLogLines.childElementCount;
		while (pkgLogShown > LOG_DOM_LIMIT) {
			pkgLogLines.firstElementChild?.remove();
			pkgLogShown--;
		}
		syncLogChrome();
		// The log is the running operation's tail: it always follows its newest line.
		pkgLogLines.scrollTop = pkgLogLines.scrollHeight;
	};
	const logPlainText = (): string =>
		Array.from(pkgLogLines.children)
			.map((line) => {
				const kids = (line as HTMLElement).children;
				return `${kids[0]?.textContent ?? ""}\t${kids[1]?.textContent ?? ""}`;
			})
			.join("\n");

	/** Older/sandboxed runtimes have no async clipboard — fall back to a scratch textarea. */
	const copyLogFallback = (text: string): boolean => {
		const area = document.createElement("textarea");
		area.value = text;
		area.setAttribute("readonly", "");
		area.style.position = "fixed";
		area.style.opacity = "0";
		document.body.append(area);
		area.select();
		let ok = false;
		try {
			ok = document.execCommand("copy");
		} catch {
			ok = false;
		}
		area.remove();
		return ok;
	};

	const copyLog = (): void => {
		const text = logPlainText();
		if (!text) return;
		const done = (ok: boolean): void => {
			pkgLogCopyBtn.textContent = ok ? "Copied" : "Copy failed";
			window.setTimeout(() => {
				pkgLogCopyBtn.textContent = "Copy";
			}, 1200);
		};
		const clipboard = navigator.clipboard;
		if (clipboard?.writeText) {
			clipboard.writeText(text).then(
				() => done(true),
				() => done(copyLogFallback(text)),
			);
			return;
		}
		done(copyLogFallback(text));
	};

	pkgLogCopyBtn.addEventListener("click", copyLog);
	syncLogChrome(); // an empty log disables Copy and shows the hint

	const loadLog = (): void => {
		void window.pi.packageLog().then(
			(entries) => {
				for (const entry of entries) appendLogLine(entry);
				syncLogChrome();
			},
			(err) => console.warn("[packages] packageLog failed", err),
		);
	};

	pkgCancelBtn.addEventListener("click", () => {
		if (!pkgBusy || pkgCancelling) return;
		pkgCancelling = true;
		syncCancelBtn();
		// The button label carries the state (the op's own progress messages keep
		// arriving); it settles with PACKAGE_CANCELLED once the killed child exits.
		void window.pi.cancelPackageOp().catch(() => undefined);
	});

	const renderPackages = (list: PackageDTO[]): void => {
		pkgListBox.replaceChildren();
		if (!list.length) {
			// Empty state carries its own CTA instead of relying on the toolbar.
			const empty = el("div", "pkg-empty");
			empty.append(el("div", "pkg-empty-glyph", "📦"));
			empty.append(el("div", "pkg-empty-title", "No packages installed"));
			empty.append(el("div", "pkg-empty-sub", "Add an npm package, a git repo, or a local path — anything `pipi install` accepts."));
			const cta = el("button", "dialog-btn dialog-btn-primary", "Add package") as HTMLButtonElement;
			cta.disabled = pkgBusy; // the running op owns the window
			cta.title = pkgBusy ? LOCKED_HINT : "";
			cta.addEventListener("click", openAddPackageDialog);
			empty.append(cta);
			pkgListBox.append(empty);
			return;
		}
		for (const pkg of list) {
			const row = el("div", "pkg-row");

			const main = el("div", "pkg-row-main");
			const head = el("div", "pkg-row-head");
			head.append(el("span", "pkg-row-source", pkg.source));
			const cls = classifySource(pkg.source).cls;
			head.append(el("span", "pkg-badge pkg-badge-type", cls));
			head.append(el("span", "pkg-badge", pkg.scope === "user" ? "user" : "project"));
			if (pkg.filtered) head.append(el("span", "pkg-badge pkg-badge-filtered", "filtered"));
			main.append(head);

			if (pkg.installedPath) main.append(el("div", "pkg-row-path", pkg.installedPath));
			row.append(main);

			// npm/git ops shell out to those tools — disable when unavailable.
			const toolMissing =
				(cls === "npm" && pkgTools !== null && !pkgTools.npm) || (cls === "git" && pkgTools !== null && !pkgTools.git);

			// One package operation at a time: while one runs, every other row's
			// buttons are off (the store refuses a concurrent op as well).
			const actions = el("div", "pkg-row-actions");
			const updateBtn = el("button", "dialog-btn", "Update") as HTMLButtonElement;
			updateBtn.title = pkgBusy ? LOCKED_HINT : toolMissing ? TOOL_HINTS[cls as "npm" | "git"] : "Upgrade this package";
			updateBtn.disabled = pkgBusy || toolMissing;
			updateBtn.addEventListener("click", () => runPkgOp(`Updating ${pkg.source}`, () => window.pi.updatePackages(pkg.source)));
			const removeBtn = el("button", "dialog-btn dialog-btn-danger", "Remove") as HTMLButtonElement;
			removeBtn.disabled = pkgBusy || toolMissing;
			removeBtn.title = pkgBusy ? LOCKED_HINT : toolMissing ? TOOL_HINTS[cls as "npm" | "git"] : "Remove this package";
			removeBtn.addEventListener("click", () => openRemovePackageDialog(pkg.source));
			actions.append(updateBtn, removeBtn);
			row.append(actions);
			pkgListBox.append(row);
		}
	};

	const LOCKED_HINT = "Wait for the running operation to finish";

	/**
	 * Busy chrome: while an op runs, everything that could start another one is
	 * disabled — the toolbar, the empty-state CTA, and each row's buttons
	 * (re-rendered from `pkgBusy`). The store refuses a concurrent op too, so
	 * this is about the window reading as locked, not the only guard.
	 */
	const setBusyChrome = (): void => {
		pkgAddBtn.disabled = pkgBusy;
		pkgAddBtn.title = pkgBusy ? LOCKED_HINT : "";
		pkgUpdateAllBtn.disabled = pkgBusy || pkgList === null || pkgList.length === 0;
		if (pkgList !== null) renderPackages(pkgList); // rows + empty CTA follow pkgBusy
		syncCancelBtn();
	};

	/** One mutation lifecycle: busy flag + status line, then list refresh. */
	const errorMessage = (err: unknown): string =>
		String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");
	/** Keep in sync with `PACKAGE_CANCELLED` in src/main/packages.ts. */
	const PACKAGE_CANCELLED = "Cancelled.";
	const runPkgOp = (label: string, start: () => Promise<PackageDTO[]>): void => {
		if (pkgBusy) return; // one op at a time — a stray start never queues a second
		pkgBusy = true;
		pkgCancelling = false;
		setBusyChrome();
		setPkgStatus(`${label}…`);
		const settle = (): void => {
			pkgBusy = false;
			pkgCancelling = false;
			setBusyChrome();
		};
		void start().then(
			(list) => {
				pkgList = list;
				pkgLoaded = true;
				settle();
				setPkgStatus("");
			},
			(err) => {
				const message = errorMessage(err);
				settle();
				if (message === PACKAGE_CANCELLED) {
					// A killed install can leave a half-written checkout behind, so
					// re-read rather than trusting the stale list.
					setPkgStatus("Cancelled.");
					refreshPackages();
					return;
				}
				setPkgStatus(message, "error");
			},
		);
	};

	const refreshPackages = (): void => {
		void window.pi
			.listPackages()
			.then((list) => {
				pkgList = list;
				pkgLoaded = true;
				renderPackages(list);
				pkgUpdateAllBtn.disabled = pkgBusy || list.length === 0;
			})
			.catch((err) => {
				console.warn("[packages] listPackages failed", err);
				if (!pkgLoaded)
					pkgListBox.replaceChildren(el("div", "pkg-empty-title", "Couldn't load packages. Check the main process logs."));
			});
	};

	let pkgToolSettings: PackageToolsSettingsDTO | null = null;

	const renderToolStatus = (): void => {
		for (const tool of ["npm", "git"] as const) {
			const status = toolStatusEls[tool];
			const resolved = pkgTools?.[tool];
			if (resolved) {
				status.textContent = `Using ${resolved}`;
				status.className = "pkg-tool-pill pkg-tool-pill-ok";
				status.title = resolved;
			} else if (pkgTools === null) {
				status.textContent = "Checking…";
				status.className = "pkg-tool-pill";
				status.title = "";
			} else {
				// Full remediation hint lives in the tooltip (install command / set a manual path).
				status.textContent = "Not found";
				status.className = "pkg-tool-pill pkg-tool-pill-missing";
				status.title = TOOL_HINTS[tool];
			}
		}
	};

	const renderToolRows = (): void => {
		pkgToolRows.replaceChildren();
		for (const tool of ["npm", "git"] as const) {
			const setting = pkgToolSettings?.[tool] ?? { mode: "auto" as const, path: "" };
			const row = el("div", "pkg-tool-row");
			row.append(el("span", "pkg-tool-name", tool));
			const select = el("select", "form-input") as HTMLSelectElement;
			for (const [value, label] of [
				["auto", "Auto-detect (PATH)"],
				["manual", "Manual path"],
			] as const) {
				const option = el("option", undefined, label) as HTMLOptionElement;
				option.value = value;
				select.append(option);
			}
			select.value = setting.mode;
			row.append(select);
			// The path box only exists in Manual mode — in Auto it would be a
			// permanently disabled input squatting in the layout.
			const input = el("input", "form-input pkg-tool-path") as HTMLInputElement;
			input.placeholder = `/path/to/${tool}`;
			input.value = setting.path;
			input.style.display = setting.mode === "manual" ? "" : "none";
			row.append(input, toolStatusEls[tool]);
			pkgToolRows.append(row);

			// Persist the setting main-side (roam block), then re-probe with the
			// new config so the status row and Add-dialog gating reflect it.
			const save = (next: { mode: "auto" | "manual"; path: string }): void => {
				pkgToolSettings = { ...pkgToolSettings, [tool]: next } as PackageToolsSettingsDTO;
				window.pi.setPackageTools({ [tool]: next }).then(
					() => refreshTools(),
					(err) => setPkgStatus(errorMessage(err), "error"),
				);
			};
			let pathSaveTimer: ReturnType<typeof setTimeout> | undefined;
			select.addEventListener("change", () => {
				const mode = select.value === "manual" ? "manual" : "auto";
				input.style.display = mode === "manual" ? "" : "none";
				if (mode === "manual") input.focus();
				save({ mode, path: mode === "manual" ? input.value.trim() : "" });
			});
			input.addEventListener("input", () => {
				if (input.style.display === "none") return;
				clearTimeout(pathSaveTimer);
				pathSaveTimer = setTimeout(() => save({ mode: "manual", path: input.value.trim() }), 400);
			});
		}
	};

	const refreshTools = (): void => {
		void window.pi
			.checkPackageTools()
			.then((tools) => {
				pkgTools = tools;
				renderToolStatus();
				if (pkgList !== null) renderPackages(pkgList); // re-gate per-card buttons
			})
			.catch((err) => console.warn("[packages] checkPackageTools failed", err));
	};

	const loadToolSettings = (): void => {
		void window.pi.getSettings().then(
			(settings) => {
				pkgToolSettings =
					settings.packageTools ??
					({ npm: { mode: "auto", path: "" }, git: { mode: "auto", path: "" } } satisfies PackageToolsSettingsDTO);
				renderToolRows();
				refreshTools();
			},
			(err) => console.warn("[packages] getSettings failed", err),
		);
	};

	const openAddPackageDialog = (): void => {
		if (pkgBusy) return; // the running op owns the window
		document.querySelector(".dialog-overlay")?.remove();
		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-form");
		box.append(el("div", "dialog-title", "Add package"));
		box.append(el("div", "dialog-message", "An npm package, a git repo, or a local path — anything `pipi install` accepts."));
		const row = el("label", "form-row");
		row.append(el("span", "form-label", "Source"));
		const input = el("input", "form-input") as HTMLInputElement;
		input.placeholder = "npm:@scope/pkg, github.com/user/repo, or ./local/path";
		row.append(input);
		const errorRow = el("div", "form-error");
		// Live warning below the input when the entered source needs a tool that
		// isn't available (npm/git missing or a bad manual path).
		const warnRow = el("div", "form-error");
		const syncWarn = (): void => {
			const { cls } = classifySource(input.value.trim());
			warnRow.textContent = cls !== "local" && pkgTools !== null && !pkgTools[cls] ? TOOL_HINTS[cls] : "";
		};
		input.addEventListener("input", () => {
			errorRow.textContent = "";
			syncWarn();
		});
		const buttons = el("div", "dialog-buttons");
		const install = el("button", "dialog-btn dialog-btn-primary", "Install");
		const cancel = el("button", "dialog-btn", "Cancel");
		const submit = (): void => {
			const source = input.value.trim();
			const { cls, error } = classifySource(source);
			if (error) {
				errorRow.textContent = error;
				return;
			}
			if (pkgList?.some((pkg) => pkg.source === source)) {
				errorRow.textContent = "'" + source + "' is already installed.";
				return;
			}
			if (cls !== "local" && pkgTools !== null && !pkgTools[cls]) {
				errorRow.textContent = TOOL_HINTS[cls];
				syncWarn();
				return;
			}
			overlay.remove();
			runPkgOp(`Installing ${source}`, () => window.pi.installPackage(source));
		};
		install.addEventListener("click", submit);
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") submit();
			if (e.key === "Escape") overlay.remove();
		});
		cancel.addEventListener("click", () => overlay.remove());
		buttons.append(install, cancel);
		box.append(row, warnRow, errorRow, buttons);
		overlay.append(box);
		overlay.addEventListener("mousedown", (e) => {
			if (e.target === overlay) overlay.remove();
		});
		document.body.append(overlay);
		input.focus();
	};

	const openRemovePackageDialog = (source: string): void => {
		if (pkgBusy) return; // the running op owns the window
		document.querySelector(".dialog-overlay")?.remove();
		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-form");
		box.append(el("div", "dialog-title", "Remove package?"));
		box.append(el("div", "dialog-message", `Remove ${source}? Its declaration and checkout under ~/.pi/agent are deleted.`));
		const buttons = el("div", "dialog-buttons");
		const remove = el("button", "dialog-btn dialog-btn-danger", "Remove");
		remove.addEventListener("click", () => {
			overlay.remove();
			runPkgOp(`Removing ${source}`, () => window.pi.removePackage(source));
		});
		const cancel = el("button", "dialog-btn", "Cancel");
		cancel.addEventListener("click", () => overlay.remove());
		buttons.append(remove, cancel);
		box.append(buttons);
		overlay.append(box);
		overlay.addEventListener("mousedown", (e) => {
			if (e.target === overlay) overlay.remove();
		});
		document.body.append(overlay);
	};

	pkgAddBtn.addEventListener("click", openAddPackageDialog);
	pkgUpdateAllBtn.addEventListener("click", () => runPkgOp("Updating all packages", () => window.pi.updatePackages()));
	// Every line the main-process store records lands here: SDK progress events
	// plus host notices (failures, cancellation, close refusals).
	window.pi.onPackagesLog((entry) => {
		appendLogLine(entry);
		// The status line mirrors the running op's newest event (the log keeps the
		// history); host notices are not op progress.
		if (pkgBusy && entry.type !== "notice") setPkgStatus(entry.message, entry.type === "error" ? "error" : "info");
	});
	// Every operation resets the log when it starts (main-side record included).
	window.pi.onPackagesLogClear(() => {
		pkgLogLines.replaceChildren();
		pkgLogShown = 0;
		syncLogChrome();
	});

	refreshPackages();
	refreshTools();
	renderToolRows(); // defaults until loadToolSettings replaces them with the persisted config
	loadToolSettings();
	loadLog();
	// Re-list and re-probe tools when the window regains focus (e.g. after the
	// user installs Node/git and restarts... or runs `pipi` alongside).
	window.addEventListener("focus", () => {
		refreshPackages();
		refreshTools();
	});
}

init();
