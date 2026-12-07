/**
 * Inline panel cards — shared shapes and the notice detector.
 *
 * Extensions draw configuration panels in the terminal: a heading, one
 * `key: value` line per setting, then a `Sources:` list naming the config files
 * that were read (and an env-override line). The desktop parses that block back
 * out of the `notify` text and paints a form instead of a wall of text.
 *
 * Nothing here knows about a specific extension — the fields come from the
 * printed keys and values, and the write target comes from the printed file
 * list. Per-extension knowledge would rot as soon as the extension shipped a
 * new key; this file only understands the *format*.
 *
 * Renderer-safe: no node imports.
 */

export interface PanelFieldDTO {
	key: string;
	label: string;
	kind: "toggle" | "select" | "text";
	value: string | boolean;
	options?: string[];
	hint?: string;
	/** Pinned by an env var (or otherwise not writable): shown, never saved. */
	locked?: boolean;
	lockReason?: string;
}

/** Colour of a row's status chip. */
export type PanelRowKind = "ok" | "warn" | "error" | "muted";

export interface PanelRowDTO {
	/** Stable row id (`#3`, or the index for a checklist). */
	id: string;
	label: string;
	/** Secondary line: owner, dependency, path… */
	detail?: string;
	/** Short chip text ("pending", "running", "connected"). */
	state?: string;
	stateKind?: PanelRowKind;
	/** Card action this row runs when clicked (see `PanelCardDTO.actions`). */
	action?: string;
	disabled?: boolean;
}

export interface PanelActionDTO {
	id: string;
	label: string;
	/** Drawn as the card's primary button. */
	primary?: boolean;
	/** Hover text explaining what the action does (plan-review choices). */
	hint?: string;
}

interface PanelBaseDTO {
	panelId: string;
	tabId: string;
	/** Which detector produced this card (`config-json`, `status-list`, `select`). */
	source: string;
	title: string;
	description?: string;
	/** Footer buttons (dismiss, refresh, run…). */
	actions?: PanelActionDTO[];
	/** Small print under the card (file list, env overrides). */
	notes: string[];
	/** Rendered-markdown body above the controls (a plan under review). */
	body?: string;
}

/** An editable settings form backed by a JSON file. */
export interface PanelFormCardDTO extends PanelBaseDTO {
	kind: "form";
	fields: PanelFieldDTO[];
	/** Absolute path the form writes. */
	targetPath: string;
}

/**
 * Rows of `label` + `state`: a command's inventory (tasks, servers, files) or,
 * with `selectable`, a picker whose click answers the prompt that printed it.
 */
export interface PanelListCardDTO extends PanelBaseDTO {
	kind: "list";
	rows: PanelRowDTO[];
	/** Line shown in place of the rows when the inventory is empty. */
	empty?: string;
	/** Rows act as radio buttons: choosing one answers the waiting command. */
	selectable?: boolean;
	/**
	 * The chosen row id (picker only). `undefined` = still open, `null` =
	 * dismissed: both make the card a record instead of a control.
	 */
	picked?: string | null;
	/**
	 * The footer action the user chose (plan review). Set means the card is a
	 * record: the buttons go away until the next review replaces it.
	 */
	answered?: boolean;
}

export type PanelCardDTO = PanelFormCardDTO | PanelListCardDTO;

/** One renderer → main call against an open card. */
export interface PanelApplyRequestDTO {
	panelId: string;
	/** form: the submitted field values. */
	values?: PanelValues;
	/** picker: the chosen row id (omitted on dismiss). */
	choice?: string;
	/** list: a footer action, or the row's own `action`. */
	action?: string;
	/** list: the row that triggered `action`. */
	row?: string;
}

export interface PanelApplyResultDTO {
	/** Refreshed card: a save changes values, a pick marks the row. */
	panel?: PanelCardDTO;
	/** Status line under the card. */
	message?: string;
}

export type PanelValues = Record<string, string | boolean>;

// ─── parsing ────────────────────────────────────────────────────────────────

const BOOL_TOKENS: Readonly<Record<string, boolean>> = {
	true: true,
	on: true,
	yes: true,
	enabled: true,
	false: false,
	off: false,
	no: false,
	disabled: false,
};

/** `key: value` on one line, key shaped like an identifier (snake/camel/kebab). */
const PAIR_LINE = /^([A-Za-z][A-Za-z0-9_.-]{0,40})\s*:\s*(\S.*)$/;
const ENV_LINE = /^env(?:ironment)?\s+overrides?\s*:\s*(.*)$/i;
/** A file reference inside the sources list: `- /path/to/x.json: loaded`. */
const SOURCE_LINE = /^[-*•]?\s*(~?[\\/]?\S*[\\/]\S*?)\s*:\s*(.+)$/;
const SOURCE_HEADER = /^(?:config\s+)?(?:sources?|files?|paths?)\s*:?$/i;

