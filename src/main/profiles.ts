/**
 * Profile management facade over @roam-agent/roam-sdk's profile API (bundled
 * pi-hub): profiles.json CRUD at ~/.pi/profiles.json plus per-profile
 * materialized agent dirs at ~/.pi/pi-hub/profiles/<name>/ (auth.json,
 * settings.json, models.json, shared links). The desktop no longer mirrors
 * the pi-hub file contract itself — app, `pipi` CLI and pi share the SDK's
 * single implementation, and profile edits re-materialize so the next
 * session creation picks them up.
 *
 * Tokens never leave the main process: DTOs expose only `hasToken`, and a DTO
 * update keeps the stored token unless the user typed a new one (`token: ""`
 * clears). `packages` edits made under a profile are synced back to the
 * source agent settings at exit via syncAllToSource().
 */

import "./sdk-shim.ts";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AvailableModel, Profile, ProfilesData } from "@roam-agent/roam-sdk";
import type { ProfileAuthStatusDTO, ProfileDTO, ProfileModelOptionDTO, ProfilesDataDTO } from "../shared/ipc-types.ts";

/**
 * Whether a profile's settings.json spells out a `packages` key. Absent means the
 * profile never configured packages (see `syncAllToSource` below); an empty
 * array means the user removed them all there and must still propagate.
 */
function profileDeclaresPackages(dir: string): boolean {
	try {
		const file = path.join(dir, "settings.json");
		if (!existsSync(file)) return false;
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return !!parsed && typeof parsed === "object" && "packages" in (parsed as Record<string, unknown>);
	} catch {
		return false;
	}
}

// Imported dynamically so the sdk-shim module (a static import above) installs
// the global require before @roam-agent/roam-sdk's ESM bundle evaluates — static
// imports of externals would be hoisted above the shim by the bundler. Same
// pattern as session-host.ts; the module-level await keeps ProfileStore
// methods synchronous for the IPC handlers.
const sdk = await import("@roam-agent/roam-sdk");
const {
	AGENT_DIR,
	addProfile,
	addProfileModel,
	findProfile,
	getDefaultProfileName,
	loadProfiles,
	materializeProfile,
	modelId,
	profileDirFor,
	resolveProfileForDirectory,
	refreshSharedLinks,
	removeProfile,
	removeProfileDir,
	removeProfileModel,
	renameProfile,
	setDefaultProfile,
	setProfileDefaultModel,
	syncProfilePackagesToSource,
	updateProfile,
} = sdk;

export type { Profile, ProfilesData };

function toDTO(profile: Profile): ProfileDTO {
	const { token, models, ...rest } = profile;
	// The desktop UI edits bare model ids; a ModelEntry may also be a full
	// custom-model definition (created by another host) — expose only its id.
	return { ...rest, models: models?.map(modelId), hasToken: Boolean(token) };
}

export class ProfileStore {
	private usedProfileDirs = new Set<string>();
	/** Wired by main to broadcast profile changes to the renderer. */
	onChanged: (() => void) | null = null;

	constructor() {
		// Self-heal shared links (sessions etc.) for every stored profile at
		// startup — not just when a tab happens to materialize one. Without
		// this, a launch with zero tabs never repairs a broken/missing link,
		// and profile sessions stay invisible to SessionManager.listAll()
		// (the history sidebar) even though the fix exists in the SDK.
		// refreshSharedLinks only touches the links — no auth/settings writes —
		// and no-ops for profile dirs that don't exist yet.
		try {
			for (const name of Object.keys(loadProfiles().profiles)) {
				try {
					refreshSharedLinks(profileDirFor(name));
				} catch (err) {
					console.warn(`[profiles] shared-link refresh failed for '${name}'`, err);
				}
			}
		} catch (err) {
			console.warn("[profiles] startup shared-link refresh failed", err);
		}
	}

	list(): ProfilesDataDTO {
		const data = loadProfiles();
		const profiles: Record<string, ProfileDTO> = {};
		for (const [name, profile] of Object.entries(data.profiles)) profiles[name] = toDTO(profile);
		// getDefaultProfileName() returns undefined when no default profile is set.
		return { profiles, default: getDefaultProfileName() };
	}

	/**
	 * The models set on a profile. pi-hub stores bare model ids (max 3, or the
	 * legacy single `model`); the provider lives on the profile. Returns null
	 * for tabs without a profile; ids may be empty when none are configured.
	 * `default` is the profile's declared default model, resolved the same way
	 * the SDK's materializer does it: the declared model when it's in the list,
	 * else the list head.
	 */
	profileModels(profileName: string | null): { provider?: string; ids: string[]; default?: string } | null {
		if (!profileName) return null;
		const profile = findProfile(profileName);
		if (!profile) return null;
		const ids = profile.models?.length ? profile.models.map(modelId) : profile.model ? [profile.model] : [];
		return { provider: profile.provider, ids, default: profile.model && ids.includes(profile.model) ? profile.model : ids[0] };
	}

