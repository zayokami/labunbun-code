import type { EditorKind } from "./editing-mode.ts";

/**
 * Commands this component dispatches itself, which no caller-supplied registry
 * knows about. They are merged into one table that the prompt's completion,
 * the `?` overlay, the pad's wheel and `/help` all read, so a command that
 * works is also a command a user can find: typing `/he` offers `/help`, not
 * `/help-uganda` alone. `/quit` is listed with `/exit` because the switch
 * accepts both, and an alias that completes is an alias nobody has to know.
 */
const BUILT_IN_COMMANDS: Array<[string, string]> = [
	["/clear", "Clear transcript"],
	["/exit", "Exit"],
	["/quit", "Exit"],
	["/help", "List commands"],
];

/**
 * The one suggestion table. The REPL's own commands come first as a base and
 * the caller's registry wins on a name collision, so a host that learns a
 * better description for `/help` is not overruled by this file.
 */
export function suggestionTable(commands?: Array<[string, string]>): Array<[string, string]> {
	const byName = new Map<string, string>(BUILT_IN_COMMANDS);
	for (const [name, description] of commands ?? []) byName.set(name, description);
	return [...byName].sort(([a], [b]) => a.localeCompare(b));
}

export const KEYS_HELP = `Keys:
  Enter send · Shift+Enter newline · ↑/↓ history · Esc interrupt · Ctrl+O transcript · Ctrl+E thinking · Ctrl+C exit (twice when idle)`;

/**
 * Appended to the key list when modal editing is on. Without it `/help` promised
 * the one thing vim mode changes: the editor claims Escape first, so the press
 * that leaves insert (or drops a half-typed command) never reaches the session.
 */
export const VIM_KEYS_HELP = `  vim: i/a insert · v/V select · Esc normal`;

/**
 * The same promise for modeless editing. Unlike vim this one does not change what
 * Escape does: `EmacsEngine` declines the key, because there is no mode to leave,
 * so the interrupt stands — and the list says so rather than implying otherwise.
 *
 * Only keys the engine actually handles are listed. The overlay test walks every
 * advertised key against the engine, so a row here for a command that has not
 * landed is a failing test rather than a lie that ships.
 */
export const EMACS_KEYS_HELP = `  emacs: C-a/e ends · C-f/b char · M-f/b word · C-k line · C-w region · C-x u undo`;

/**
 * Help text built from the command table the REPL was given, so a command added
 * to the registry cannot go missing from `/help`.
 */
function matchesQuery(name: string, description: string, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return `${name} ${description}`.toLowerCase().includes(needle);
}

export function helpText(
	commandSuggestions?: Array<[string, string]>,
	editor: EditorKind = "none",
	query = "",
): string {
	const all = suggestionTable(commandSuggestions);
	const trimmed = query.trim();
	const rows = trimmed ? all.filter(([name, description]) => matchesQuery(name, description, trimmed)) : all;
	if (trimmed && rows.length === 0) {
		return `No commands match "${trimmed}". Try /help to list every command.`;
	}
	const width = Math.max(...rows.map(([name]) => name.length));
	const lines = rows.map(([name, description]) => `  ${name.padEnd(width)}  ${description}`);
	// One line per editor, never both, and none at all when there is no editor:
	// the plain list stays byte-identical for everyone not in one, which is what
	// the test pins.
	const keys =
		editor === "vim"
			? `${KEYS_HELP}\n${VIM_KEYS_HELP}`
			: editor === "emacs"
				? `${KEYS_HELP}\n${EMACS_KEYS_HELP}`
				: KEYS_HELP;
	const heading = trimmed ? `Commands matching "${trimmed}":` : "Commands:";
	return `${heading}\n${lines.join("\n")}\n\n${keys}`;
}

