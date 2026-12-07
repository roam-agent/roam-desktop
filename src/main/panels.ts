/**
 * Inline panel cards — main-process side.
 *
 * Extensions draw panels in the terminal and the SDK hands the desktop the same
 * text through `ctx.ui.notify`; commands ask questions through `ctx.ui.select`.
 * `PanelStore` turns both into a `PanelCardDTO` the renderer paints in the
 * transcript, and owns whatever the card does:
 *
 *  - a config block becomes an editable form and `PanelStore` does the
 *    write-back (the block is consumed, so no toast duplicates the card);
 *  - a status list (`#1 [pending] …`, `- [x] …`) becomes a read-only card;
 *  - a `ui.select` becomes a picker card whose click answers the command;
 *  - the plan-review dialog becomes the same card shape with the plan as its
 *    markdown body and the approve/stay choices as footer buttons.
 *
 * Nothing in here is specific to one extension — that knowledge would rot the
 * moment the extension added a key. The card is derived from what the command
 * printed:
 *
 *   fields   one per `key: value` pair, labelled from the key, a boolean-ish
 *            value (enabled/disabled, on/off, true/false) becoming a toggle
 *   values   the file's own value when the file already sets the key, the
 *            printed value otherwise
 *   target   the last config file the panel listed that exists (the list is
 *            printed in precedence order, so the last one is the effective
 *            layer); when none exist yet, the first listed path is created
 *   writes   only keys the user actually changed, merged into that file, so
 *            unknown keys and the rest of the document survive untouched
 *   locked   keys the panel said are overridden by an env var are shown but
 *            never written — storing them would look effective and not be
 *
 * `showList()` is the same card without a detector, so a future panel (a task
 * board, an MCP server list) can be pushed by a command with its own actions
 * and needs no renderer change.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, normalize, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
	envPinsKey,
	humanizePanelKey,
	parseConfigPanel,
	parseEmptyList,
	parseStatusList,
	sourceIsLoaded,
	type ConfigPanelParse,
	type PanelActionDTO,
	type PanelApplyRequestDTO,
	type PanelApplyResultDTO,
	type PanelCardDTO,
	type PanelFieldDTO,
	type PanelFormCardDTO,
	type PanelListCardDTO,
	type PanelValues,
	parseStatusMap,
} from "../shared/panels.ts";
import { IPC } from "../shared/ipc-types.ts";

interface GenericHandle {
	parsed: ConfigPanelParse;
	filePath: string;
	/** Every file the panel listed, so a refreshed card keeps its footnotes. */
	files: Array<{ path: string; state: string }>;
	/** JSON object the settings live in; `null` = top level of the document. */
	wrapper: string | null;
	/** JSON type each key had on disk, so a save writes it back as-is. */
	types: Record<string, "boolean" | "number" | "string">;
	/** Values the form opened with: a save writes only what changed. */
	initial: Record<string, string | boolean>;
}

interface FormHandle {
	kind: "form";
	tabId: string;
	card: PanelFormCardDTO;
	/** Absolute config file the form writes. */
	targetPath: string;
	generic: GenericHandle;
}

interface ListHandle {
	kind: "list";
	tabId: string;
	card: PanelListCardDTO;
	/** Picker: settles the command's `ui.select` (undefined = dismissed). */
	settle?: (choice: string | undefined) => void;
	/** Plan review: settles with the chosen footer action (undefined = tab closed). */
	settleAction?: (action: string | undefined) => void;
	/** Inventory card: what its footer buttons and clickable rows do. */
	onAction?: (action: string, row?: string) => PanelApplyResultDTO | Promise<PanelApplyResultDTO>;
}

type PanelHandle = FormHandle | ListHandle;

export interface PanelStoreDeps {
	send(tabId: string, channel: string, payload: unknown): void;
	cwdFor(tabId: string): string | undefined;
}