	/**
	 * Find the profile whose model list owns a model ref (`provider/modelId`
	 * or a bare id), using the same scope semantics as the session host's
	 * enforce-profile-model check. Resume uses this to restore a legacy
	 * session's profile — transcripts record the model, not the profile.
	 * Prefers the default profile on ties; null when no profile claims it.
	 */
	profileForModel(modelRef: string): string | null {
		const data = loadProfiles();
		const owns = (name: string): boolean => {
			const profile = data.profiles[name];
			if (!profile) return false;
			const ids = profile.models?.length ? profile.models.map(modelId) : profile.model ? [profile.model] : [];
			if (ids.length === 0) return false;
			if (profile.provider) return ids.some((id) => `${profile.provider}/${id}` === modelRef);
			const suffix = modelRef.slice(modelRef.lastIndexOf("/") + 1);
			return ids.some((id) => id === suffix);
		};
		if (data.default && owns(data.default)) return data.default;
		for (const name of Object.keys(data.profiles)) {
			if (owns(name)) return name;
		}
		return null;
	}

	/**
	 * Profile for a NEW session in `cwd`: the directory's remembered profile
	 * (the last session launched there — recorded by the SDK at session
	 * creation and by the roam CLI at launch) beats the stored default.
	 * Returns null when neither names an existing profile, mirroring the
	 * renderer's old default-profile existence guard.
	 */
	resolveForDirectory(cwd: string): string | null {
		const name = resolveProfileForDirectory(cwd);
		return name && loadProfiles().profiles[name] ? name : null;
	}

	/** Resolve the agent dir for a tab: materialized profile dir or the source agent dir. */
	resolveAgentDir(profileName: string | null): { agentDir: string; error?: string } {
		if (!profileName) return { agentDir: AGENT_DIR };
		const profile = findProfile(profileName);
		if (!profile) return { agentDir: AGENT_DIR, error: `Profile '${profileName}' not found; using default agent dir.` };
		const agentDir = materializeProfile(profileName, profile);
		this.usedProfileDirs.add(agentDir);
		return { agentDir };
	}

	create(name: string, dto: ProfileDTO): void {
		addProfile(name, this.mergeToken(name, dto));
		this.afterChange(name);
	}

	update(name: string, dto: ProfileDTO): void {
		updateProfile(name, this.mergeToken(name, dto));
		this.afterChange(name);
	}

	remove(name: string): void {
		removeProfile(name);
		removeProfileDir(name);
		this.notifyChanged();
	}

	rename(oldName: string, newName: string): void {
		renameProfile(oldName, newName);
		this.afterChange(newName);
	}

	setDefault(name: string): void {
		setDefaultProfile(name);
		this.notifyChanged();
	}

	/** Select a profile's default model (the position materialization writes as
	 *  settings.defaultModel). Reuses afterChange() to re-materialize; returns
	 *  the SDK's human-readable message for the caller's UI feedback. */
	setDefaultModel(name: string, model: string): string {
		const message = setProfileDefaultModel(name, model);
		this.afterChange(name);
		return message;
	}

	/** Append a model to a profile without selecting it (SDK enforces the
	 *  duplicate / 3-model bounds). Re-materializes like the other edits. */
	addModel(name: string, model: string): string {
		const message = addProfileModel(name, model);
		this.afterChange(name);
		return message;
	}

	/** Remove a model from a profile; the default promotes to the next
	 *  remaining model (SDK semantics). */
	removeModel(name: string, model: string): string {
		const message = removeProfileModel(name, model);
		this.afterChange(name);
		return message;
	}

	/**
	 * Models the profile form suggests in its drop list — the SDK's
	 * listAvailableModels, i.e. exactly what `roam --as <name> --list-models`
	 * reports for the profile (credential-filtered; no network refresh). A
	 * stored profile is listed through its materialized dir; a draft (form-only)
	 * profile lists from the dir a login already wrote, else from the base agent
	 * dir. `provider` narrows the result because profile models are bare ids
	 * resolved against the profile's provider. Suggestions only: the form still
	 * accepts an id the list does not contain.
	 */
	async availableModels(name: string | null, provider?: string): Promise<ProfileModelOptionDTO[]> {
		const stored = name ? findProfile(name) : undefined;
		const draftDir = name ? profileDirFor(name) : undefined;
		const scope =
			stored && name
				? { profile: name }
				: draftDir && (existsSync(path.join(draftDir, "auth.json")) || existsSync(path.join(draftDir, "models.json")))
					? { agentDir: draftDir }
					: {};
		let models: readonly AvailableModel[];
		try {
			models = await sdk.listAvailableModels(scope);
		} catch (err) {
			// A missing/blank dir simply offers no suggestions — the form keeps its
			// free-text entry, so a failed listing must not block editing.
			console.warn("[profiles] model listing failed", err);
			return [];
		}
		const providerFilter = provider?.trim();
		const scoped = providerFilter ? models.filter((model) => model.provider === providerFilter) : models;
		return sdk.searchModels(scoped).map((model) => ({
			provider: model.provider,
			id: model.id,
			name: model.name,
			label: model.label,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			reasoning: model.reasoning,
			input: [...model.input],
		}));
	}