function editDistance(a: string, b: string): number {
	const rows = a.length + 1;
	const cols = b.length + 1;
	const dp: number[] = new Array(cols);
	for (let j = 0; j < cols; j++) dp[j] = j;
	for (let i = 1; i < rows; i++) {
		let previous = dp[0] ?? 0;
		dp[0] = i;
		for (let j = 1; j < cols; j++) {
			const current = dp[j] ?? 0;
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			dp[j] = Math.min((dp[j] ?? 0) + 1, (dp[j - 1] ?? 0) + 1, previous + cost);
			previous = current;
		}
	}
	return dp[cols - 1] ?? 0;
}

export function suggestCommands(input: string, commands?: Array<[string, string]>, limit = 3): string[] {
	const target = input.trim().toLowerCase();
	if (!target) return [];
	const scored: Array<{ name: string; distance: number }> = [];
	for (const [name] of suggestionTable(commands)) {
		const candidate = name.toLowerCase();
		if (candidate === target) continue;
		const distance = editDistance(target, candidate);
		const prefix = candidate.startsWith(target) || target.startsWith(candidate);
		const threshold = candidate.length >= 6 ? 2 : 1;
		const prefixMatch = prefix && target.length >= 2 && Math.abs(candidate.length - target.length) <= 12;
		if (distance <= threshold || prefixMatch) {
			scored.push({ name, distance: prefixMatch ? 0 : distance });
		}
	}
	scored.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
	return scored.slice(0, limit).map((entry) => entry.name);
}

/** One command row as the structured `/help` panel draws it. */
export interface HelpCommand {
	name: string;
	/** The descriptive half, with any usage suffix taken off. */
	description: string;
	/** The argument form, shown beside the description in a quieter colour. */
	usage?: string;
}

export interface HelpGroup {
	title: string;
	commands: HelpCommand[];
}

export interface HelpKeyRow {
	keys: string;
	what: string;
}

/** The data the `/help` panel renders, kept apart from the plain-text fallback. */
export interface HelpPanelData {
	groups: HelpGroup[];
	keys: HelpKeyRow[];
	editor?: { label: string; what: string };
	total: number;
	query?: string;
}

const HELP_KEY_ROWS: HelpKeyRow[] = [
	{ keys: "Enter", what: "send" },
	{ keys: "Shift+Enter", what: "newline" },
	{ keys: "↑/↓", what: "history" },
	{ keys: "Esc", what: "interrupt" },
	{ keys: "Ctrl+O", what: "transcript" },
	{ keys: "Ctrl+E", what: "thinking" },
	{ keys: "Ctrl+C", what: "exit (twice when idle)" },
];

export const HELP_GROUP_ORDER = [
	"Session",
	"Model & permissions",
	"Context & tasks",
	"Workspace & tools",
	"Interface",
	"Skills & plugins",
	"Other",
] as const;

export type HelpGroupTitle = (typeof HELP_GROUP_ORDER)[number];

const GROUP_BY_COMMAND: Record<string, HelpGroupTitle> = {
	"/help": "Session",
	"/clear": "Session",
	"/exit": "Session",
	"/quit": "Session",
	"/status": "Session",
	"/config": "Session",
	"/login": "Session",
	"/logout": "Session",
	"/doctor": "Session",
	"/resume": "Session",
	"/rename": "Session",
	"/export": "Session",

	"/model": "Model & permissions",
	"/think": "Model & permissions",
	"/mode": "Model & permissions",
	"/permissions": "Model & permissions",
	"/yolo": "Model & permissions",
	"/autonomy": "Model & permissions",

	"/compact": "Context & tasks",
	"/trim": "Context & tasks",
	"/autocompact": "Context & tasks",
	"/context": "Context & tasks",
	"/cost": "Context & tasks",
	"/cache": "Context & tasks",
	"/checkpoint": "Context & tasks",
	"/plan": "Context & tasks",
	"/todo": "Context & tasks",
	"/tasks": "Context & tasks",
	"/fork": "Context & tasks",
	"/tree": "Context & tasks",
	"/rewind": "Context & tasks",
	"/btw": "Context & tasks",
	"/explain": "Context & tasks",

	"/agents": "Workspace & tools",
	"/subagents": "Workspace & tools",
	"/mcp": "Workspace & tools",
	"/memory": "Workspace & tools",
	"/map": "Workspace & tools",
	"/map-refresh": "Workspace & tools",
	"/init": "Workspace & tools",
	"/yoshi": "Workspace & tools",
	"/migrate": "Workspace & tools",
	"/ps": "Workspace & tools",
	"/stop": "Workspace & tools",
	"/activity": "Workspace & tools",
	"/swarm": "Workspace & tools",
	"/gamepad": "Workspace & tools",

	"/theme": "Interface",
	"/snow": "Interface",
	"/vim": "Interface",
	"/emacs": "Interface",
	"/tokens": "Interface",
	"/help-uganda": "Interface",
	"/hal": "Interface",
};