// ─── helpers ────────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function expandPath(raw: string, cwd: string): string {
	const given = raw.trim();
	if (given === "~" || given.startsWith("~/") || given.startsWith("~\\")) {
		return normalize(homedir() + given.slice(1));
	}
	return isAbsolute(given) ? normalize(given) : resolve(cwd, given);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** Where the settings live inside the document: top level, or one wrapper object. */
function pickWrapper(doc: Record<string, unknown>, keys: readonly string[]): string | null {
	if (keys.every((key) => key in doc)) return null;
	let best: { name: string; hits: number } | null = null;
	for (const [name, value] of Object.entries(doc)) {
		if (!isPlainObject(value)) continue;
		const hits = keys.filter((key) => key in value).length;
		if (hits > 0 && (!best || hits > best.hits)) best = { name, hits };
	}
	return best && best.hits * 2 >= keys.length ? best.name : null;
}

function fallbackTitle(filePath: string): string {
	const name = basename(filePath).replace(/\.json$/i, "").replace(/[._-]+/g, " ");
	return `${humanizePanelKey(name)} settings`;
}

// ─── building ───────────────────────────────────────────────────────────────

/**
 * The config file to write. The panel prints its sources in precedence order,
 * so the last one that exists is the layer currently in effect; with nothing on
 * disk yet, the first printed path is the natural place to create it.
 */
function resolveTarget(sources: ConfigPanelParse["sources"], cwd: string): { path: string; files: Array<{ path: string; state: string }> } | null {
	const files = sources.map((ref) => ({ path: expandPath(ref.path, cwd), state: ref.state }));
	const existing = files.filter((file) => existsSync(file.path));
	if (existing.length) {
		// Prefer the file the panel says it loaded; a later one wins ties.
		const loaded = existing.filter((file) => sourceIsLoaded(file.state));
		const pick = (loaded.length ? loaded : existing).at(-1)!;
		return { path: pick.path, files };
	}
	const created = files.find((file) => /\.json$/i.test(file.path)) ?? files[0];
	return created ? { path: created.path, files } : null;
}

interface FormBuild {
	card: PanelFormCardDTO;
	fields: PanelFieldDTO[];
	wrapper: string | null;
	types: GenericHandle["types"];
}

function buildGeneric(tabId: string, text: string, cwd: string, panelId: string): { card: PanelFormCardDTO; handle: FormHandle } | null {
	const parsed = parseConfigPanel(text);
	if (!parsed || !parsed.sources.length) return null;
	const target = resolveTarget(parsed.sources, cwd);
	if (!target) return null;
	const exists = existsSync(target.path);
	const doc = exists ? readJsonObject(target.path) : {};
	// An unreadable file must not be rewritten: the merge would drop whatever
	// we failed to parse.
	if (!doc) return null;
	const keys = parsed.entries.map((entry) => entry.key);
	const wrapper = pickWrapper(doc, keys);
	const scope = wrapper ? doc[wrapper] : doc;
	const disk = isPlainObject(scope) ? scope : {};
	// With a file on disk, the panel has to be describing it — otherwise the
	// form would edit a document the extension never read.
	if (exists && !keys.some((key) => key in disk)) return null;
	const built = buildCard(tabId, parsed, target.path, target.files, disk, wrapper, panelId);
	const initial: Record<string, string | boolean> = {};
	for (const field of built.fields) initial[field.key] = field.value;
	return {
		card: built.card,
		handle: {
			kind: "form",
			tabId,
			card: built.card,
			targetPath: target.path,
			generic: { parsed, filePath: target.path, files: target.files, wrapper: built.wrapper, types: built.types, initial },
		},
	};
}

