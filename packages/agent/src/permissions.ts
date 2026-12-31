/**
 * Permission rule engine (no UI; the one filesystem read is the link walk in
 * `resolveCanonical`, so a rule judges the target the tools will actually open).
 *
 * Rule syntax: "Tool" or "Tool(specifier)" e.g.
 *   Bash · Bash(git *) · Bash(npm run *) · Edit(src/**) · Read(~/.ssh/*)
 *   mcp__github · mcp__github__*
 *
 * A rule's behavior used to be one of two values, which could not express the
 * request "run my file edits, but bring me git commits": that is neither an
 * allow of the command nor a denial of it. `ask` is the third value, and the
 * difference from the others is that it decides for the *dialog*, not for the
 * call — a match stops an unattended run and hands the call to a human.
 *
 * Evaluation order, and the order is the security property:
 *
 *   1. deny rules, across every source. No mode and no sandbox setting gets to
 *      reach past them — a rule the user wrote is a floor, not a preference.
 *   2. `plan`'s read-only tool list, which is a deny and so sits above the ask
 *      and allow rules for the same reason step 1 does.
 *   2b. the read-only sandbox's refusal of the file-writing tools, `Write` and `Edit`. An edit the sandbox
 *      would refuse at the tool layer is refused here first, so `ask` does not put a dialog in front of it.
 *      Shell commands are not on this list: the sandbox decides for them.
 *   3. the dangerous-command classifier, for Bash. Also above every mode, and
 *      also above `danger-full-access`: turning the sandbox off is not a request
 *      to stop classifying. A match is still terminal here — an ask rule below
 *      it cannot soften a `deny` into a question.
 *   3b. an escalated shell command (`escalate: true`) runs outside the sandbox, so it asks on every call. No
 *      allow rule and no mode decides it, and the classifier's refusal above still stands. A call with no
 *      justification, or one that asks to run in the background, is refused with no dialog.
 *   4. ask rules, across every source. A match returns `ask` and nothing below
 *      it (no allow rule, no mode) turns that into a run. This is the step the
 *      third behavior exists for.
 *   5. among allows, the first match decides, and there is deliberately no
 *      precedence between sources — every allow produces the same answer, so
 *      which one matched is not observable. `RULE_SOURCE_ORDER` still fixes the
 *      order rules are *collected* in, because that is what makes a rule's
 *      reported source stable.
 *   6. the mode's own answer to "nothing decided it": `agent` runs it, `ask`
 *      brings it to a person.
 *
 * The two ties, decided rather than left to the loop order:
 *
 *   - deny over ask. Step 1 runs first and returns, so a call matching both is
 *     refused. An ask never lifts a floor.
 *   - ask over allow. A standing allow ("don't ask again", which is the widest
 *     grant a session can hold) is exactly what an ask rule exists to punch
 *     through — ask me every time for git commits is written *because* some
 *     broad grant would otherwise swallow them. If allow won, the ask rule
 *     would work until the first broad grant and then go quiet, which is the
 *     one failure a user cannot see. The dialog keeps its side of the bargain
 *     the other way: an "always allow" answered for a scope replaces the
 *     session's ask rule of that same scope (the app layer does the
 *     replacement), so the button still means what it says.
 *
 * Step 3 is a filter, not a gate, and the difference matters at step 6: a
 * command the classifier does not recognise falls through to `agent` mode and
 * runs. What the classifier buys is that the commands it *does* recognise stop
 * there — it is not a whitelist, and nothing upstream treats its silence as
 * safety.
 *
 * YOLO (`config.yolo`) is the one input that changes this order, and it changes
 * exactly three rows: step 3's classifier is skipped (its Bash shape check
 * stays), step 4's ask rules are skipped, and step 6 answers `allow` whatever
 * the mode. Escalated Bash at step 3b is *denied* rather than approved, because
 * escalation is a request to leave the sandbox YOLO keeps. Deny rules, the plan
 * gate, the read-only write-tool gate, allow rules and the sandbox all remain.
 * The flag is session-only and can only be set by the interactive `/yolo`
 * command — see docs/dev/yolo-mode.md.
 *
 * What "a rule matches" means widens only in the direction that refuses. A deny or
 * ask rule for Bash matches a chained line when any one command in it does
 * (`bashRuleMatches`), and a file deny or ask rule also covers the sibling tools
 * that open the same files (`siblingRuleMatches`). Neither widens an allow rule:
 * on a chained line it must hold for every command in the line.
 *
 * Step 1 used to come after a `bypassPermissions` early return, so that one mode
 * was the only thing in the system that could overrule a user's own `deny`. That
 * line is gone; `deny-scan-first` was already written down as a security
 * invariant in `.labunbun/skills/code-review-security/SKILL.md:8`, and the code
 * was the thing that disagreed with it.
 */
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
	classifyDangerousCommand,
	type DangerousCommandMatch,
	type DangerousCommandPlatform,
} from "./dangerous-command.ts";
import { splitShellCommands, tokenizeShell } from "./shell-tokens.ts";
import type { PermissionMode, PermissionResult, SandboxMode } from "./types.ts";

export type RuleSource = "userSettings" | "projectSettings" | "localSettings" | "policy" | "cliArg" | "session";

export const RULE_SOURCE_ORDER: RuleSource[] = [
	"userSettings",
	"projectSettings",
	"localSettings",
	"policy",
	"cliArg",
	"session",
];

