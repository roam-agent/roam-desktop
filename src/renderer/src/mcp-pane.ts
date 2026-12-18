/**
 * Settings → MCP pane: the desktop front end for the SDK's MCP API, served by
 * src/main/mcp.ts. One merged view of the two files pi loads — the selected
 * profile's (or the base agent dir's) global `mcp.json` and an optional
 * project's `.pi/mcp.json`, whose same-named entries override the global ones.
 *
 * The pane only ever paints what main returned: add / edit (raw JSON with live
 * `validateMcpServer` feedback), enable / disable, exposure, connection check,
 * OAuth sign in / out, remove, and the stored-credential summary. Config
 * crosses IPC **raw** — `${VAR}` and `!cmd` templates are shown and written as
 * spelled (pi expands them only when a server connects) and credentials carry
 * no secret material. Every mutation resolves to a fresh snapshot, so a row is
 * never left displaying a state the disk disagrees with.
 *
 * Every label is read through `t()` at build time: the pane is rebuilt from
 * scratch when the language changes, so nothing in here has to relabel itself.
 */

import type {
	McpCheckResultDTO,
	McpCredentialDTO,
	McpServerDTO,
	McpSnapshotDTO,
	McpStatusDTO,
	McpTargetDTO,
	ProfilesDataDTO,
} from "../../shared/ipc-types.ts";
import { getLocale, t, tn } from "../../shared/i18n/index.ts";
import type { MessageKey } from "../../shared/i18n/en.ts";
import { notify, installFocusTrap } from "./dialogs.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

const errText = (err: unknown): string => String((err as Error)?.message ?? err);

/** Server-level exposure values pi accepts (the SDK's default is "codemode"). */
const EXPOSURES = ["codemode", "deferred", "direct", "hidden"] as const;

/** What each exposure means, keyed by the value the SDK stores: the `<option>`
 *  carries the value and the label separately, so a translated label can never
 *  reach `mcpPatch` as if it were a setting. */
const EXPOSURE_LABELS: Record<(typeof EXPOSURES)[number], MessageKey> = {
	codemode: "mcp.exposure.codemode",
	deferred: "mcp.exposure.deferred",
	direct: "mcp.exposure.direct",
	hidden: "mcp.exposure.hidden",
};