function buildCard(
	tabId: string,
	parsed: ConfigPanelParse,
	filePath: string,
	files: Array<{ path: string; state: string }>,
	disk: Record<string, unknown>,
	wrapper: string | null,
	panelId: string,
): FormBuild {
	const types: GenericHandle["types"] = {};
	const fields: PanelFieldDTO[] = parsed.entries.map((entry) => {
		const stored = disk[entry.key];
		// The file's own type wins; the printed value only says what a default is.
		const kind: GenericHandle["types"][string] =
			typeof stored === "boolean" || typeof stored === "number" || typeof stored === "string"
				? (typeof stored as "boolean" | "number" | "string")
				: typeof entry.value === "boolean"
					? "boolean"
					: typeof entry.value === "number"
						? "number"
						: "string";
		types[entry.key] = kind;
		const scalar = stored === undefined || stored === null ? entry.value : stored;
		const value: string | boolean = typeof scalar === "boolean" ? scalar : String(scalar);
		const field: PanelFieldDTO = {
			key: entry.key,
			label: humanizePanelKey(entry.key),
			kind: typeof value === "boolean" ? "toggle" : "text",
			value,
		};
		if (envPinsKey(parsed.envKeys, entry.key)) {
			field.locked = true;
			field.lockReason = "overridden by an environment variable";
		}
		return field;
	});
	const notes = [`Saves to ${filePath}`];
	for (const file of files) {
		if (file.path === filePath) continue;
		notes.push(`${file.path} (${file.state})`);
	}
	if (parsed.envKeys.length) notes.push(`Env overrides: ${parsed.envKeys.join(", ")}`);
	return {
		card: {
			kind: "form",
			panelId,
			tabId,
			source: "config-json",
			title: parsed.title ?? fallbackTitle(filePath),
			description: "Written to disk on save. The extension reads this file when it next loads.",
			fields,
			targetPath: filePath,
			notes,
		},
		fields,
		wrapper,
		types,
	};
}

/** A command's printed inventory (tasks, checklists) as a read-only card. */
function buildStatusList(tabId: string, text: string, panelId: string): { card: PanelListCardDTO; handle: ListHandle } | null {
	const list = parseStatusList(text);
	const map = list ? null : parseStatusMap(text);
	// Nothing to list is still an answer: `No tasks.` becomes the same card with
	// no rows, so an empty command never falls back to a toast entry message.
	const empty = list || map ? null : parseEmptyList(text);
	const parsed = list ?? map ?? empty;
	if (!parsed) return null;
	const card: PanelListCardDTO = {
		kind: "list",
		panelId,
		tabId,
		// One source per shape, so `/tasks` and `/mcp` sit side by side while
		// each command's rerun refreshes its own card instead of stacking. An
		// empty inventory is keyed by its own subject for the same reason.
		source: list ? "status-list" : map ? "status-map" : `empty:${emptySourceKey(parsed.title)}`,
		title: parsed.title,
		rows: parsed.rows,
		notes: [],
	};
	if (parsed.empty) card.empty = parsed.empty;
	if (parsed.description) card.description = parsed.description;
	return { card, handle: { kind: "list", tabId, card } };
}

/** `MCP servers` → `mcp-servers`, so one empty card per subject. */
function emptySourceKey(title: string): string {
	return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "list";
}

/**
 * The plan-review choices, worded exactly like the (fallback) modal dialog so a
 * host that switches between the two never renames them.
 */
const PLAN_REVIEW_ACTIONS: readonly PanelActionDTO[] = [
	{
		id: "approveAcceptEdits",
		label: "Approve & auto-accept edits",
		primary: true,
		hint: "Run the plan with permission mode accept-edits (file edits unattended)",
	},
	{
		id: "approveAuto",
		label: "Approve & run in auto mode",
		hint: "Run the plan with permission mode auto (unclassified actions judged by the model, blocks offered for override)",
	},
	{
		id: "approveBypass",
		label: "Approve & bypass permissions",
		hint: "Run the plan fully automatically (permission mode bypass)",
	},
	{ id: "stay", label: "Stay in plan mode", hint: "Keep planning: the agent waits for your direction" },
];

// ─── applying ───────────────────────────────────────────────────────────────