export interface PermissionRule {
	toolName: string;
	/** Raw specifier inside Tool(...); absent = bare tool rule. */
	specifier?: string;
	/**
	 * What a match decides. `allow` runs the call, `deny` refuses it, and `ask`
	 * neither: it forces the question, in every mode, including the ones that
	 * would have run the call unattended. See the evaluation order above for how
	 * the three rank against each other.
	 */
	behavior: "allow" | "deny" | "ask";
	source: RuleSource;
}

/** Parse "Tool" or "Tool(specifier)" into its parts; null when malformed. */
export function parseRuleText(text: string): { toolName: string; specifier?: string } | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	const open = trimmed.indexOf("(");
	if (open === -1) {
		if (trimmed.includes(")")) return null;
		return { toolName: trimmed };
	}
	if (!trimmed.endsWith(")")) return null;
	const toolName = trimmed.slice(0, open).trim();
	const specifier = trimmed.slice(open + 1, -1);
	if (!toolName) return null;
	// `Bash()` advertises a specifier but names none; treating it as the empty
	// wildcard would turn a typo into an allow-all (or deny-all) rule.
	if (specifier.trim() === "") return null;
	return { toolName, specifier };
}

/** Convert Windows paths to POSIX style for specifier matching. */
export function normalizePathSpec(specifier: string): string {
	return specifier.replace(/\\/g, "/");
}

const regexCacheLimit = 512;
const specifierRegexCache = new Map<string, RegExp>();
const bashWildcardRegexCache = new Map<string, RegExp>();

function rememberPattern(cache: Map<string, RegExp>, key: string, pattern: RegExp): RegExp {
	if (cache.size >= regexCacheLimit) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, pattern);
	return pattern;
}

/**
 * Glob → RegExp: ** crosses directories, * stays within a segment.
 *
 * A double star that opens a segment and is followed by a slash stands for any
 * number of directories, including none: `src/` + double star + `/*.ts` must name
 * `src/a.ts` as well as `src/x/a.ts`. Read as a bare `.*` followed by a literal
 * slash, it demanded one directory more than that, and a deny rule written that
 * way missed every file directly under its prefix.
 */
export function specifierToRegExp(specifier: string): RegExp {
	const cached = specifierRegexCache.get(specifier);
	if (cached !== undefined) return cached;
	let pattern = "";
	for (let i = 0; i < specifier.length; i++) {
		const char = specifier[i];
		if (char === "*") {
			if (specifier[i + 1] === "*") {
				if (specifier[i + 2] === "/" && (i === 0 || specifier[i - 1] === "/")) {
					pattern += "(?:.*/)?";
					i += 2;
				} else {
					pattern += ".*";
					i++;
				}
			} else {
				pattern += "[^/]*";
			}
		} else if (char === "?") {
			pattern += "[^/]";
		} else {
			pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return rememberPattern(specifierRegexCache, specifier, new RegExp(`^${pattern}$`));
}

/**
 * Programs whose positional arguments are files they read. Used to extend
 * file deny rules across the shell (see extractBashFilePaths).
 */
const FILE_READING_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"type",
	"strings",
	"od",
	"xxd",
	"hexdump",
	"base64",
	"nl",
	"tac",
	"cp",
	"install",
	// The same list is the shell's reach into a *write* deny as well (`mv`,
	// `tee`), and a deny that covers only `cat` is a deny with a manual page.
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"ack",
	"sed",
	"awk",
	"gawk",
	"mawk",
	"dd",
	"mv",
	"tee",
	"tar",
	"zip",
	"unzip",
	"7z",
	"rsync",
	"scp",
	"diff",
	"cmp",
	"sort",
	"uniq",
	"cut",
	"wc",
	"comm",
	"join",
	"paste",
	"split",
	"gzip",
	"gunzip",
	"bzip2",
	"bunzip2",
	"xz",
	"unxz",
	"zstd",
	"unzstd",
	"shasum",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"md5sum",
	"b2sum",
]);

/** Shell metacharacters that separate one command from the next. */
export { COMMAND_SEPARATOR_RE, tokenizeShell } from "./shell-tokens.ts";

// Long-form design notes: docs/dev/command-classifier.md
/**
 * The scripts hidden inside one shell segment: `$(...)`, backticks, and process
 * substitution. They run as part of the same segment, so a command the outer
 * splitter sees as `git status` can be `git status $(rm -rf ~)`.
 */
const NESTED_SCRIPT_RE = /\$\(([^()]*)\)|`([^`]*)`|[<>]\(([^()]*)\)/g;

/** Whether the line hides a command inside another one, in any of the three spellings. */
const NESTED_COMMAND_RE = /\$\(|`|[<>]\(/;

function nestedShellScripts(command: string): string[] {
	const scripts: string[] = [];
	for (const match of command.matchAll(NESTED_SCRIPT_RE)) {
		const script = match[1] ?? match[2] ?? match[3];
		if (script) scripts.push(script);
	}
	return scripts;
}

// Long-form design notes: docs/dev/command-classifier.md
/** Best-effort extraction of file paths a shell command would read or write. */
export function extractBashFilePaths(command: string): string[] {
	const found: string[] = [];

	// A substitution runs a command of its own; its operands are paths this
	// command reaches just as surely as its visible arguments are.
	for (const script of nestedShellScripts(command)) found.push(...extractBashFilePaths(script));

	for (const segment of splitShellCommands(command)) {
		const tokens = tokenizeShell(segment);
		if (tokens.length === 0) continue;

		// Redirections apply regardless of which program runs: `> f`, `>> f`,
		// `< f`, `2> f`, and the attached forms (`>f`).
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			const redirect = token.match(/^\d*(?:>>|>|<)(.*)$/);
			if (!redirect) continue;
			const attached = redirect[1];
			const target = attached !== "" ? attached : tokens[i + 1];
			if (target && !target.startsWith("&")) found.push(target);
		}

		// Positional arguments of known file-reading programs. Strip a leading
		// path so `/bin/cat` and `cat` are treated alike.
		const program = (tokens[0].split("/").pop() ?? "").replace(/\.exe$/i, "").toLowerCase();
		if (!FILE_READING_COMMANDS.has(program)) continue;
		// `dd` names its operand instead of taking it positionally.
		if (program === "dd") {
			for (const token of tokens.slice(1)) {
				const operand = /^(?:if|of)=(.+)$/.exec(token);
				if (operand?.[1]) found.push(operand[1]);
			}
			continue;
		}
		for (const token of tokens.slice(1)) {
			if (token.startsWith("-")) continue; // flag
			if (/^\d*(?:>>|>|<)/.test(token)) continue; // redirection, handled above
			if (/^\d+$/.test(token)) continue; // bare count, e.g. `head -n 5`
			found.push(token);
		}
	}

	return found.filter((path) => path.length > 0);
}

