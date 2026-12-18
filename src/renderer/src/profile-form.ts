/**
 * Profile form modal: creates and edits roam profiles. Opened from the
 * Settings panel and reused by the delete flow (with confirm).
 *
 * The form exposes five fields (name, provider, models, API key, base URL)
 * and a provider-login path: `Sign in` runs the SDK's interactive login
 * (OAuth when the provider offers it, else api-key setup) against the
 * profile's agent dir without saving the profile — a draft only gets the dir
 * (dropped if the form closes unsaved), and once a login is in place the API
 * key and base URL are ignored on save, because the credential lives in
 * auth.json and a stored token would overwrite it during materialization.
 *
 * Models are edit rows, not a comma-separated string: each row is a free-text
 * id with a drop list of the profile's available models (SDK
 * listProfileModels, i.e. `roam --as <name> --list-models`), the first row is
 * the default, and right-clicking a row offers "Set as default". An id the
 * list does not contain is a legal value (custom endpoint / newer model).
 */

import type { AuthPromptDTO, ProfileAuthStatusDTO, ProfileDTO, ProfileModelOptionDTO } from "../../shared/ipc-types.ts";
import { attachModelPicker, closeModelPickers, createModelField, openModelRowMenu } from "./model-picker.ts";
import { installFocusTrap } from "./dialogs.ts";
import { t } from "../../shared/i18n/index.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** Curated pi provider ids — keep in sync with pi-hub's PI_PROVIDERS. Ids
 *  missing here (custom models.json providers, or ids newer than this
 *  build) are handled by a per-profile fallback option below. */
const PROVIDERS = [
	"anthropic", "ant-ling", "openai", "google", "deepseek", "openrouter", "moonshotai", "moonshotai-cn",
	"kimi-coding", "zai", "zai-coding-cn", "xai", "groq", "mistral", "minimax", "minimax-cn",
	"qwen-token-plan", "qwen-token-plan-intl", "qwen-token-plan-individual", "qwen-token-plan-cn",
	"xiaomi", "xiaomi-cn", "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp",
	"nvidia", "cerebras", "fireworks", "together", "baseten", "radius", "amazon-bedrock",
	"azure-openai-responses", "cloudflare-ai-gateway", "cloudflare-workers-ai", "huggingface",
	"opencode", "opencode-go", "vercel-ai-gateway",
];

/**
 * Masked stand-in prefilled into the API key field when the profile already
 * stores a token. The secret itself never crosses IPC (the DTO carries
 * hasToken only); on save this exact value means "keep the stored token".
 * Typing anything else (or 'clear') replaces / removes it.
 */
const MASKED_TOKEN = "••••••••••••";

/** Parsed model rows: trimmed, de-duplicated, in display order — the first row
 *  is the default. Rejects the >3 case the SDK's addProfileModel enforces. */
function normalizeModels(values: string[], errorRow: HTMLElement): string[] | null {
	const models = [...new Set(values.map((model) => model.trim()).filter(Boolean))];
	if (models.length > 3) {
		errorRow.textContent = t("set.pf.maxModels");
		return null;
	}
	return models;
}

/** Renderer-side message for a rejected `ipcRenderer.invoke`: strip Electron's
 *  "Error invoking remote method '…': " wrapper so hints/Errors show the
 *  main-process reason only. */
function errText(err: unknown): string {
	const message = String((err as Error)?.message ?? err);
	return message.replace(/^Error invoking remote method '[^']+':\s+(?:Error:\s*)?/, "");
}

/**
 * Which profile dir a login has already put credentials into: true when the
 * materialized auth.json holds an entry for the profile's provider and the
 * profile itself stores no API key (a stored key wins over the login file).
 */
function loggedInAlready(profile: ProfileDTO, status: ProfileAuthStatusDTO): boolean {
	if (profile.hasToken) return false;
	const provider = profile.provider;
	if (!provider) return false;
	return status.providers.some((entry) => entry.id === provider);
}

interface FormState {
	loggedIn: boolean;
	/** Name the profile is stored under once created (or pre-existing on edit). */
	savedName?: string;
	/** Login flow running; Save/Login blocked, Cancel offered. */
	loginRunning: boolean;
}