function applyGeneric(handle: FormHandle, values: PanelValues, panelId: string, tabId: string): PanelApplyResultDTO {
	const spec = handle.generic;
	// A card may legitimately point at a file that does not exist yet (the panel
	// listed it as the place settings are expected); saving creates it.
	const doc = existsSync(spec.filePath) ? readJsonObject(spec.filePath) : {};
	if (!doc) throw new Error(`Cannot read ${spec.filePath}.`);
	const scope = spec.wrapper ? doc[spec.wrapper] : doc;
	const target = isPlainObject(scope) ? scope : doc;
	let changed = 0;
	for (const entry of spec.parsed.entries) {
		const submitted = values[entry.key];
		if (submitted === undefined) continue;
		// Env-pinned keys render but never write: the env var wins at load time.
		if (envPinsKey(spec.parsed.envKeys, entry.key)) continue;
		// Only what the user actually changed is written, so the file keeps its
		// original scope (a printed default is not a stored setting).
		// Compare as printed: IPC may hand a number back for a numeric field.
		if (String(submitted) === String(spec.initial[entry.key])) continue;
		const type = spec.types[entry.key] ?? "string";
		if (type === "boolean") {
			if (typeof submitted !== "boolean") continue;
			target[entry.key] = submitted;
		} else if (type === "number") {
			const numeric = typeof submitted === "number" ? submitted : Number(String(submitted).trim());
			if (!String(submitted).trim() || !Number.isFinite(numeric)) continue;
			target[entry.key] = numeric;
		} else {
			target[entry.key] = typeof submitted === "boolean" ? String(submitted) : submitted;
		}
		changed += 1;
	}
	if (changed) {
		mkdirSync(dirname(spec.filePath), { recursive: true });
		writeFileSync(spec.filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
	}
	const reloaded = readJsonObject(spec.filePath) ?? doc;
	const scopeAfter = spec.wrapper && isPlainObject(reloaded[spec.wrapper]) ? (reloaded[spec.wrapper] as Record<string, unknown>) : reloaded;
	const rebuilt = buildCard(tabId, spec.parsed, spec.filePath, spec.files, scopeAfter, pickWrapper(reloaded, spec.parsed.entries.map((entry) => entry.key)), panelId);
	spec.types = rebuilt.types;
	spec.wrapper = rebuilt.wrapper;
	spec.initial = Object.fromEntries(rebuilt.fields.map((field) => [field.key, field.value]));
	const message = changed ? `Saved ${changed === 1 ? "1 setting" : `${changed} settings`} to ${spec.filePath}` : `No changes to save`;
	return { panel: rebuilt.card, message };
}

// ─── store ──────────────────────────────────────────────────────────────────

export class PanelStore {
	private readonly panels = new Map<string, PanelHandle>();

	constructor(private readonly deps: PanelStoreDeps) {}

	/**
	 * Turn a notify into a panel card when it looks like a settings block or a
	 * status list. Returns true when consumed (the caller must not raise a toast).
	 */
	interceptNotify(tabId: string, message: string): boolean {
		let cwd = process.cwd();
		try {
			cwd = this.deps.cwdFor(tabId) ?? cwd;
		} catch {
			// Tab already gone: fall back to the app cwd, the card still renders.
		}
		const built = this.build(tabId, message, cwd);
		if (!built) return false;
		this.panels.set(built.card.panelId, built.handle);
		this.deps.send(tabId, IPC.push.panelShow, { tabId, panel: built.card });
		return true;
	}

	/**
	 * Paint a command's `ui.select` as a picker card instead of a modal overlay,
	 * and resolve with the row the user picked (undefined = dismissed).
	 */
	promptSelect(tabId: string, title: string, options: readonly string[]): Promise<string | undefined> {
		return new Promise((resolve) => {
			const panelId = randomUUID();
			const card: PanelListCardDTO = {
				kind: "list",
				panelId,
				tabId,
				source: "select",
				title,
				rows: options.map((option, index) => ({ id: `o${index}`, label: option })),
				selectable: true,
				actions: [{ id: "dismiss", label: "Dismiss" }],
				notes: [],
			};
			this.panels.set(panelId, { kind: "list", tabId, card, settle: resolve });
			this.deps.send(tabId, IPC.push.panelShow, { tabId, panel: card });
		});
	}

	/**
	 * Paint the SDK's plan-review dialog inside the transcript: the plan as a
	 * markdown body, the approve/stay choices as footer buttons. Resolves with
	 * the chosen action id (undefined = never answered).
	 */
	promptPlanReview(tabId: string, plan: string): Promise<string | undefined> {
		return new Promise((resolve) => {
			const panelId = randomUUID();
			const card: PanelListCardDTO = {
				kind: "list",
				panelId,
				tabId,
				source: "plan-review",
				title: "Plan ready for review",
				description: "Approve to leave plan mode, or stay to keep planning.",
				body: plan,
				rows: [],
				actions: PLAN_REVIEW_ACTIONS.map((action) => ({ ...action })),
				notes: [],
			};
			this.panels.set(panelId, { kind: "list", tabId, card, settleAction: resolve });
			this.deps.send(tabId, IPC.push.panelShow, { tabId, panel: card });
		});
	}

	/**
	 * Push an inventory card a command builds itself (a task board, an MCP
	 * server list) and route its buttons back. The renderer knows nothing about
	 * the command: `onAction` receives the card's action id plus the clicked row.
	 */
	showList(
		tabId: string,
		card: Omit<PanelListCardDTO, "kind" | "panelId" | "tabId">,
		onAction?: ListHandle["onAction"],
	): string {
		const panelId = randomUUID();
		const full: PanelListCardDTO = { ...card, kind: "list", panelId, tabId };
		this.panels.set(panelId, { kind: "list", tabId, card: full, onAction });
		this.deps.send(tabId, IPC.push.panelShow, { tabId, panel: full });
		return panelId;
	}

	private build(tabId: string, text: string, cwd: string): { card: PanelCardDTO; handle: PanelHandle } | null {
		const panelId = randomUUID();
		return buildGeneric(tabId, text, cwd, panelId) ?? buildStatusList(tabId, text, panelId);
	}

	/** Save a form, answer a picker, or run a list action. */
	apply(tabId: string, request: PanelApplyRequestDTO): PanelApplyResultDTO | Promise<PanelApplyResultDTO> {
		const handle = this.panels.get(request.panelId);
		if (!handle || handle.tabId !== tabId) throw new Error("This panel is no longer open.");
		if (handle.kind === "form") {
			if (!request.values) throw new Error("Nothing to save.");
			return applyGeneric(handle, request.values, request.panelId, tabId);
		}
		if (handle.settle) {
			const row = handle.card.rows.find((candidate) => candidate.id === request.choice);
			if (request.action !== "dismiss" && !row) throw new Error("That option is no longer offered.");
			this.panels.delete(request.panelId);
			handle.settle(row?.label);
			// `picked: null` records a dismissal so the card stops offering itself.
			return { panel: { ...handle.card, picked: row ? row.id : null }, message: row ? `Picked ${row.label}` : "Dismissed" };
		}
		if (handle.settleAction && request.action) {
			const action = handle.card.actions?.find((candidate) => candidate.id === request.action);
			if (!action) throw new Error("That choice is no longer offered.");
			this.panels.delete(request.panelId);
			handle.settleAction(action.id);
			// `answered` turns the card into a record: the buttons go away.
			return { panel: { ...handle.card, answered: true }, message: action.label };
		}
		if (request.action && handle.onAction) return handle.onAction(request.action, request.row);
		throw new Error("This panel is no longer open.");
	}

	/** Drop a panel when its tab goes away; a pending pick settles as dismissed. */
	forgetTab(tabId: string): void {
		for (const [id, handle] of this.panels) {
			if (handle.tabId !== tabId) continue;
			this.panels.delete(id);
			if (handle.kind === "list") {
				handle.settle?.(undefined);
				handle.settleAction?.(undefined);
			}
		}
	}
}