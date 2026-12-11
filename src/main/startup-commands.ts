/**
 * Slash commands for the startup card's "/" menu.
 *
 * A live session answers `listCommands` from its own resource loader, which the
 * SDK builds when the session is created. The startup card runs before any
 * session exists, so this scans the same filesystem sources for the folder and
 * profile the card picked: prompt templates and skills, named exactly as the
 * live session names them (`promptName`, `skill:name`) so a command typed into
 * the card still resolves once the chat starts.
 *
 * Extensions are deliberately NOT loaded (`noExtensions`): filling a menu must
 * never execute extension code. Extension-registered commands appear once the
 * session binds and the composer's own command list takes over.
 */

import "./sdk-shim.ts";
import type { CommandDTO } from "../shared/ipc-types.ts";

/** The slice of the SDK's resource loader this file touches. Declared
 *  structurally because the loader is not part of the curated SDK types — the
 *  desktop only needs "scan prompt files + skill folders for a directory". */
interface ResourceLoaderLike {
	reload(): Promise<void>;
	getPrompts(): { prompts: { name: string; description?: string }[] };
	getSkills(): { skills: { name: string; description?: string }[] };
}

type ResourceLoaderCtor = new (options: {
	cwd: string;
	agentDir: string;
	settingsManager: unknown;
	noExtensions: boolean;
}) => ResourceLoaderLike;

interface SdkBits {
	DefaultResourceLoader: ResourceLoaderCtor;
	SettingsManager: { create(cwd: string, agentDir: string, options?: { projectTrusted?: boolean }): unknown };
}

let sdkBits: Promise<SdkBits> | null = null;

function loadSdk(): Promise<SdkBits> {
	sdkBits ??= import("@roam-agent/roam-sdk").then((mod) => {
		const bits = mod as unknown as Partial<SdkBits>;
		if (!bits.DefaultResourceLoader || !bits.SettingsManager) {
			throw new Error("@roam-agent/roam-sdk does not expose its resource loader");
		}
		return bits as SdkBits;
	});
	return sdkBits;
}

/** Prompt templates and skills are files the user edits rarely; the card asks
 *  once per menu open, and a 30s window collapses repeated opens (each card
 *  reset re-asks) without hiding a template added a moment ago for long. */
const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { at: number; commands: CommandDTO[] }>();

/** Commands a new session in `cwd` under `agentDir` would offer, filesystem-only. */
export async function listStartupCommands(cwd: string, agentDir: string): Promise<CommandDTO[]> {
	if (!cwd) return [];
	const key = `${cwd}\u0000${agentDir}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.commands;
	let commands: CommandDTO[] = [];
	try {
		const { DefaultResourceLoader, SettingsManager } = await loadSdk();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
			noExtensions: true,
		});
		await loader.reload();
		for (const prompt of loader.getPrompts().prompts) {
			commands.push({ name: prompt.name, description: prompt.description ?? "", source: "prompt" });
		}
		for (const skill of loader.getSkills().skills) {
			commands.push({
				name: `skill:${skill.name}`,
				description: skill.description ?? "",
				source: "skill",
			});
		}
	} catch {
		// A folder that cannot be scanned (deleted, unreadable, odd package) just
		// means no suggestions — the card still starts the chat.
		commands = [];
	}
	commands.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
	cache.set(key, { at: Date.now(), commands });
	return commands;
}