export class ProfileForm {
	private root: HTMLElement;

	constructor(root: HTMLElement) {
		this.root = root;
	}

	/** Create flow: name + fields; resolves when closed. */
	openCreate(): void {
		this.openForm({ title: t("set.pf.newTitle"), existing: undefined });
	}

	openEdit(name: string): void {
		void Promise.all([window.pi.listProfiles(), window.pi.getProfileAuthStatus(name)])
			.then(([data, status]) => {
				const profile = data.profiles[name];
				if (!profile) {
					this.alert(t("set.pf.missing", { name }));
					return;
				}
				this.openForm({ title: t("set.pf.editTitle", { name }), existing: { name, profile }, authStatus: status });
			})
			.catch((err) => this.alert(errText(err)));
	}

	openDelete(name: string): void {
		const overlay = this.shell(t("set.pf.deleteTitle", { name }));
		const box = overlay.box;
		box.append(el("div", "dialog-message", t("set.pf.deleteBody", { name })));
		const buttons = el("div", "dialog-buttons");
		const del = el("button", "dialog-btn dialog-btn-danger", t("common.delete"));
		del.addEventListener("click", () => {
			overlay.dismiss();
			void window.pi.removeProfile(name).catch((err) => this.alert(errText(err)));
		});
		const cancel = el("button", "dialog-btn", t("common.cancel"));
		cancel.addEventListener("click", () => overlay.dismiss());
		buttons.append(del, cancel);
		box.append(buttons);
	}