// Long-form design notes: docs/dev/command-classifier.md
/** Tools whose file deny rules a Bash command should also be held to. */
const FILE_TOOL_NAMES = new Set(["Read", "Edit", "Write", "NotebookEdit"]);

/** The built-in tools that write a file directly, which the read-only sandbox refuses before anything else. */
const FILE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit"]);

/**
 * Does a Bash command touch a file that a file-tool rule protects? Returns the
 * offending path so the verdict can name it.
 *
 * Asked of deny rules and of ask rules, and **not** of allow rules: a file deny
 * or ask is a statement about what the user wants held back, and Bash would be
 * an open bypass around either one — the deny case unrefused a whole category
 * of writes, the ask case silently unasked. An allow is one-directional by
 * design (granting a file tool says nothing about the shell), so it is excluded
 * here rather than symmetrically included.
 */
interface MatchCache {
	canonical: Map<string, string>;
	fold: Map<string, boolean>;
}

function bashHitsFileRule(rule: PermissionRule, input: unknown, cwd: string, cache?: MatchCache): string | null {
	if (!FILE_TOOL_NAMES.has(rule.toolName) || rule.specifier === undefined) return null;
	if (typeof input !== "object" || input === null) return null;
	const command = (input as Record<string, unknown>).command;
	if (typeof command !== "string") return null;
	for (const path of extractBashFilePaths(command)) {
		if (pathMatches(path, rule.specifier, cwd, cache)) return path;
	}
	return null;
}

/**
 * One Bash specifier against one command string. `*` is the only wildcard; every
 * other character, `?` included, stands for itself — an unescaped `?` made
 * `Bash(curl https://x/?a=1)` a pattern that could not match its own command, and
 * `Bash(?)` a regular expression that does not compile.
 */
function bashWildcardMatches(specifier: string, command: string): boolean {
	const pattern = specifier.trim();
	if (pattern === "*" || pattern === "") return true;
	let regex = bashWildcardRegexCache.get(pattern);
	if (regex === undefined) {
		const escaped = pattern.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[\\s\\S]*");
		regex = rememberPattern(bashWildcardRegexCache, pattern, new RegExp(`^${escaped}$`));
	}
	return regex.test(command);
}

/**
 * The command the shell will actually run, with quoting and escapes removed and
 * whitespace folded.
 *
 * Used only to widen deny/ask matching: `git pu"sh" origin`, `git\ push origin`
 * and `git push origin` are one command to the shell, and a deny written
 * against the last one must not be escaped by spelling the first. Allow
 * matching deliberately keeps the literal text — widening an allow is the
 * direction that grants a call the person did not name.
 */