	/**
	 * Resolve the login target for a profile: its agent dir (where
	 * loginProvider persists auth.json) plus the provider to log into
	 * (`providerArg` wins — the form may hold an unsaved provider choice).
	 * A stored profile is re-materialized first; materializeProfile only
	 * touches auth.json when a token is set, so an existing OAuth entry
	 * survives. A draft (unsaved, form-only) profile just gets its dir
	 * created — signing in never persists the profile itself, and a later
	 * create/update materialization keeps the auth.json the login wrote.
	 */
	loginTarget(name: string, providerArg?: string): { agentDir: string; provider: string } {
		const stored = findProfile(name);
		const provider = providerArg?.trim() || stored?.provider;
		if (!provider) throw new Error(`Profile '${name}' has no provider — pick one to sign in.`);
		const agentDir = stored ? materializeProfile(name, stored) : profileDirFor(name);
		if (!stored) mkdirSync(agentDir, { recursive: true });
		this.usedProfileDirs.add(agentDir);
		return { agentDir, provider };
	}

	/** Drop a draft login's profile dir (created by loginTarget) when the
	 *  profile was never saved; a stored profile's dir is never touched. */
	cleanProfileDir(name: string): void {
		if (findProfile(name)) return;
		removeProfileDir(name);
	}

	/**
	 * Non-secret summary of <profileDir>/auth.json: which providers have stored
	 * credentials and of what type. Values never cross IPC — only keys/tags.
	 * Lets the form show "signed in via <provider>" after an earlier login,
	 * even though the DTO itself has no token.
	 */
	authStatus(name: string): ProfileAuthStatusDTO {
		const file = path.join(profileDirFor(name), "auth.json");
		try {
			if (!existsSync(file)) return { providers: [] };
			const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, { type?: unknown }>;
			return {
				providers: Object.entries(data)
					.filter(([, entry]) => entry?.type === "api_key" || entry?.type === "oauth")
					.map(([id, entry]) => ({ id, type: entry.type as "api_key" | "oauth" })),
			};
		} catch (err) {
			console.warn(`[profiles] auth.json read failed for '${name}'`, err);
			return { providers: [] };
		}
	}

	/**
	 * DTO updates never carry the stored token unless the user typed a new one:
	 * `token: string` replaces, `token: ""` clears, absent keeps existing.
	 */
	private mergeToken(name: string, dto: ProfileDTO): Profile {
		const existing = findProfile(name);
		const { hasToken, token, models, ...rest } = dto;
		const profile: Profile = { ...rest };
		// The form edits bare ids, but an existing profile may hold full custom
		// model definitions (ModelEntry objects) written by another host — carry
		// those over when the saved id list still includes them, so a desktop
		// edit doesn't silently strip their extra fields.
		if (models) {
			profile.models = models.map((id) => {
				const entry = existing?.models?.find((e) => modelId(e) === id);
				return typeof entry === "object" ? entry : id;
			});
		}
		if (token === "") {
			// explicit clear
		} else if (typeof token === "string") {
			profile.token = token;
		} else if (existing?.token !== undefined) {
			profile.token = existing.token;
		}
		return profile;
	}

	private afterChange(name: string): void {
		// Re-materialize so the change is picked up on next session creation.
		const profile = findProfile(name);
		if (profile) {
			try {
				materializeProfile(name, profile);
			} catch (err) {
				console.warn(`[profiles] re-materialization failed for '${name}'`, err);
			}
		}
		this.notifyChanged();
	}

	/**
	 * Sync packages edits made under any used profile back to the source settings.
	 *
	 * Only profiles that actually spell out a `packages` list get to speak for it.
	 * `syncProfilePackagesToSource` reads an absent key as "no packages" and
	 * *deletes* the shared global list, but materialized profiles only carry the
	 * model keys (`PROFILE_SETTINGS_KEYS`), so every profile without a package
	 * list would wipe `~/.pi/agent/settings.json`'s `packages` on quit — the
	 * Packages pane came back empty after each restart while the npm installs
	 * stayed on disk. An explicit `[]` still syncs (that is a real removal).
	 */
	syncAllToSource(): void {
		for (const dir of this.usedProfileDirs) {
			try {
				if (!profileDeclaresPackages(dir)) continue;
				syncProfilePackagesToSource(dir);
			} catch (err) {
				console.warn(`[profiles] package sync failed for ${dir}`, err);
			}
		}
	}

	private notifyChanged(): void {
		try {
			this.onChanged?.();
		} catch (err) {
			console.warn("[profiles] change broadcast failed", err);
		}
	}
}