	private openForm(opts: {
		title: string;
		existing?: { name: string; profile: ProfileDTO };
		authStatus?: ProfileAuthStatusDTO;
	}): void {
		const { overlay, box, dismiss } = this.shell(opts.title);
		const state: FormState = {
			loggedIn: opts.existing !== undefined && opts.authStatus !== undefined && loggedInAlready(opts.existing.profile, opts.authStatus),
			savedName: opts.existing?.name,
			loginRunning: false,
		};

		// ---- Identity ----
		box.append(el("div", "settings-section-title", t("set.pf.identity")));

		const nameRow = el("label", "form-row");
		nameRow.append(el("span", "form-label", t("set.pf.name")));
		const nameInput = el("input", "form-input") as HTMLInputElement;
		nameInput.placeholder = t("set.pf.namePlaceholder");
		if (opts.existing) {
			nameInput.value = opts.existing.name;
			// Profiles are keyed by name in profiles.json; renaming lives in the
			// SDK (renameProfile) and is not exposed here.
			nameInput.disabled = true;
			nameInput.title = t("set.pf.nameLocked");
		}
		nameRow.append(nameInput);
		box.append(nameRow);

		const providerRow = el("label", "form-row");
		providerRow.append(el("span", "form-label", t("set.pf.provider")));
		const providerInput = el("select", "form-input") as HTMLSelectElement;
		providerInput.append(new Option(t("set.pf.inherit"), ""));
		for (const p of PROVIDERS) providerInput.append(new Option(p, p));
		const existingProvider = opts.existing?.profile.provider;
		// A stored provider outside PROVIDERS (custom models.json provider, or an
		// id newer than this build) still needs an option: a <select> whose value
		// matches no option falls back to the first entry, so the field would look
		// empty and saving would silently drop the provider.
		if (existingProvider && ![...providerInput.options].some((o) => o.value === existingProvider)) {
			providerInput.append(new Option(t("set.pf.customProvider", { provider: existingProvider }), existingProvider));
		}
		providerInput.value = existingProvider ?? "";
		providerRow.append(providerInput);
		box.append(providerRow);

		// ---- Models ----
		box.append(el("div", "settings-section-title", t("set.pf.models")));

		const modelList = el("div", "model-list");
		interface ModelRow {
			row: HTMLElement;
			input: HTMLInputElement;
			badge: HTMLElement;
			remove: HTMLButtonElement;
		}
		const modelRows: ModelRow[] = [];
		const pickers: { refresh: () => void }[] = [];

		const addModel = el("button", "dialog-btn model-add-btn", t("set.pf.addModel")) as HTMLButtonElement;
		addModel.type = "button";
		const syncAddButton = (): void => {
			addModel.disabled = modelRows.length >= 3;
			addModel.title = addModel.disabled ? t("set.pf.maxModels") : t("set.pf.addModelRow");
		};

		/** The profile's available models — the SDK listing behind
		 *  `roam --as <name> --list-models` — narrowed to the form's provider
		 *  (profile models are bare ids resolved against it). */
		const loadModelOptions = async (): Promise<ProfileModelOptionDTO[]> => {
			const target = state.savedName ?? (nameInput.value.trim() || null);
			try {
				return await window.pi.listProfileModels(target, providerInput.value || undefined);
			} catch {
				// A listing failure only costs suggestions: the fields stay free-form.
				return [];
			}
		};

		/** Row order is the model order: the first filled row is the default. */
		const syncDefaults = (): void => {
			const first = modelRows.find((entry) => entry.input.value.trim());
			for (const entry of modelRows) {
				entry.badge.hidden = entry !== first;
				entry.badge.title = t("set.pf.modelDefaultTip");
			}
		};

		const addModelRow = (value = ""): void => {
			const row = el("div", "model-row");
			const field = createModelField(t("set.pf.modelPlaceholder"), value);
			const badge = el("span", "model-default-badge", t("set.pf.modelDefaultBadge"));
			const remove = el("button", "model-row-remove", "\u00d7") as HTMLButtonElement;
			remove.type = "button";
			remove.title = t("set.pf.modelRemoveTip");
			row.append(field.wrap, badge, remove);
			modelList.append(row);
			const entry: ModelRow = { row, input: field.input, badge, remove };
			modelRows.push(entry);
			pickers.push(
				attachModelPicker({
					input: field.input,
					toggle: field.toggle,
					load: loadModelOptions,
					onPicked: syncDefaults,
				}),
			);
			remove.addEventListener("click", () => {
				const index = modelRows.indexOf(entry);
				if (index >= 0) modelRows.splice(index, 1);
				row.remove();
				// Keep one row so the section never disappears; clearing the value is
				// how the last model is removed.
				if (modelRows.length === 0) addModelRow();
				syncDefaults();
				syncAddButton();
			});
			field.input.addEventListener("input", syncDefaults);
			// Right-click a model (or its input) to promote it to default; the
			// first filled row in DOM order is what buildProfile saves as `model`.
			row.addEventListener("contextmenu", (event) => {
				const isDefault = modelRows.find((candidate) => candidate.input.value.trim()) === entry;
				openModelRowMenu(event, {
					isDefault,
					canRemove: modelRows.length > 1,
					onDefault: () => {
						modelList.prepend(row);
						modelRows.splice(modelRows.indexOf(entry), 1);
						modelRows.unshift(entry);
						syncDefaults();
					},
					onRemove: () => remove.click(),
				});
			});
			syncDefaults();
			syncAddButton();
		};

		// Existing models in their stored order, with the stored default first
		// (the old single-input form dropped every model but `model` here).
		const initialModels = [...(opts.existing?.profile.models ?? [])];
		const storedDefault = opts.existing?.profile.model;
		if (storedDefault) {
			const at = initialModels.indexOf(storedDefault);
			if (at > 0) initialModels.splice(at, 1);
			if (at !== 0) initialModels.unshift(storedDefault);
		}
		for (const id of initialModels.slice(0, 3)) addModelRow(id);
		if (modelRows.length === 0) addModelRow();

		const modelFoot = el("div", "model-section-foot");
		modelFoot.append(addModel, el("span", "form-hint", t("set.pf.modelFoot")));
		const modelSection = el("div", "model-section");
		modelSection.append(modelList, modelFoot);
		box.append(modelSection);
		addModel.addEventListener("click", () => addModelRow());
		// Provider changes what the listing scopes to; drop the cached options.
		providerInput.addEventListener("change", () => {
			for (const picker of pickers) picker.refresh();
		});

		// ---- Credentials: API key / base URL  or  provider sign-in ----
		box.append(el("div", "settings-section-title", t("set.pf.credentials")));

		const credentials = el("div", "form-credentials");
		const manualCol = el("div", "form-credentials-col");
		manualCol.append(el("div", "form-credentials-label", t("set.pf.apiKey")));

		const tokenInput = el("input", "form-input") as HTMLInputElement;
		tokenInput.type = "password";
		tokenInput.placeholder = opts.existing?.profile.hasToken ? t("set.pf.tokenStoredPlaceholder") : t("set.pf.tokenPlaceholder");
		if (opts.existing?.profile.hasToken) {
			// The secret never crosses IPC, so the field shows a masked sentinel
			// (kept on save) instead of looking empty; focusing selects it so
			// typing replaces it wholesale.
			tokenInput.value = MASKED_TOKEN;
			tokenInput.addEventListener("focus", () => {
				if (tokenInput.value === MASKED_TOKEN) tokenInput.select();
			});
			manualCol.append(el("div", "form-login-hint", t("set.pf.tokenStoredHint")));
		}
		manualCol.append(tokenInput);

		const urlInput = el("input", "form-input") as HTMLInputElement;
		urlInput.placeholder = t("set.pf.urlPlaceholder");
		urlInput.value = opts.existing?.profile.url ?? "";
		manualCol.append(urlInput);

		const orBadge = el("div", "form-or", t("set.pf.or"));

		const loginCol = el("div", "form-credentials-col");
		loginCol.append(el("div", "form-credentials-label", t("set.pf.providerSignIn")));

		const loginRow = el("div", "form-login-row");
		const loginBtn = el("button", "dialog-btn dialog-btn-login", t("set.pf.signIn")) as HTMLButtonElement;
		const loginCancel = el("button", "dialog-btn form-login-cancel", t("common.cancel")) as HTMLButtonElement;
		loginCancel.hidden = true;
		loginRow.append(loginBtn, loginCancel);
		loginCol.append(loginRow);

		const loginHint = el("div", "form-login-hint");
		loginCol.append(loginHint);

		credentials.append(manualCol, orBadge, loginCol);
		box.append(credentials);

		const errorRow = el("div", "form-error");
		box.append(errorRow);

		const buttons = el("div", "dialog-buttons");
		const save = el("button", "dialog-btn dialog-btn-primary", state.savedName ? t("common.save") : t("common.create")) as HTMLButtonElement;
		const cancel = el("button", "dialog-btn", t("common.cancel"));
		buttons.append(save, cancel);
		box.append(buttons);

		// ---- State application ----

		/** Reflect the login state onto the manual-credential fields. */
		const applyLoggedIn = () => {
			tokenInput.disabled = state.loggedIn;
			urlInput.disabled = state.loggedIn;
			if (state.loggedIn) {
				tokenInput.value = "";
				urlInput.value = "";
				const provider = providerInput.value || "provider";
				setHint(t("set.pf.signedIn", { provider }), "ok");
			}
		};

		const setHint = (message: string, tone?: "ok" | "err"): void => {
			loginHint.textContent = message;
			loginHint.classList.toggle("form-login-hint-ok", tone === "ok");
			loginHint.classList.toggle("form-login-hint-err", tone === "err");
		};

		const setRunning = (running: boolean): void => {
			state.loginRunning = running;
			loginBtn.disabled = running;
			save.disabled = running;
			loginCancel.hidden = !running;
		};

		const buildProfile = (): ProfileDTO | null => {
			const models = normalizeModels(
				modelRows.map((entry) => entry.input.value),
				errorRow,
			);
			if (models === null) return null;
			const profile: ProfileDTO = {};
			if (providerInput.value) profile.provider = providerInput.value;
			if (models.length > 0) {
				profile.models = models;
				profile.model = models[0];
			}
			// Fields the form no longer exposes are carried over: updateProfile
			// replaces the whole profile server-side.
			const existing = opts.existing?.profile;
			if (existing?.thinking) profile.thinking = existing.thinking;
			if (existing?.settings) profile.settings = { ...existing.settings };
			if (state.loggedIn) {
				// Login way: token cleared ("" so main keeps it out of auth.json and
				// never overwrites the OAuth entry), url omitted entirely.
				profile.token = "";
			} else {
				const token = tokenInput.value;
				// Unchanged masked sentinel: omit token so main keeps the stored one.
				if (token === "clear") profile.token = "";
				else if (token && token !== MASKED_TOKEN) profile.token = token;
				if (urlInput.value.trim()) profile.url = urlInput.value.trim();
			}
			return profile;
		};

		// ---- Provider login ----

		let unsubscribe: (() => void) | null = null;
		/** Name the running (or last attempted) login targets. */
		let loginTargetName: string | null = null;
		/** Draft names whose agent dirs main created for sign-in attempts. */
		const draftTargets = new Set<string>();

		const runLogin = async (): Promise<void> => {
			errorRow.textContent = "";
			if (!providerInput.value) {
				errorRow.textContent = t("set.pf.selectProviderFirst");
				return;
			}
			// Sign-in never persists the profile: the provider comes straight
			// from the form, and main runs the flow against the profile dir
			// (a draft dir is created on the spot and removed if the form
			// closes unsaved). Save later adopts the credential auth.json holds.
			const target = state.savedName ?? nameInput.value.trim();
			if (!target) {
				errorRow.textContent = t("set.pf.nameRequired");
				return;
			}
			loginTargetName = target;
			if (!state.savedName) draftTargets.add(target);

			setRunning(true);
			setHint(t("set.pf.waiting"));
			try {
				unsubscribe?.();
				unsubscribe = subscribeAuth(target, {
					onPrompt: (prompt) => this.showAuthPrompt(prompt),
					onPromptCancel: (requestId) => this.dismissAuthPrompt(requestId),
					onNotify: (note) => setHint(note.message),
				});
				await window.pi.loginProfile(target, providerInput.value);
				state.loggedIn = true;
				if (!state.savedName) {
					// auth.json now belongs to this name — lock it.
					nameInput.disabled = true;
					nameInput.title = t("set.pf.nameSignedIn");
				}
				applyLoggedIn();
			} catch (err) {
				setHint(errText(err), "err");
			} finally {
				unsubscribe?.();
				unsubscribe = null;
				setRunning(false);
			}
		};

		loginBtn.addEventListener("click", () => void runLogin());
		loginCancel.addEventListener("click", () => {
			if (loginTargetName) void window.pi.abortLogin(loginTargetName).catch(() => undefined);
		});

		// ---- Save ----

		save.addEventListener("click", () => {
			errorRow.textContent = "";
			if (!nameInput.value.trim()) {
				errorRow.textContent = t("set.pf.nameRequired");
				return;
			}
			const profile = buildProfile();
			if (!profile) return;
			const saved = state.savedName;
			const name = nameInput.value.trim();
			const action = saved === undefined ? window.pi.createProfile(name, profile) : window.pi.updateProfile(saved, profile);
			action
				.then(() => {
					// Mark adopted before close() so draft dirs are not culled.
					if (saved === undefined) state.savedName = name;
					close();
				})
				.catch((err) => {
					errorRow.textContent = errText(err);
				});
		});

		cancel.addEventListener("click", () => close());
		overlay.addEventListener("mousedown", (e) => {
			if (e.target === overlay) close();
		});

		/** Closing while a flow runs aborts it so main never waits on nothing. */
		const close = (): void => {
			if (state.loginRunning && loginTargetName) void window.pi.abortLogin(loginTargetName).catch(() => undefined);
			unsubscribe?.();
			unsubscribe = null;
			// Suggestion popups/menus live on <body> and outlive the overlay.
			closeModelPickers();
			dismiss();
			// A never-saved form's draft agent dirs (login attempts) are dropped;
			// main double-checks the profile is unstored before removing.
			if (!state.savedName) {
				for (const draft of draftTargets) void window.pi.cleanProfileDir(draft).catch(() => undefined);
				draftTargets.clear();
			}
		};

		if (state.loggedIn) applyLoggedIn();
	}