/**
 * A printed scalar. `undefined` means "this line is prose, not a setting"
 * (a sentence, an error message, a long path) — those must never become
 * editable fields.
 */
function parseScalar(raw: string): string | number | boolean | undefined {
	const token = raw.trim();
	if (!token) return undefined;
	const bool = BOOL_TOKENS[token.toLowerCase()];
	if (bool !== undefined) return bool;
	if (/^-?\d+(?:\.\d+)?$/.test(token)) return Number(token);
	if (token.length > 64) return undefined;
	// Sentence-shaped prose ("Error: cannot read X.") is not an option value.
	if (/\s/.test(token) && /[.!?]$/.test(token)) return undefined;
	return token;
}

export interface PanelEntryValue {
	key: string;
	/** The value as printed — the fallback when the config file is unreadable. */
	value: string | number | boolean;
}

export interface ConfigPanelParse {
	/** Heading line above the pairs, when the extension printed one. */
	title?: string;
	entries: PanelEntryValue[];
	/** Config files the panel named, in the order it printed them. */
	sources: Array<{ path: string; state: string }>;
	/** Env vars the panel said override settings. */
	envKeys: string[];
}

/** Split a source state into "loaded" vs anything else (missing / error). */
export function sourceIsLoaded(state: string): boolean {
	return /^(?:loaded|read|used|exists?|found|present|active)$/i.test(state.trim());
}

/**
 * Read a TUI settings block. Line-based on purpose: a flattened dump loses the
 * boundaries the field list depends on, and merging two keys into one line
 * would invent settings the extension never printed.
 */
export function parseConfigPanel(text: string): ConfigPanelParse | null {
	if (!text.includes("\n")) return null;
	const entries: PanelEntryValue[] = [];
	const sources: Array<{ path: string; state: string }> = [];
	const envKeys: string[] = [];
	let title: string | undefined;
	let inSources = false;
	for (const rawLine of text.split(/\r?\n/)) {
		// Bullet lists (`- /path: loaded`, `- env overrides: …`) carry the same
		// `key: value` shape, so the marker is stripped before anything else.
		const line = rawLine.trim().replace(/^[-*•]\s+/, "").trim();
		if (!line) continue;
		const envLine = ENV_LINE.exec(line);
		if (envLine) {
			for (const token of (envLine[1] ?? "").split(/[,\s]+/)) {
				if (/^[A-Z][A-Z0-9_]{3,}$/.test(token)) envKeys.push(token);
			}
			continue;
		}
		if (SOURCE_HEADER.test(line)) {
			inSources = true;
			continue;
		}
		if (inSources) {
			const ref = SOURCE_LINE.exec(line);
			if (ref) {
				sources.push({ path: ref[1]!.trim(), state: ref[2]!.trim() });
				continue;
			}
		}
		const pair = PAIR_LINE.exec(line);
		if (pair) {
			const value = parseScalar(pair[2]!);
			if (value !== undefined) {
				entries.push({ key: pair[1]!, value });
				continue;
			}
		}
		if (!title && !entries.length && line.length <= 80) title = line;
	}
	if (entries.length < 2) return null;
	const seen = new Set<string>();
	for (const entry of entries) {
		if (seen.has(entry.key)) return null;
		seen.add(entry.key);
	}
	return { title, entries, sources, envKeys };
}

/**
 * Is `key` pinned by one of the printed env overrides? Env names are
 * `PREFIX_<KEY>` in screaming snake, so a suffix match is the portable rule.
 */
export function envPinsKey(envKeys: readonly string[], key: string): boolean {
	const suffix = `_${key.replace(/[.-]/g, "_").toUpperCase()}`;
	return envKeys.some((env) => env.endsWith(suffix));
}