function normalizeShellCommand(command: string): string {
	let out = "";
	let quote: '"' | "'" | null = null;
	for (let i = 0; i < command.length; i++) {
		const char = command[i] ?? "";
		if (quote === "'") {
			if (char === "'") quote = null;
			else out += char;
			continue;
		}
		if (quote === '"') {
			if (char === '"') {
				quote = null;
				continue;
			}
			if (char === "\\" && i + 1 < command.length) {
				out += command[++i];
				continue;
			}
			out += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (char === "\\" && i + 1 < command.length) {
			out += command[++i];
			continue;
		}
		out += char;
	}
	return out.replace(/\s+/g, " ").trim();
}

/**
 * Does a deny or ask rule cover this text in either spelling? The raw form
 * keeps the wildcard grammar exact; the normalized form catches the quoting
 * that would otherwise make the same command unrecognizable.
 */
function bashRuleCoversText(specifier: string, text: string): boolean {
	if (bashWildcardMatches(specifier, text)) return true;
	const normalizedSpecifier = normalizeShellCommand(specifier);
	const normalizedText = normalizeShellCommand(text);
	if (normalizedSpecifier === specifier.trim() && normalizedText === text.trim()) return false;
	return bashWildcardMatches(normalizedSpecifier, normalizedText);
}

/** Stands in for the `&` of a redirection while a line is split, so `2>&1` is not read as a separator. */
const REDIRECT_AMPERSAND = "\u0000";

/**
 * The commands a Bash line runs, as a rule sees them. `splitShellCommands` reads
 * every `&` as a separator; the ones inside `2>&1`, `>&2` and `&>file` are
 * redirections, and splitting there would turn `npm test 2>&1` into two commands
 * and a single-command line into a compound one.
 */
function bashRuleCommands(command: string): string[] {
	const masked = command.replace(/([<>])&|&(>)/g, (_, before?: string, after?: string) =>
		before ? `${before}${REDIRECT_AMPERSAND}` : `${REDIRECT_AMPERSAND}${after}`,
	);
	return splitShellCommands(masked).map((part) => part.replaceAll(REDIRECT_AMPERSAND, "&"));
}

/**
 * Does a Bash rule with a specifier cover this call?
 *
 * A line that chains commands (`a && b`, `a; b`, `a | b`) is several calls in one,
 * and the three behaviors read that the way their direction needs:
 *
 *   - deny and ask match when the whole line does or when any one command in it
 *     does. A prefix rule (`git push *`) is otherwise defeated by putting anything
 *     in front of the command it names.
 *   - allow matches only when the whole line does and, for a line of several
 *     commands, each command does too. `git status*` says nothing about what
 *     follows a `;`. A specifier that is itself a chain (`a && b`, typed that way
 *     by a "don't ask again" answer) is an exact statement about the whole line and
 *     is matched as one.
 *
 * A line of one command is matched exactly as it always was, by the whole line
 * alone.
 *
 * Two asymmetries beyond the split:
 *
 *   - deny and ask compare the command with quoting and escapes removed as well
 *     as literally, because `git pu"sh"` and `git\ push` are the command the
 *     rule names to the shell. Allow keeps the literal text only: widening a
 *     grant is the one direction that hands over a call nobody named.
 *   - a substitution (`$(...)`, backticks, process substitution) runs inside a
 *     segment the splitter sees as one command. For deny and ask its script is
 *     tested as a command of its own. For allow it is the opposite: a standing
 *     grant (`git *`) must not cover a line that runs something else inside it,
 *     so such a line is only allowed by a rule that spells it exactly.
 */
function bashRuleMatches(behavior: PermissionRule["behavior"], specifier: string, input: unknown): boolean {
	if (typeof input !== "object" || input === null) return false;
	const command = String((input as Record<string, unknown>).command ?? "").trim();
	const parts = bashRuleCommands(command);

	if (behavior !== "allow") {
		if (bashRuleCoversText(specifier, command)) return true;
		if (parts.some((part) => bashRuleCoversText(specifier, part))) return true;
		return nestedShellScripts(command).some((script) => bashRuleMatches(behavior, specifier, { command: script }));
	}

	if (NESTED_COMMAND_RE.test(command) && specifier.trim() !== command) return false;
	const whole = bashWildcardMatches(specifier, command);
	if (!whole || parts.length <= 1 || bashRuleCommands(specifier).length > 1) return whole;
	return parts.every((part) => bashWildcardMatches(specifier, part));
}

/** Does a tool input match a specifier, per that tool's matching grammar? */
export function inputMatchesSpecifier(
	toolName: string,
	specifier: string,
	input: unknown,
	cwd: string,
	cache?: MatchCache,
): boolean {
	if (typeof input !== "object" || input === null) return false;
	const record = input as Record<string, unknown>;

	switch (toolName) {
		case "Bash":
			// Wildcard matching over the whole command line: "git *" matches any
			// git invocation, "git push*" matches prefixed forms, plain text is
			// an exact match. `evaluatePermissions` asks more than this of a
			// compound line (see `bashRuleMatches`); this is the single-pattern test.
			return bashWildcardMatches(specifier, String(record.command ?? "").trim());
		case "Edit":
		case "Write":
		case "Read":
		case "NotebookEdit": {
			const filePath = String(record.file_path ?? record.notebook_path ?? "");
			if (!filePath) return false;
			return pathMatches(filePath, specifier, cwd, cache);
		}
		default: {
			// MCP tools and unknown tools: match against the raw string form.
			if (toolName.startsWith("mcp__")) {
				if (specifier === "*") return true;
				return toolName === specifier || toolName.startsWith(`${specifier}__`);
			}
			return false;
		}
	}
}

/**
 * Whether rule matching folds case on the volume holding `anchor`. It is a
 * property of the volume, not the platform: macOS can be formatted
 * case-sensitive and Windows supports per-directory case sensitivity. Probe
 * once per volume by flipping the case of an existing name and asking whether
 * it resolves to the same inode; an unprobeable volume refuses to fold.
 */
const caseFoldCache = new Map<string, boolean>();
function sameDirEntry(dir: string, name: string): boolean {
	const flipped = name.replace(/[A-Za-z]/, (char) =>
		char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase(),
	);
	if (flipped === name) return false;
	try {
		const a = lstatSync(join(dir, name));
		const b = lstatSync(join(dir, flipped));
		return a.dev === b.dev && a.ino === b.ino;
	} catch {
		return false;
	}
}
function probeVolumeCase(dir: string): boolean {
	try {
		const name = basename(dir);
		if (name !== "" && /[A-Za-z]/.test(name) && dirname(dir) !== dir) return sameDirEntry(dirname(dir), name);
		for (const entry of readdirSync(dir)) {
			if (/[A-Za-z]/.test(entry)) return sameDirEntry(dir, entry);
		}
	} catch {
		// Unreadable volume: treat as case-sensitive, the refusing direction.
	}
	return false;
}
function foldsRulePathCase(anchor: string): boolean {
	const absolute = resolve(anchor);
	let key = `path:${absolute}`;
	let cursor = absolute;
	for (;;) {
		try {
			key = `dev:${statSync(cursor).dev}`;
			break;
		} catch {
			const parent = dirname(cursor);
			if (parent === cursor) break;
			cursor = parent;
		}
	}
	const cached = caseFoldCache.get(key);
	if (cached !== undefined) return cached;
	let current = absolute;
	let answer = false;
	for (;;) {
		try {
			const info = lstatSync(current);
			answer = probeVolumeCase(info.isDirectory() ? current : dirname(current));
			break;
		} catch {
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
	}
	caseFoldCache.set(key, answer);
	return answer;
}

/** Resolve the links in the part of `absolutePath` that exists, keeping the rest verbatim. */
function resolveExistingPrefix(absolutePath: string): string {
	const missing: string[] = [];
	let current = absolutePath;
	for (;;) {
		try {
			// A Windows realpath can come back extended-length prefixed; strip it so
			// the result still compares equal to the paths callers spell. `.native`
			// is what expands an 8.3 short name to the long one — the JS fallback
			// returns `PROGRA~1` verbatim, so a rule naming `Program Files` and a
			// call spelling the alias would otherwise be two different paths.
			const real = realpathSync.native(current).replace(/^\\\\\?\\/, "");
			return missing.length > 0 ? join(real, ...missing.reverse()) : real;
		} catch {
			const parent = dirname(current);
			if (parent === current) return absolutePath;
			missing.push(basename(current));
			current = parent;
		}
	}
}

/**
 * Resolve a path against cwd, collapsing `..`/`.` segments and following links
 * in the part that exists. The link walk is what keeps a rule naming `secret`
 * from being laundered by a symlink spelled `alias`: the tool opens the real
 * target, so the rule has to judge that same target. A path that does not exist
 * yet keeps its lexical resolution, which is where a Write is allowed to land.
 */
function resolveCanonical(filePath: string, cwd: string): string {
	return normalizePathSpec(resolveExistingPrefix(resolve(cwd, filePath)));
}

function pathMatches(filePath: string, specifier: string, cwd: string, cache?: MatchCache): boolean {
	const canonicalKey = `${filePath}\0${cwd}`;
	let file = cache?.canonical.get(canonicalKey);
	if (file === undefined) {
		file = resolveCanonical(filePath, cwd);
		cache?.canonical.set(canonicalKey, file);
	}
	let foldCase = cache?.fold.get(file);
	if (foldCase === undefined) {
		foldCase = foldsRulePathCase(file);
		cache?.fold.set(file, foldCase);
	}
	const spec = normalizePathSpec(specifier);
	const candidates = new Set<string>();
	const addCandidate = (value: string): void => {
		candidates.add(value);
		if (foldCase) candidates.add(value.toLowerCase());
	};
	addCandidate(file);

	// Workspace-relative form.
	const cwdKey = `${cwd}\0${cwd}`;
	let cwdCanonical = cache?.canonical.get(cwdKey);
	if (cwdCanonical === undefined) {
		cwdCanonical = resolveCanonical(cwd, cwd);
		cache?.canonical.set(cwdKey, cwdCanonical);
	}
	const normalizedCwd = `${cwdCanonical.replace(/\/$/, "")}/`;
	const underCwd = foldCase
		? file.toLowerCase().startsWith(normalizedCwd.toLowerCase())
		: file.startsWith(normalizedCwd);
	if (underCwd) addCandidate(file.slice(normalizedCwd.length));
	// ~ expansion.
	const rawHome = normalizePathSpec(process.env.USERPROFILE ?? process.env.HOME ?? "").replace(/\/+$/, "");
	if (rawHome) {
		const homes = new Set([rawHome]);
		try {
			const canonicalHome = resolveCanonical(rawHome, rawHome).replace(/\/+$/, "");
			if (canonicalHome) homes.add(canonicalHome);
		} catch {
			void 0;
		}
		for (const home of homes) {
			const underHome = foldCase
				? file.toLowerCase().startsWith(`${home.toLowerCase()}/`)
				: file.startsWith(`${home}/`);
			if (underHome) addCandidate(`~${file.slice(home.length)}`);
		}
	}

	const regex = specifierToRegExp(foldCase ? spec.toLowerCase() : spec);
	for (const candidate of candidates) {
		if (regex.test(candidate)) return true;
	}
	return false;
}

export interface PermissionEngineConfig {
	mode: PermissionMode;
	/**
	 * The other axis. Read here so the engine can refuse to widen access, not to
	 * decide anything: `danger-full-access` does not skip the classifier and does
	 * not skip the deny rules, and the one thing it does is tell the caller which
	 * policy to hand the process.
	 */
	sandbox: SandboxMode;
	rules: PermissionRule[];
	cwd: string;
	/**
	 * Whose command semantics the dangerous-command classifier reads a Bash line
	 * with. Defaults to the running platform; overridable so both sets of rules
	 * are testable from one machine rather than one of them being skipped.
	 */
	platform?: DangerousCommandPlatform;
	/**
	 * The read-only answer for every tool the caller registered, derived from the
	 * tool objects themselves (`collectReadOnlyToolNames`) rather than from
	 * {@link PLAN_MODE_READ_ONLY_TOOLS}.
	 *
	 * The engine is handed names, never tool objects, so a caller that holds the
	 * objects computes this once and hands the answer down; the plan gate then
	 * reads the same source the tools declare from. Absent, the gate falls back
	 * to the static list — callers with no tool objects (tests, embedders) keep
	 * working — and `plan-mode-allowlist.test.ts` holds the two in step.
	 */
	readOnlyToolNames?: ReadonlySet<string>;
	/**
	 * The session-only YOLO override, set by `/yolo` after a typed confirmation.
	 * Absent means false, and every host that cannot enable YOLO omits it — the
	 * safe default is the one the type system gives for free.
	 *
	 * It is deliberately not a `PermissionMode`: it composes with the two axes
	 * rather than replacing them, it cannot be persisted or resumed, and adding it
	 * to `PERMISSION_MODES` would put it in the settings schema, the CLI and the
	 * picker by construction. See docs/dev/yolo-mode.md.
	 */
	yolo?: boolean;
}

/**
 * Rule-based evaluation. Returns allow/deny when rules or modes decide; returns
 * ask when a human decision is needed — an ask rule demanded one, the
 * classifier flagged the command in a mode that asks, or the mode left the call
 * undecided. The caller (app layer) turns remaining asks into a dialog — or,
 * when there is nobody to ask, a deny.
 */
export function evaluatePermissions(
	toolName: string,
	input: unknown,
	config: PermissionEngineConfig,
): PermissionResult {
	// One evaluation resolves the same path and cwd once per call instead of
	// re-running realpath/stat for every rule that names a file.
	const matchCache: MatchCache = { canonical: new Map(), fold: new Map() };
	// 1. Deny rules, across every source. First, and with no mode above it.
	for (const rule of config.rules) {
		if (rule.behavior !== "deny") continue;
		if (ruleMatches(rule, toolName, input, config.cwd, matchCache)) {
			return { behavior: "deny", message: `Denied by ${rule.source} rule: ${formatRule(rule)}` };
		}
		// A file deny rule also covers shell commands that read that file —
		// otherwise Bash is an open bypass around every file deny rule.
		if (toolName === "Bash") {
			const path = bashHitsFileRule(rule, input, config.cwd, matchCache);
			if (path !== null) {
				return {
					behavior: "deny",
					message: `Denied by ${rule.source} rule: ${formatRule(rule)} (command accesses "${path}")`,
				};
			}
		}
	}

	// 2. `plan` is a deny, and it sits ABOVE the classifier as well as above the
	//    allow rules, for the same reason step 1 does: an allow rule must not buy
	//    a write in a mode whose whole promise is that there are none.
	//
	//    **Above the classifier is the half that was missing, and it had the mode
	//    backwards.** `Bash` is not in `PLAN_MODE_READ_ONLY_TOOLS`, so this check
	//    denies every shell command under `plan` — but the classifier returned
	//    first, and `decideDangerous` only made `agent` terminal, so `plan` fell
	//    through to `ask`. Measured with the engine called directly, before this
	//    move:
	//
	//        plan  rm -rf /     => ask    Blocked as a dangerous command: `rm` with a force option
	//        plan  git status   => deny   Plan mode: Bash is not allowed (read-only mode)
	//
	//    The safe command was hard-denied and only the destructive one reached a
	//    human, in the one mode whose promise is no shell at all. Answering that
	//    dialog let a shell command run while the session was in plan mode, and it
	//    took no user rule to reach — the ordering alone did it.
	//
	//    Hoisting changes nothing else, and that is checked rather than hoped: the
	//    classifier is gated on `toolName === "Bash"`, and `Bash` is exactly what
	//    this check denies, so every other tool already arrived here with the same
	//    answer it gets now.
	if (config.mode === "plan" && !isReadOnlyTool(toolName, config.readOnlyToolNames)) {
		return { behavior: "deny", message: `Plan mode: ${toolName} is not allowed (read-only mode)` };
	}

	// 2b. `read-only` is the file-tool half of the same promise. An edit the sandbox would refuse at the
	//     tool layer is refused here first, so `ask` does not put a dialog in front of a write that cannot
	//     happen. Shell commands are not on this list: the sandbox decides for them, and where it cannot
	//     hold the mode, the Bash tool refuses the command with the reason.
	if (config.sandbox === "read-only" && FILE_WRITE_TOOL_NAMES.has(toolName)) {
		return {
			behavior: "deny",
			message: `Read-only sandbox: ${toolName} is not allowed (no path is writable under this sandbox)`,
		};
	}

	// 3. The dangerous-command classifier, above every mode still standing and
	//    above the sandbox setting both ways. A match is terminal: it returns here,
	//    so no allow rule below can turn it into a pass. A non-match grants nothing
	//    on its own — it has no opinion — and the decision carries on below, where
	//    an allow rule or `agent` mode may still say yes. That is the limit worth
	//    stating: what this classifier does not recognise becomes an ordinary
	//    command, and the rules below are what an ordinary command gets.
	if (toolName === "Bash") {
		const command = readBashCommand(input);
		if (command === undefined) {
			// Long-form design notes: docs/dev/command-classifier.md
			return {
				behavior: "deny",
				message: `Bash: the call carries no readable string command, so nothing can be classified. Refused rather than treated as safe — a call that is not shaped like a Bash call should have failed schema validation first.`,
			};
		}
		// The shape check above is not a classifier decision, so YOLO keeps it. Only
		// the classification itself is skipped.
		if (!config.yolo) {
			const match = classifyDangerousCommand(command, config.platform);
			if (match) return decideDangerous(match, config.mode);
		}
	}

	// 3b. An escalated shell command runs outside the sandbox, so no rule and no mode decides it: it asks,
	//     on every call. The deny rules and the classifier have already spoken above, so a dangerous command
	//     never reaches a person here, and an allow rule or `agent` mode cannot buy the escalation a pass. A
	//     justification is required, because the dialog is the only place a person can judge whether the
	//     escalation is needed, and an empty one leaves nothing to judge.
	if (toolName === "Bash" && isEscalatedBash(input)) {
		if ((input as { run_in_background?: unknown }).run_in_background === true) {
			return {
				behavior: "deny",
				message: "Escalated command refused: it runs in the foreground, so it cannot also start in the background",
			};
		}
		const justification = escalationJustification(input);
		if (justification === undefined) {
			return {
				behavior: "deny",
				message:
					"Escalated command refused: it needs a justification, one sentence on why it cannot run inside the sandbox",
			};
		}
		// YOLO keeps the sandbox, and the only thing an escalated call asks for is
		// to leave it. There is no dialog left to judge that request, so the answer
		// is no — approving it would quietly undo the one confinement YOLO retains.
		if (config.yolo) {
			return {
				behavior: "deny",
				message:
					"Escalated command refused: YOLO mode keeps the sandbox, and this call asks to run outside it. Remove `escalate` to run it inside the sandbox, or leave YOLO with `/yolo off`.",
			};
		}
		return { behavior: "ask", message: `Runs outside the sandbox: ${justification}` };
	}

	// 4. Ask rules, across every source, above every allow and above every mode.
	//    A match comes back `ask` — the one verdict no mode resolves by itself:
	//    `agent` would otherwise have run the call, and the dialog is the entire
	//    point of the rule. This is where "file edits go through, but git commits
	//    come to me" is expressed, and it is checked before the allow loop below
	//    for the reason the file header pins down: an ask rule is written to
	//    survive the broad grants that would otherwise swallow it.
	//
	//    Under YOLO there is no dialog, so an ask rule has nothing left to do. It is
	//    skipped rather than turned into a deny: the user wrote it to be consulted,
	//    not refused, and a deny would make YOLO stop on rules it was chosen to
	//    spend. The deny loop at step 1 is not an ask and is untouched.
	if (!config.yolo) {
		for (const rule of config.rules) {
			if (rule.behavior !== "ask") continue;
			if (ruleMatches(rule, toolName, input, config.cwd, matchCache)) {
				return { behavior: "ask", message: `Asked by ${rule.source} rule: ${formatRule(rule)}` };
			}
			// The deny loop's Bash cross-check, asked of ask rules too: a file the
			// user wants to be consulted about is one the shell should not reach
			// silently either.
			if (toolName === "Bash") {
				const path = bashHitsFileRule(rule, input, config.cwd, matchCache);
				if (path !== null) {
					return {
						behavior: "ask",
						message: `Asked by ${rule.source} rule: ${formatRule(rule)} (command accesses "${path}")`,
					};
				}
			}
		}
	}

	// 5. Among allows, the first match decides. Which one that is depends on the
	//    order `config.rules` arrives in, so there is deliberately no precedence
	//    between sources here: every allow produces the same answer, and a rule
	//    that only *looked* stronger because it was later would be an ordering
	//    nobody chose. Denies already ran in step 1, so nothing below this can
	//    widen past one.
	for (const rule of config.rules) {
		if (rule.behavior !== "allow") continue;
		if (ruleMatches(rule, toolName, input, config.cwd, matchCache)) {
			return { behavior: "allow" };
		}
	}

	// 6. The mode's own answer to "nothing decided it": `agent` runs it,
	//    `ask` brings it to a person. YOLO is the standing answer to every
	//    question this step would have asked.
	if (config.yolo || config.mode === "agent") return { behavior: "allow" };
	return { behavior: "ask" };
}

/** The Bash tool's `command` field, when this call really is a Bash call. */
function readBashCommand(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const command = (input as Record<string, unknown>).command;
	return typeof command === "string" ? command : undefined;
}

// Long-form design notes: docs/dev/command-classifier.md
/**
 * What a classified command becomes, per mode.
 *
 * The `agent` arm's message used to end "No permission mode runs this without
 * an explicit rule naming it", which promises an escape hatch that does not
 * exist: `evaluatePermissions` calls this at step 3, above both the ask loop and
 * the allow loop, so no rule — allow or ask — lifts the refusal. What actually
 * spends a classified command is a person answering the dialog, which only
 * `ask` mode offers, and the message says that instead of pointing at a rule
 * that would not work.
 */
function decideDangerous(match: DangerousCommandMatch, mode: PermissionMode): PermissionResult {
	const why = `Blocked as a dangerous command: ${match.rule}`;
	if (mode === "agent") {
		return {
			behavior: "deny",
			message: `${why}. The refusal is final in this mode: no allow or ask rule lifts it, and only a person — answering the dialog in ask mode — can decide to spend it.`,
		};
	}
	return { behavior: "ask", message: why };
}

// Long-form design notes: docs/dev/command-classifier.md
/** Does a bare (specifier-less) MCP rule cover this tool? */
function mcpRuleMatches(ruleToolName: string, toolName: string): boolean {
	if (ruleToolName === toolName) return true;
	if (ruleToolName.includes("*")) return specifierToRegExp(ruleToolName).test(toolName);
	// Server-wide form: `mcp__github` covers every tool that server exposes.
	return toolName.startsWith(`${ruleToolName}__`);
}

/** The tools that only read a file or a tree, which a `Read(...)` deny or ask rule also covers. */
const READ_RULE_SIBLING_TOOLS: ReadonlySet<string> = new Set([
	"Grep",
	"Glob",
	"LS",
	"Digest",
	"InspectSqlite",
	"InspectArtifact",
	"InspectBinary",
	"InspectSourceMap",
	"CompareArtifacts",
	"InspectWebCapture",
]);

/** Of those, the ones handed a directory: a rule for what lies under it has to catch the directory itself. */
const DIRECTORY_WALKING_TOOLS: ReadonlySet<string> = new Set(["Grep", "Glob", "LS"]);

/** The path inputs of a sibling tool: the file tools' `file_path`/`notebook_path`, and the read tools' `path`, `paths`, `left` and `right`. */
function siblingToolPaths(toolName: string, input: unknown): string[] {
	if (typeof input !== "object" || input === null) return [];
	const record = input as Record<string, unknown>;
	const found: unknown[] = FILE_WRITE_TOOL_NAMES.has(toolName)
		? [record.file_path ?? record.notebook_path]
		: [record.path, record.left, record.right, ...(Array.isArray(record.paths) ? record.paths : [])];
	return found.filter((value): value is string => typeof value === "string" && value !== "");
}

/**
 * A path rule written for one tool, asked of another tool that opens the same
 * files: `Read(secret/**)` also holds `Grep`, `Glob`, `LS` and the inspect tools,
 * and `Edit(...)`, `Write(...)` and `NotebookEdit(...)` hold one another. Without
 * this a rule is a statement about a tool's name rather than about the file, and
 * `Grep` on a denied path reads it back.
 *
 * Only for deny and ask. An allow is one-directional by design — a grant for
 * `Read` says nothing about `Grep` — so it keeps naming only its own tool, and
 * nothing here makes any allow rule allow more than it did.
 */
function siblingRuleMatches(
	rule: PermissionRule,
	toolName: string,
	input: unknown,
	cwd: string,
	cache?: MatchCache,
): boolean {
	const specifier = rule.specifier;
	if (rule.behavior === "allow" || specifier === undefined) return false;
	const covered =
		rule.toolName === "Read"
			? READ_RULE_SIBLING_TOOLS.has(toolName)
			: FILE_WRITE_TOOL_NAMES.has(rule.toolName) && FILE_WRITE_TOOL_NAMES.has(toolName);
	if (!covered) return false;
	return siblingToolPaths(toolName, input).some(
		(path) =>
			pathMatches(path, specifier, cwd, cache) ||
			(DIRECTORY_WALKING_TOOLS.has(toolName) && pathMatches(join(path, "x"), specifier, cwd, cache)),
	);
}

function ruleMatches(rule: PermissionRule, toolName: string, input: unknown, cwd: string, cache?: MatchCache): boolean {
	if (rule.specifier === undefined && rule.toolName.startsWith("mcp__")) {
		return mcpRuleMatches(rule.toolName, toolName);
	}
	if (rule.toolName !== toolName && rule.toolName !== "*") {
		return siblingRuleMatches(rule, toolName, input, cwd, cache);
	}
	if (rule.specifier === undefined) return true; // bare tool rule
	if (toolName === "Bash") return bashRuleMatches(rule.behavior, rule.specifier, input);
	return inputMatchesSpecifier(toolName, rule.specifier, input, cwd, cache);
}

// Long-form design notes: docs/dev/command-classifier.md
/** What plan mode still permits: the tools that only look at the world, and the one that only asks about it. */
export const PLAN_MODE_READ_ONLY_TOOLS: readonly string[] = [
	"Read",
	"Grep",
	"Glob",
	"LS",
	"BashOutput",
	"WebFetch",
	"WebSearch",
	"Digest",
	"InspectSqlite",
	"InspectArtifact",
	"InspectBinary",
	"InspectSourceMap",
	"CompareArtifacts",
	"InspectWebCapture",
	"RepoMap",
	"DetectReverseEngines",
	"TaskList",
	"TaskGet",
	"Skill",
	"SwarmMessage",
	"SwarmNote",
	"AskUserQuestion",
	"EnterPlanMode",
	"ExitPlanMode",
];

/**
 * Whether plan mode still permits this tool.
 *
 * A caller-provided set wins: it was derived from the live tool objects, so the
 * declaration on the tool is what decides. Otherwise the static list is the
 * answer — it is also the reference the bilateral test measures every built-in
 * declaration against, so the two readings cannot drift apart.
 */
function isReadOnlyTool(toolName: string, declared?: ReadonlySet<string>): boolean {
	return declared ? declared.has(toolName) : PLAN_MODE_READ_ONLY_TOOLS.includes(toolName);
}

/** Whether a Bash call asks to run outside the sandbox. Only a literal `true` counts, so a stray string cannot escalate. */
function isEscalatedBash(input: unknown): boolean {
	return typeof input === "object" && input !== null && (input as { escalate?: unknown }).escalate === true;
}

/** The justification an escalated call carries, or undefined when there is none worth showing a person. */
function escalationJustification(input: unknown): string | undefined {
	const raw = (input as { justification?: unknown }).justification;
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed === "" ? undefined : trimmed;
}

/**
 * The names of the tools whose own declaration says they only read.
 *
 * Presence in the set is the whole answer: `isReadOnly` is asked with an empty
 * input object, which is what every declaration in this build answers from
 * (`() => true` / `() => false`). A declaration that ever wanted the input
 * itself could not be folded into a set — it would have to be asked at the call
 * site — so the empty object is a deliberate, visible limit rather than a
 * hidden one.
 */
export function collectReadOnlyToolNames(
	tools: ReadonlyArray<{ name: string; isReadOnly?: (input: never) => boolean }>,
): ReadonlySet<string> {
	const names = new Set<string>();
	for (const tool of tools) {
		if (tool.isReadOnly?.({} as never)) names.add(tool.name);
	}
	return names;
}

export function formatRule(rule: PermissionRule): string {
	return rule.specifier !== undefined ? `${rule.toolName}(${rule.specifier})` : rule.toolName;
}

/**
 * Parse a settings rule string array — `permissions.allow`, `permissions.deny`,
 * or `permissions.ask`. The behavior is the list's name, not a field of its
 * entries; the syntax inside each string is the same for all three.
 */
export function parseRuleList(
	entries: string[],
	behavior: PermissionRule["behavior"],
	source: RuleSource,
): PermissionRule[] {
	const rules: PermissionRule[] = [];
	for (const entry of entries) {
		const parsed = parseRuleText(entry);
		if (parsed) rules.push({ ...parsed, behavior, source });
	}
	return rules;
}