	/** Modal host: the overlay is removed via `dismiss` (no global teardown, so
	 *  login prompt modals can stack alongside the form). */
	private shell(title: string): { overlay: HTMLElement; box: HTMLElement; dismiss: () => void } {
		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-form");
		box.append(el("div", "dialog-title", title));
		overlay.append(box);
		installFocusTrap(box, overlay);
		this.root.append(overlay);
		return { overlay, box, dismiss: () => overlay.remove() };
	}

	/** Prompt modals opened by the login flow, keyed by requestId. */
	private readonly promptBoxes = new Map<string, HTMLElement>();

	private showAuthPrompt(prompt: AuthPromptDTO): void {
		this.dismissAuthPrompt(prompt.requestId);
		const overlay = el("div", "dialog-overlay");
		const box = el("div", "dialog-box dialog-form auth-prompt-box");
		installFocusTrap(box, overlay);
		box.append(el("div", "dialog-title", t("set.pf.providerSignIn")));
		box.append(el("div", "dialog-message", prompt.message));

		const respond = (value: string | null): void => {
			this.promptBoxes.delete(prompt.requestId);
			overlay.remove();
			window.pi.respondAuthPrompt(prompt.requestId, value);
		};

		if (prompt.type === "select") {
			for (const option of prompt.options ?? []) {
				const label = option.description ? `${option.label} — ${option.description}` : option.label;
				const item = el("button", "dialog-option", label);
				item.addEventListener("click", () => respond(option.id));
				box.append(item);
			}
			// A select has no free-text input, so give it an explicit cancel.
			const buttons = el("div", "dialog-buttons");
			const cancel = el("button", "dialog-btn", t("common.cancel"));
			cancel.addEventListener("click", () => respond(null));
			buttons.append(cancel);
			box.append(buttons);
		} else {
			const input = el("input", "form-input") as HTMLInputElement;
			input.placeholder = prompt.placeholder ?? "";
			if (prompt.type === "secret") input.type = "password";
			const submit = (): void => {
				const value = input.value.trim();
				if (!value) return;
				respond(value);
			};
			input.addEventListener("keydown", (e) => {
				if (e.key === "Enter") submit();
				if (e.key === "Escape") respond(null);
			});
			box.append(input);
			const buttons = el("div", "dialog-buttons");
			const ok = el("button", "dialog-btn dialog-btn-primary", t("set.pf.submit"));
			ok.addEventListener("click", submit);
			const cancel = el("button", "dialog-btn", t("common.cancel"));
			cancel.addEventListener("click", () => respond(null));
			buttons.append(ok, cancel);
			box.append(buttons);
		}
		overlay.append(box);
		this.root.append(overlay);
		this.promptBoxes.set(prompt.requestId, overlay);
		if (prompt.type !== "select") (box.querySelector("input") as HTMLInputElement | null)?.focus();
	}