/** `managed_browser` / `cursorOverlay` / `some.key` -> "Managed browser". */
export function humanizePanelKey(key: string): string {
	const words = key
		.replace(/[._-]+/g, " ")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.trim()
		.toLowerCase();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

// ─── status lists ───────────────────────────────────────────────────────────

/** `#3 [pending] Investigate the crash` — the task-row convention. */
const TASK_ROW = /^#(\S{1,12})\s+\[([^\]]{1,24})\]\s+(.+)$/;
/** `- [x] Write the test` — the checkbox convention. */
const CHECK_ROW = /^[-*•]\s+\[([ xX✓~>=])\]\s+(.+)$/;

/** `in_progress` reads as `in progress`; a spelled status (`OK`, `x`) stays. */
function stateLabel(raw: string): string {
	const value = raw.trim();
	return /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(value) ? value.replace(/_+/g, " ") : value;
}

/** Map a printed state to a colour. Keyword match only — no per-extension table. */
function stateKindOf(state: string): PanelRowKind {
	const value = state.trim().toLowerCase();
	if (!value) return "muted";
	if (/^(?:fail|failed|failure|error|errored|cancell?ed|blocked|rejected|invalid|missing|crash\w*|✗|✘)\b/.test(value)) return "error";
	if (/^(?:in[ _-]?progress|running|active|started|working|doing|busy|starting|connecting|reconnect\w*|disconnected)\b/.test(value))
		return "warn";
	if (/\b(?:needs?[ _-]?(?:sign|log)[-_ ]?in|unauthori[sz]ed|expired|timed out)\b/.test(value)) return "warn";
	if (/^(?:done|complete|completed|closed|ok|passed|success|successful|connected|enabled|ready|live|on)\b/.test(value)) return "ok";
	if (/^(?:✓|✔|x)$/.test(value)) return "ok";
	return "muted";
}

/** `name: state` — the status dump a command prints (`/mcp` is the first one). */
const STATUS_LINE = /^([^:\n]{1,40}[^:\s]):\s(\S.*)$/;

/** Status words that read as a state but carry no colour of their own. */
const MUTED_STATE = /^(?:disabled|paused|idle|skipped|pending|queued|unknown|n\/a|not configured)$/i;

/**
 * Whether one parsed row reads as a status, not as prose that happened to hold
 * a colon. Only single-row dumps need this: two lines that both parse as rows
 * are already a shape a sentence cannot fake.
 */
function rowReadsAsStatus(row: PanelRowDTO): boolean {
	return row.stateKind !== "muted" || MUTED_STATE.test((row.state ?? "").trim());
}

export interface PanelListParse {
	/** The heading the command printed, else the convention's own name. */
	title: string;
	rows: PanelRowDTO[];
	/** What the command said while it has nothing to list (`No tasks.`). */
	empty?: string;
	/** The sentence after the empty line — usually where to add entries. */
	description?: string;
}

/**
 * Whether a `ui.select` can be answered by an inline picker card.
 *
 * A select whose last option is a free-text escape ("Other") cannot be: the
 * row would answer with the literal label where the caller expects to open a
 * text prompt. Those keep the modal — that is how the ask-user tool asks its
 * single-choice questions, while a command's own menu has a closed option
 * list and belongs in the transcript next to the command.
 */
export function selectFitsPicker(options: readonly string[]): boolean {
	const last = options[options.length - 1];
	return options.length > 0 && !/^other$/i.test((last ?? "").trim());
}

/**
 * Read a command's printed inventory (`/tasks` is the first one): either
 * `#id [state] subject` rows or a `- [ ]` checklist. Every line has to be a row
 * (plus at most one short heading), so a stray sentence with a bullet in it
 * stays a toast, not a card — but a single row is still a row (`/tasks` with
 * one task, a one-item checklist), because the row shape itself is unmistakable.
 */
export function parseStatusList(text: string): PanelListParse | null {
	const rows: PanelRowDTO[] = [];
	let heading: string | undefined;
	let shape: "task" | "check" | null = null;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const task = TASK_ROW.exec(line);
		if (task) {
			if (shape === "check") return null;
			shape = "task";
			const state = stateLabel(task[2]!);
			// `#3 [pending] Fix it (alice) [async] [blocked by #1, #2]`: the
			// convention's trailing tags carry the owner and the waiting-on list.
			const detail: string[] = [];
			let label = task[3]!.trim();
			const blocked = /\s*\[blocked by ([^\]]+)\]\s*$/.exec(label);
			if (blocked) {
				detail.unshift(`blocked by ${blocked[1]!.trim()}`);
				label = label.slice(0, blocked.index).trim();
			}
			if (/\s*\[async\]\s*$/.test(label)) {
				detail.unshift("async");
				label = label.replace(/\s*\[async\]\s*$/, "").trim();
			}
			const owner = /\s*\(([^()]{1,40})\)\s*$/.exec(label);
			if (owner) {
				detail.unshift(owner[1]!.trim());
				label = label.slice(0, owner.index).trim();
			}
			const row: PanelRowDTO = { id: `#${task[1]}`, label, state, stateKind: stateKindOf(state) };
			if (detail.length) row.detail = detail.join(" · ");
			rows.push(row);
			continue;
		}
		const check = CHECK_ROW.exec(line);
		if (check) {
			if (shape === "task") return null;
			shape = "check";
			const done = /[xX✓]/.test(check[1]!);
			rows.push({
				id: String(rows.length + 1),
				label: check[2]!.trim(),
				state: done ? "done" : "todo",
				stateKind: done ? "ok" : "muted",
			});
			continue;
		}
		// One short heading above the rows is part of the block; anything else
		// means this notice is prose.
		if (!rows.length && !heading && line.length <= 80) {
			heading = line.replace(/:$/, "").trim();
			continue;
		}
		return null;
	}
	if (!shape || !rows.length) return null;
	return { title: heading || (shape === "task" ? "Tasks" : "Checklist"), rows };
}