export function buildMcpPane(): HTMLElement {
	const pane = el("div", "settings-pane");

	const state = {
		/** "" = base agent dir (~/.pi/agent) — the one `pipi` uses. */
		profile: "",
		/** "" = no project file participates in the view. */
		cwd: "",
		/** true = writes go to <cwd>/.pi/mcp.json instead of the agent dir. */
		local: false,
		snapshot: null as McpSnapshotDTO | null,
		statuses: null as Record<string, McpStatusDTO> | null,
		credentials: [] as McpCredentialDTO[],
		checking: false,
		/** Server with an in-flight row action (its buttons go dead meanwhile). */
		busy: "",
	};
	let profiles: ProfilesDataDTO | null = null;

	const profileSelect = el("select", "form-input mcp-profile") as HTMLSelectElement;
	const cwdInput = el("input", "form-input mcp-cwd") as HTMLInputElement;
	cwdInput.placeholder = t("mcp.cwd.placeholder");
	const localCheck = el("input") as HTMLInputElement;
	localCheck.type = "checkbox";
	const scopeLabel = el("label", "mcp-scope");
	scopeLabel.append(localCheck, el("span", undefined, t("mcp.scope.local")));
	scopeLabel.title = t("mcp.scope.tipUnchecked");
	const pathsEl = el("div", "settings-caption mcp-paths");
	const noteEl = el("div", "settings-hint mcp-note");
	const errorsEl = el("div", "form-error mcp-errors");
	const listEl = el("div", "mcp-list");
	const credsEl = el("div", "mcp-creds");
	const checkBtn = el("button", "dialog-btn", t("mcp.btn.check")) as HTMLButtonElement;
	const addBtn = el("button", "dialog-btn dialog-btn-primary", t("mcp.btn.addServer")) as HTMLButtonElement;
	const browseBtn = el("button", "dialog-btn", t("mcp.btn.browse")) as HTMLButtonElement;
	const reloadBtn = el("button", "dialog-btn", "⟳") as HTMLButtonElement;

	/** What the pane is pointed at. A cwd is only sent when one was picked:
	 *  omitted, the SDK falls back to process.cwd() — "/" in a packaged app. */
	function target(): McpTargetDTO {
		const value: McpTargetDTO = {};
		if (state.profile) value.profile = state.profile;
		if (state.cwd) value.cwd = state.cwd;
		// The project file needs a project; never write relative to nothing.
		if (state.local && state.cwd) value.local = true;
		return value;
	}

	function option(value: string, label: string, selected: boolean): HTMLOptionElement {
		const node = el("option", undefined, label) as HTMLOptionElement;
		node.value = value;
		node.selected = selected;
		return node;
	}

	function pill(text: string, cls = ""): HTMLElement {
		return el("span", `mcp-pill${cls ? ` ${cls}` : ""}`, text);
	}

	/** Live pill from the last Check run — "not checked" until one has run. */
	function statusPill(name: string): HTMLElement {
		const status = state.statuses?.[name];
		if (!status) return pill(t("mcp.state.none"), "mcp-state-none");
		const node = pill(
			status.error
				? t("mcp.state.error", { state: status.state })
				: t("mcp.state.tools", { state: status.state, tools: tn("mcp.tools", status.tools.length) }),
			`mcp-state-${status.state}`,
		);
		node.title = status.error ?? (status.tools.length ? status.tools.join("\n") : "");
		return node;
	}

	async function refresh(): Promise<void> {
		try {
			state.snapshot = await window.pi.mcpSnapshot(target());
		} catch (err) {
			state.snapshot = null;
			notify(t("mcp.toast.failed", { error: errText(err) }), "error");
		}
		// A malformed mcp-auth.json must not hide the server list, so credentials
		// are read on their own terms.
		try {
			state.credentials = await window.pi.mcpCredentials(target());
		} catch (err) {
			state.credentials = [];
			console.warn("[settings] MCP credential list failed", err);
		}
		render();
	}

	async function runCheck(): Promise<void> {
		if (state.checking) return;
		state.checking = true;
		render();
		let result: McpCheckResultDTO | null = null;
		try {
			result = await window.pi.mcpCheck(target());
		} catch (err) {
			notify(t("mcp.toast.checkFailed", { error: errText(err) }), "error");
		}
		state.checking = false;
		if (!result) return;
		state.statuses = Object.fromEntries(result.statuses.map((status) => [status.name, status]));
		render();
		for (const error of result.errors) notify(t("mcp.toast.failed", { error }), "warning");
	}

	function isSnapshot(value: unknown): value is McpSnapshotDTO {
		return typeof value === "object" && value !== null && Array.isArray((value as { servers?: unknown }).servers);
	}

	/** One mutation: mark the row busy, apply it, paint the snapshot it returns. */
	async function action(name: string, run: () => Promise<unknown>): Promise<void> {
		if (state.busy) return;
		state.busy = name;
		render();
		try {
			const result = await run();
			if (isSnapshot(result)) state.snapshot = result;
			else await refresh();
		} catch (err) {
			notify(t("mcp.toast.failed", { error: errText(err) }), "error");
			// A failure can still have touched the file (a rejected write, an
			// aborted sign-in) — repaint from disk, not from optimism.
			await refresh();
		}
		state.busy = "";
		render();
	}

	function render(): void {
		// Profile names arrive asynchronously and change as profiles are edited,
		// so the selector is rebuilt only when its contents actually differ.
		const names = Object.keys(profiles?.profiles ?? {}).sort((a, b) => a.localeCompare(b));
		const signature = `${names.join(",")}|${profiles?.default ?? ""}|${state.profile}`;
		if (profileSelect.dataset.signature !== signature) {
			profileSelect.dataset.signature = signature;
			profileSelect.replaceChildren(
				option("", t("mcp.option.baseDir"), state.profile === ""),
				...names.map((name) =>
					option(
						name,
						name === profiles?.default
							? t("mcp.option.profileDefault", { name })
							: t("mcp.option.profile", { name }),
						name === state.profile,
					),
				),
			);
		}
		if (cwdInput.value !== state.cwd) cwdInput.value = state.cwd;
		localCheck.checked = state.local && Boolean(state.cwd);
		localCheck.disabled = !state.cwd;
		scopeLabel.title = state.cwd ? t("mcp.scope.tipUnchecked") : t("mcp.scope.tipPickFirst");
		checkBtn.disabled = state.checking;
		checkBtn.textContent = state.checking ? t("mcp.btn.checking") : t("mcp.btn.check");

		const snap = state.snapshot;
		pathsEl.replaceChildren();
		if (snap) {
			const writingProject = state.local && state.cwd;
			pathsEl.append(
				el("span", "mcp-path", t("mcp.path.global", { path: snap.paths.global })),
				openFileBtn(snap.paths.global),
				el(
					"span",
					"mcp-path",
					t("mcp.path.project", { path: snap.paths.project }) + (writingProject ? t("mcp.path.writesHere") : ""),
				),
				openFileBtn(snap.paths.project),
			);
		}
		noteEl.hidden = !snap?.note;
		noteEl.textContent = snap?.note ?? "";
		errorsEl.replaceChildren();
		errorsEl.hidden = !snap || snap.errors.length === 0;
		for (const error of snap?.errors ?? []) errorsEl.append(el("div", "mcp-error", error));

		listEl.replaceChildren();
		if (!snap) {
			listEl.append(el("div", "settings-empty", t("mcp.empty.config")));
		} else if (snap.servers.length === 0) {
			listEl.append(el("div", "settings-empty", t("mcp.empty.servers")));
		} else {
			for (const server of snap.servers) listEl.append(row(server));
		}

		credsEl.replaceChildren();
		if (state.credentials.length === 0) credsEl.append(el("div", "settings-empty", t("mcp.empty.creds")));
		for (const credential of state.credentials) {
			const rowEl = el("div", "mcp-cred");
			rowEl.append(
				el("code", "mcp-cred-key", credential.key),
				pill(
					credential.hasTokens
						? credential.tokensExpireAt
							? t("mcp.cred.expire", {
									when: new Date(credential.tokensExpireAt).toLocaleString(getLocale()),
								})
							: t("mcp.cred.stored")
						: t("mcp.cred.clientOnly"),
				),
			);
			credsEl.append(rowEl);
		}
	}

	/** shell.openPath resolves to "" on success, an error string otherwise — a
	 *  file that was never written counts as missing, which is what we show. */
	function openFileBtn(path: string): HTMLButtonElement {
		const btn = el("button", "dialog-btn mcp-mini-btn", t("mcp.btn.open")) as HTMLButtonElement;
		btn.title = t("mcp.btn.openTip", { path });
		btn.addEventListener("click", () => {
			void window.pi.openPath(path).then((result) => {
				if (result) notify(result, "error");
			});
		});
		return btn;
	}

	function rowBtn(label: string, disabled: boolean, onClick: () => void, cls = "", title = ""): HTMLButtonElement {
		const btn = el("button", `dialog-btn${cls ? ` ${cls}` : ""}`, label) as HTMLButtonElement;
		btn.disabled = disabled;
		if (title) btn.title = title;
		btn.addEventListener("click", onClick);
		return btn;
	}

	function row(server: McpServerDTO): HTMLElement {
		const node = el("div", "mcp-row");
		if (!server.enabled) node.classList.add("mcp-row-off");
		const busy = state.busy === server.name;
		if (busy) node.classList.add("mcp-row-busy");
		// Extension-registered servers live in code, not in mcp.json.
		const editable = server.scope !== "extension";

		const head = el("div", "mcp-row-head");
		head.append(el("span", "mcp-name", server.name));
		if (server.scope !== "global") head.append(pill(server.scope));
		if (server.overridden) head.append(pill(t("mcp.pill.overridden")));
		if (server.kind === "override") head.append(pill(t("mcp.pill.overrideOnly")));
		head.append(statusPill(server.name));

		const transport = el("div", "mcp-transport", server.transport || t("mcp.transport.empty"));
		transport.title = t("mcp.transport.tip", {
			source: server.source,
			kind: server.kind,
			exposure: server.exposure,
		});

		const actions = el("div", "mcp-actions");
		actions.append(
			rowBtn(server.enabled ? t("mcp.btn.disable") : t("mcp.btn.enable"), !editable || busy, () => {
				void action(server.name, () => window.pi.mcpPatch(server.name, { enabled: !server.enabled }, "auto", target()));
			}),
		);

		const exposure = el("select", "form-input mcp-exposure") as HTMLSelectElement;
		for (const value of EXPOSURES) exposure.append(option(value, t(EXPOSURE_LABELS[value]), server.exposure === value));
		exposure.disabled = !editable || busy;
		exposure.title = t("mcp.exposure.tip");
		exposure.addEventListener("change", () => {
			if (exposure.value === server.exposure) return;
			void action(server.name, () => window.pi.mcpPatch(server.name, { exposure: exposure.value }, "auto", target()));
		});
		actions.append(exposure);

		if (server.oauth) {
			actions.append(
				rowBtn(
					t("mcp.btn.signIn"),
					!editable || busy,
					() =>
						void action(server.name, async () => {
							const tools = await window.pi.mcpLogin(server.name, target());
							notify(t("mcp.toast.signedIn", { name: server.name, tools: tn("mcp.tools", tools.length) }));
							return null;
						}),
					"",
					t("mcp.btn.signInTip"),
				),
				rowBtn(
					t("mcp.btn.signOut"),
					!editable || busy,
					() =>
						void action(server.name, async () => {
							const removed = await window.pi.mcpLogout(server.name, target());
							notify(
								removed
									? t("mcp.toast.signedOut", { name: server.name })
									: t("mcp.toast.noCredentials", { name: server.name }),
							);
							return null;
						}),
					"dialog-btn-danger",
				),
			);
		}

		actions.append(
			rowBtn(
				t("common.edit"),
				!editable || busy,
				() => openForm(server),
				"",
				editable ? "" : t("mcp.row.editTipExtension"),
			),
			rowBtn(t("common.remove"), !editable || busy, () => openRemoveDialog(server), "dialog-btn-danger"),
		);

		node.append(head, transport, actions);
		return node;
	}

	function openRemoveDialog(server: McpServerDTO): void {
		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-form");
		installFocusTrap(box, overlay);
		box.append(el("div", "dialog-title", t("mcp.remove.title")));
		const where =
			state.local && state.cwd
				? state.snapshot?.paths.project ?? t("mcp.remove.projectConfig")
				: state.snapshot?.paths.global ?? t("mcp.remove.agentConfig");
		box.append(el("div", "dialog-message", t("mcp.remove.message", { name: server.name, where })));
		const buttons = el("div", "dialog-buttons");
		const remove = el("button", "dialog-btn dialog-btn-danger", t("common.remove"));
		remove.addEventListener("click", () => {
			overlay.remove();
			void action(server.name, () => window.pi.mcpRemove(server.name, target()));
		});
		const cancel = el("button", "dialog-btn", t("common.cancel"));
		cancel.addEventListener("click", () => overlay.remove());
		buttons.append(remove, cancel);
		box.append(buttons);
		overlay.append(box);
		overlay.addEventListener("mousedown", (e) => {
			if (e.target === overlay) overlay.remove();
		});
		document.body.append(overlay);
	}

	/** Add / edit: a name plus the raw JSON entry, validated live by the SDK's
	 *  own validator, so what can be submitted is exactly what pi will accept. */
	function openForm(server?: McpServerDTO): void {
		const editing = Boolean(server);
		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-form mcp-dialog");
		installFocusTrap(box, overlay);
		box.append(
			el(
				"div",
				"dialog-title",
				editing ? t("mcp.form.editTitle", { name: server?.name ?? "" }) : t("mcp.form.addTitle"),
			),
		);

		const nameInput = el("input", "form-input") as HTMLInputElement;
		nameInput.placeholder = t("mcp.form.namePlaceholder");
		nameInput.value = server?.name ?? "";
		// The name is the entry's key: editing means editing that key.
		nameInput.disabled = editing;

		const jsonInput = el("textarea", "form-input mcp-json") as HTMLTextAreaElement;
		jsonInput.rows = 12;
		jsonInput.spellcheck = false;
		jsonInput.value = JSON.stringify(
			server?.config ?? { command: "npx", args: ["-y", "@modelcontextprotocol/server-example"], env: {}, exposure: "codemode" },
			null,
			2,
		);

		const hint = el("div", "settings-caption");
		hint.textContent = t("mcp.form.hint", {
			where: state.local && state.cwd ? t("mcp.form.hintProject") : t("mcp.form.hintAgentDir"),
		});
		const errorEl = el("div", "form-error");

		const buttons = el("div", "dialog-buttons");
		const submit = el("button", "dialog-btn dialog-btn-primary", editing ? t("common.save") : t("mcp.form.add")) as HTMLButtonElement;
		const cancel = el("button", "dialog-btn", t("common.cancel"));
		submit.disabled = true;

		let valid = false;
		const validate = (): void => {
			const name = nameInput.value.trim();
			const text = jsonInput.value;
			submit.disabled = true;
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch (err) {
				valid = false;
				errorEl.textContent = t("mcp.form.invalidJson", { error: errText(err) });
				return;
			}
			if (!name) {
				valid = false;
				// Silent otherwise: the user would see a dead button and no reason.
				errorEl.textContent = t("mcp.form.nameRequired");
				return;
			}
			// pi's own rules, main-side: the renderer never re-implements the schema.
			void window.pi
				.mcpValidate(name, parsed)
				.then((error) => {
					// A slower answer about a superseded draft must not paint over a newer one.
					if (nameInput.value.trim() !== name || jsonInput.value !== text) return;
					valid = !error;
					errorEl.textContent = error ?? "";
					submit.disabled = !valid;
				})
				.catch((err) => {
					valid = false;
					errorEl.textContent = errText(err);
				});
		};
		let timer = 0;
		const schedule = (): void => {
			window.clearTimeout(timer);
			timer = window.setTimeout(validate, 250);
			submit.disabled = true;
		};
		jsonInput.addEventListener("input", schedule);
		if (!editing) nameInput.addEventListener("input", schedule);
		validate();

		const close = (): void => overlay.remove();
		const commit = (): void => {
			if (!valid) return;
			const name = nameInput.value.trim();
			let parsed: unknown;
			try {
				parsed = JSON.parse(jsonInput.value);
			} catch (err) {
				errorEl.textContent = t("mcp.form.invalidJson", { error: errText(err) });
				return;
			}
			overlay.remove();
			// addMcpServer replaces an entry of the same name, which is also "Save".
			void action(name, async () => {
				await window.pi.mcpAdd(name, parsed, target());
				notify(editing ? t("mcp.toast.saved", { name }) : t("mcp.toast.added", { name }));
				return null;
			});
		};
		submit.addEventListener("click", commit);
		cancel.addEventListener("click", close);
		jsonInput.addEventListener("keydown", (e) => {
			// Cmd/Ctrl+Enter submits; a bare Enter is a newline in JSON.
			if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commit();
			if (e.key === "Escape") close();
		});
		nameInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter") commit();
			if (e.key === "Escape") close();
		});
		buttons.append(submit, cancel);
		box.append(nameInput, jsonInput, hint, errorEl, buttons);
		overlay.append(box);
		overlay.addEventListener("mousedown", (e) => {
			if (e.target === overlay) close();
		});
		document.body.append(overlay);
		jsonInput.focus();
	}

	profileSelect.addEventListener("change", () => {
		state.profile = profileSelect.value;
		state.statuses = null;
		void refresh();
	});
	cwdInput.addEventListener("change", () => {
		state.cwd = cwdInput.value.trim();
		state.statuses = null;
		void refresh();
	});
	browseBtn.addEventListener("click", () => {
		void window.pi.pickDirectory().then((picked) => {
			if (!picked) return;
			state.cwd = picked;
			state.statuses = null;
			void refresh();
		});
	});
	localCheck.addEventListener("change", () => {
		state.local = localCheck.checked;
		render();
	});
	checkBtn.addEventListener("click", () => void runCheck());
	addBtn.addEventListener("click", () => openForm());
	reloadBtn.addEventListener("click", () => void refresh());

	pane.append(el("div", "settings-section-title", t("mcp.section.servers")));
	const hint = el("div", "settings-hint");
	hint.textContent = t("mcp.lead");
	const toolbar = el("div", "settings-toolbar mcp-toolbar");
	profileSelect.title = t("mcp.toolbar.profileTip");
	browseBtn.title = t("mcp.toolbar.browseTip");
	checkBtn.title = t("mcp.toolbar.checkTip");
	reloadBtn.title = t("mcp.toolbar.reloadTip");
	toolbar.append(profileSelect, cwdInput, browseBtn, scopeLabel, checkBtn, addBtn, reloadBtn);
	pane.append(hint, toolbar, pathsEl, noteEl, errorsEl, listEl);

	pane.append(
		el("div", "settings-section-title", t("mcp.section.creds")),
		el("div", "settings-hint", t("mcp.creds.hint")),
		credsEl,
	);

	void window.pi
		.listProfiles()
		.then((data) => {
			profiles = data;
			render();
		})
		.catch((err) => console.warn("[settings] MCP profile list failed", err));
	// Profile edits (renames, new profiles) change the selector's contents.
	window.pi.onProfilesChanged((data) => {
		profiles = data;
		render();
	});
	void refresh();
	return pane;
}