	private dismissAuthPrompt(requestId: string): void {
		const overlay = this.promptBoxes.get(requestId);
		if (!overlay) return;
		this.promptBoxes.delete(requestId);
		overlay.remove();
	}

	private alert(message: string): void {
		const { overlay, box, dismiss } = this.shell("roam-desktop");
		box.append(el("div", "dialog-message", message));
		const buttons = el("div", "dialog-buttons");
		const ok = el("button", "dialog-btn dialog-btn-primary", t("dialog.ok"));
		ok.addEventListener("click", () => dismiss());
		buttons.append(ok);
		box.append(buttons);
	}
}

/** Subscribe to the bridged login channels for one profile. Returns cleanup. */
function subscribeAuth(
	name: string,
	handlers: {
		onPrompt: (prompt: AuthPromptDTO) => void;
		onPromptCancel: (requestId: string) => void;
		onNotify: (note: { name: string; message: string }) => void;
	},
): () => void {
	const subs = [
		window.pi.onAuthPrompt((prompt) => {
			if (prompt.name === name) handlers.onPrompt(prompt);
		}),
		window.pi.onAuthPromptCancel((msg) => handlers.onPromptCancel(msg.requestId)),
		window.pi.onAuthNotify((note) => {
			if (note.name === name) handlers.onNotify(note);
		}),
	];
	return () => {
		for (const unsubscribe of subs) unsubscribe();
	};
}