/** Which section of `/help` a command belongs under. */
export function helpGroupFor(name: string): HelpGroupTitle {
	const known = GROUP_BY_COMMAND[name];
	if (known !== undefined) return known;
	if (name.startsWith("/skill-")) return "Skills & plugins";
	return "Other";
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Split the registry's `description: /name usage` convention into the sentence
 * a reader scans and the argument form beside it. The full original line stays
 * in `helpText` for the plain-text fallback and compatibility.
 */
export function splitCommandDescription(name: string, description: string): { description: string; usage?: string } {
	const match = new RegExp(`^(.*?):\\s*${escapeRegExp(name)}(?:\\s+(.*))?$`).exec(description.trim());
	if (!match) return { description: description.trim() };
	const summary = (match[1] ?? "").trim();
	const usage = (match[2] ?? "").trim();
	return usage ? { description: summary, usage } : { description: summary };
}

/** Longest description `/help` prints before cutting it at a boundary. */
export const HELP_DESCRIPTION_MAX = 64;

/**
 * Keep a help description to one short line. Built-in commands already state a
 * terse summary, but skill and plugin descriptions are written for the model
 * and can run for sentences; the panel takes the first clause or word-bounded
 * prefix so the list stays scannable.
 */
export function conciseHelpDescription(text: string): string {
	const line = (text.split("\n")[0] ?? "").trim();
	if (line.length <= HELP_DESCRIPTION_MAX) return line;
	const boundary = line.search(/[.;:](?=\s)/);
	if (boundary >= 12 && boundary <= HELP_DESCRIPTION_MAX) return line.slice(0, boundary).trim();
	const cut = line.lastIndexOf(" ", HELP_DESCRIPTION_MAX - 1);
	return `${line.slice(0, cut > 12 ? cut : HELP_DESCRIPTION_MAX - 1).trimEnd()}…`;
}

/** Build the structured `/help` panel from the same table `helpText` prints. */
export function helpPanelData(
	commandSuggestions?: Array<[string, string]>,
	editor: EditorKind = "none",
	query = "",
): HelpPanelData {
	const trimmed = query.trim();
	const rows = suggestionTable(commandSuggestions)
		.filter(([name, description]) => matchesQuery(name, description, trimmed))
		.map(([name, description]) => {
			const parsed = splitCommandDescription(name, description);
			return {
				name,
				group: helpGroupFor(name),
				description: conciseHelpDescription(parsed.description),
				...(parsed.usage ? { usage: parsed.usage } : {}),
			};
		});
	const groups = HELP_GROUP_ORDER.map((title) => ({
		title,
		commands: rows
			.filter((row) => row.group === title)
			.map(({ name, description, usage }) => ({ name, description, usage })),
	})).filter((group) => group.commands.length > 0);
	const editorLine =
		editor === "vim"
			? { label: "vim", what: "i/a insert · v/V select · Esc normal" }
			: editor === "emacs"
				? { label: "emacs", what: "C-a/e ends · C-f/b char · M-f/b word · C-k line · C-w region · C-x u undo" }
				: undefined;
	return {
		groups,
		keys: HELP_KEY_ROWS,
		...(editorLine ? { editor: editorLine } : {}),
		total: rows.length,
		...(trimmed ? { query: trimmed } : {}),
	};
}