/**
 * Read a `name: state` status dump as rows (`/mcp` prints one per configured
 * server). Indented lines continue the row above as its detail (the MCP
 * status prints a connection error that way), and a comma-separated value
 * keeps its first segment as the state chip; a trailing `(codemode)`-style note
 * on that segment is the exposure, so it moves into the detail (`(none)` is
 * dropped — nothing is exposed). Two rows are
 * a card by shape; one row only when its value really names a status, so a
 * stray notice that happens to hold a colon stays a toast.
 */
export function parseStatusMap(text: string): PanelListParse | null {
	const rows: PanelRowDTO[] = [];
	let heading: string | undefined;
	for (const rawLine of text.split(/\r?\n/)) {
		if (!rawLine.trim()) continue;
		if (/^\s/.test(rawLine)) {
			const last = rows[rows.length - 1];
			if (!last) return null;
			last.detail = last.detail ? `${last.detail} ${rawLine.trim()}` : rawLine.trim();
			continue;
		}
		const line = rawLine.trim();
		const match = STATUS_LINE.exec(line);
		if (!match) {
			if (!rows.length && !heading && line.length <= 80 && !line.includes(":")) {
				heading = line;
				continue;
			}
			return null;
		}
		const label = match[1]!.trim();
		const [first, ...rest] = match[2]!.trim().split(/,\s*/);
		let state = stateLabel(first ?? "");
		// `disabled (codemode)`: the exposure belongs beside the tools count, not
		// inside the state chip. `(none)` carries no information — the server has
		// nothing exposed — so it is dropped rather than shown as detail.
		const exposure = /\s*\(([^()]{1,40})\)\s*$/.exec(state);
		if (exposure && state.slice(0, exposure.index).trim()) {
			if (!/^none$/i.test(exposure[1]!.trim())) rest.unshift(exposure[1]!.trim());
			state = state.slice(0, exposure.index).trim();
		}
		const kind = stateKindOf(state);
		// `config error: mcp.json: …` — the label carries the verdict here.
		const row: PanelRowDTO = {
			id: label,
			label,
			state,
			stateKind: kind === "muted" && /(?:error|fail|invalid|missing)/i.test(label) ? "error" : kind,
		};
		if (rest.length) row.detail = rest.join(", ");
		rows.push(row);
	}
	if (!rows.length) return null;
	if (rows.length === 1 && !rowReadsAsStatus(rows[0]!)) return null;
	return { title: heading || "Status", rows };
}

/** Trailing verbs an empty inventory tacks onto its subject (`MCP servers configured`). */
const EMPTY_FILLER = /^(?:configured|found|defined|registered|available|installed|enabled|created|present|set|yet|left|remaining|exist|exists)$/i;

/**
 * Read a command's empty inventory (`No tasks.`, `No MCP servers configured.
 * Add them to …`) as a card with **no** rows, so a command that has nothing to
 * show still answers in the transcript instead of dropping a toast.
 *
 * Format-only: the notice has to open with `No <plural subject>` — one to three
 * words, optionally followed by a filler verb — and the rest of the notice (the
 * `Add them to …` hint a command prints) becomes the card's description rather
 * than being thrown away. A subject that names one thing (`No MCP server named
 * "x"`) or a long prose notice is not an inventory and stays a toast.
 */
export function parseEmptyList(text: string): PanelListParse | null {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 300) return null;
	const sentences = trimmed.split(/(?<=[.!?])\s+/);
	if (sentences.length > 3) return null;
	const lead = sentences[0]!.trim();
	const head = /^no\s+(.+?)[.!]?$/i.exec(lead);
	if (!head) return null;
	const words = head[1]!.trim().split(/\s+/);
	while (words.length > 1 && EMPTY_FILLER.test(words[words.length - 1]!)) words.pop();
	if (!words.length || words.length > 3) return null;
	// `status`, `analysis`, `address`: singular nouns end in `s` too.
	const subject = words[words.length - 1]!;
	if (!/[a-z]s$/i.test(subject) || /(?:ss|us|is|ys)$/i.test(subject)) return null;
	const phrase = words.join(" ");
	if (/[:=]/.test(phrase)) return null;
	// Sentence-style: `Tasks`, `MCP servers` — the subject as the command names it.
	const title = /^[a-z]/.test(phrase) ? phrase[0]!.toUpperCase() + phrase.slice(1) : phrase;
	const description = sentences.slice(1).join(" ").trim();
	const parsed: PanelListParse = { title, rows: [], empty: lead };
	if (description) parsed.description = description.length > 240 ? `${description.slice(0, 239)}…` : description;
	return parsed;
}