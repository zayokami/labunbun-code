import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export type Condition =
	| { kind: "all"; conditions: Condition[] }
	| { kind: "any"; conditions: Condition[] }
	| { kind: "not"; condition: Condition }
	| { kind: "eq"; field: string; value: string | number | boolean }
	| { kind: "includes"; field: string; value: string }
	| { kind: "regex"; field: string; pattern: string }
	| { kind: "prefix"; field: string; value: string }
	| { kind: "suffix"; field: string; value: string }
	| { kind: "truthy"; field: string }
	| { kind: "gte"; field: string; value: number }
	| { kind: "lte"; field: string; value: number };

export interface HeuristicAction {
	type: string;
	target?: string;
	value?: string;
	[key: string]: unknown;
}

export interface RegressionCase {
	id: string;
	context: Record<string, unknown>;
	expectedMatch: boolean;
}

export interface HeuristicRule {
	id: string;
	kind: "command" | "path" | "error" | "prompt" | "style" | "param";
	when: Condition;
	action: HeuristicAction;
	confidence: number;
	evidence: number;
	createdAt: number;
	cases?: Array<{ context: Record<string, unknown>; expected: boolean }>;
}

function fieldValue(context: Record<string, unknown>, field: string): unknown {
	let current: unknown = context;
	for (const part of field.split(".")) {
		if (current === null || current === undefined || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

export function evaluateCondition(condition: Condition, context: Record<string, unknown>): boolean {
	if (condition.kind === "all") return condition.conditions.every((entry) => evaluateCondition(entry, context));
	if (condition.kind === "any") return condition.conditions.some((entry) => evaluateCondition(entry, context));
	if (condition.kind === "not") return !evaluateCondition(condition.condition, context);
	const value = fieldValue(context, condition.field);
	if (condition.kind === "truthy") return Boolean(value);
	if (condition.kind === "eq") return value === condition.value;
	if (condition.kind === "gte") return typeof value === "number" && value >= condition.value;
	if (condition.kind === "lte") return typeof value === "number" && value <= condition.value;
	if (typeof value !== "string") return false;
	if (condition.kind === "includes") return value.includes(condition.value);
	if (condition.kind === "prefix") return value.startsWith(condition.value);
	if (condition.kind === "suffix") return value.endsWith(condition.value);
	try {
		return new RegExp(condition.pattern, "i").test(value);
	} catch {
		return false;
	}
}

export function matchRules(
	rules: readonly HeuristicRule[],
	context: Record<string, unknown>,
): HeuristicRule | undefined {
	const sorted = [...rules].sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id));
	return sorted.find((rule) => evaluateCondition(rule.when, context));
}

export const BUILTIN_RULES: readonly HeuristicRule[] = [
	{
		id: "builtin.error.json",
		kind: "error",
		when: {
			kind: "all",
			conditions: [
				{ kind: "regex", field: "output", pattern: "trailing comma|Unexpected token.*[}\\]]|JSON\\.parse" },
				{ kind: "regex", field: "output", pattern: "\\.jsonc?" },
			],
		},
		action: { type: "fix-json-trailing-comma" },
		confidence: 0.98,
		evidence: 100,
		createdAt: 0,
	},
	{
		id: "builtin.error.import",
		kind: "error",
		when: {
			kind: "all",
			conditions: [
				{
					kind: "any",
					conditions: [
						{ kind: "includes", field: "output", value: "TS2307" },
						{ kind: "includes", field: "output", value: "Cannot find module" },
					],
				},
				{ kind: "regex", field: "output", pattern: "\\.(?:ts|tsx|js|jsx|mjs|cjs)" },
			],
		},
		action: { type: "fix-import-path" },
		confidence: 0.95,
		evidence: 100,
		createdAt: 0,
	},
	{
		id: "builtin.error.typescript",
		kind: "error",
		when: { kind: "regex", field: "output", pattern: "error TS\\d{4}" },
		action: { type: "suggest-type-fix" },
		confidence: 0.8,
		evidence: 50,
		createdAt: 0,
	},
	{
		id: "builtin.error.tests",
		kind: "error",
		when: {
			kind: "regex",
			field: "output",
			pattern: "\\(fail\\)|FAIL\\s+|AssertionError|error: script .* exited with code",
		},
		action: { type: "report-test-failure" },
		confidence: 0.8,
		evidence: 50,
		createdAt: 0,
	},
	{
		id: "builtin.error.network",
		kind: "error",
		when: { kind: "regex", field: "output", pattern: "ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN" },
		action: { type: "report-network" },
		confidence: 0.8,
		evidence: 50,
		createdAt: 0,
	},
	{
		id: "builtin.command.typo",
		kind: "command",
		when: { kind: "truthy", field: "command" },
		action: { type: "correct-command" },
		confidence: 0.9,
		evidence: 50,
		createdAt: 0,
	},
];

export const BUILTIN_REGRESSION_CASES: readonly RegressionCase[] = [
	{
		id: "json",
		context: { output: "JSONParseError: trailing comma in package.json" },
		expectedMatch: true,
	},
	{
		id: "import",
		context: { output: "src/a.ts(1,1): error TS2307: Cannot find module './utl'" },
		expectedMatch: true,
	},
	{
		id: "clean",
		context: { output: "all checks passed" },
		expectedMatch: false,
	},
];

export function classifyBuildOutput(output: string): string {
	const matched = matchRules(
		BUILTIN_RULES.filter((rule) => rule.kind === "error"),
		{ output },
	);
	return matched?.action.type ?? "unknown";
}

export function runRegressionCases(
	rules: readonly HeuristicRule[],
	cases: readonly RegressionCase[],
): { passed: number; failed: string[] } {
	let passed = 0;
	const failed: string[] = [];
	for (const item of cases) {
		const matched = matchRules(rules, item.context) !== undefined;
		if (matched === item.expectedMatch) passed++;
		else failed.push(item.id);
	}
	for (const rule of rules) {
		for (const [index, item] of (rule.cases ?? []).entries()) {
			const matched = evaluateCondition(rule.when, item.context);
			if (matched === item.expected) passed++;
			else failed.push(`${rule.id}#${index}`);
		}
	}
	return { passed, failed };
}

function levenshtein(a: string, b: string): number {
	const left = a.toLowerCase();
	const right = b.toLowerCase();
	const rows = left.length + 1;
	const cols = right.length + 1;
	const dp: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
	const at = (i: number, j: number): number => dp[i]?.[j] ?? 0;
	const set = (i: number, j: number, value: number): void => {
		const row = dp[i];
		if (row) row[j] = value;
	};
	for (let i = 0; i < rows; i++) set(i, 0, i);
	for (let j = 0; j < cols; j++) set(0, j, j);
	for (let i = 1; i < rows; i++) {
		for (let j = 1; j < cols; j++) {
			const cost = left[i - 1] === right[j - 1] ? 0 : 1;
			let value = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
			if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
				value = Math.min(value, at(i - 2, j - 2) + 1);
			}
			set(i, j, value);
		}
	}
	return at(left.length, right.length) || Math.max(left.length, right.length);
}

function closestToken(
	input: string,
	candidates: readonly string[],
): { value: string; distance: number; confidence: number } | undefined {
	const target = input.toLowerCase();
	let best: { value: string; distance: number; confidence: number } | undefined;
	let second: number | undefined;
	for (const candidate of candidates) {
		if (candidate.toLowerCase() === target) return undefined;
		const distance = levenshtein(target, candidate);
		const limit = target.length >= 6 ? 2 : 1;
		if (distance > limit) continue;
		const confidence = 1 - distance / (Math.max(target.length, candidate.length) + 1);
		if (!best || confidence > best.confidence) {
			if (best) second = best.confidence;
			best = { value: candidate, distance, confidence };
		} else if (second === undefined || confidence > second) {
			second = confidence;
		}
	}
	if (!best || best.confidence < 0.72) return undefined;
	if (second !== undefined && second > 0.72 && best.confidence - second < 0.08) return undefined;
	return best;
}

export const KNOWN_COMMANDS = [
	"git",
	"node",
	"npm",
	"pnpm",
	"yarn",
	"bun",
	"bunx",
	"npx",
	"deno",
	"python",
	"python3",
	"pip",
	"pip3",
	"uv",
	"pytest",
	"ruff",
	"mypy",
	"cargo",
	"rustc",
	"rustup",
	"go",
	"dotnet",
	"java",
	"javac",
	"mvn",
	"gradle",
	"gradlew",
	"make",
	"cmake",
	"ninja",
	"gcc",
	"g++",
	"clang",
	"clang++",
	"tsc",
	"biome",
	"eslint",
	"prettier",
	"jest",
	"vitest",
	"playwright",
	"cypress",
	"docker",
	"docker-compose",
	"kubectl",
	"helm",
	"gh",
	"curl",
	"wget",
	"ls",
	"cd",
	"pwd",
	"cat",
	"echo",
	"rm",
	"mv",
	"cp",
	"mkdir",
	"touch",
	"chmod",
	"chown",
	"find",
	"grep",
	"rg",
	"sed",
	"awk",
	"sort",
	"uniq",
	"head",
	"tail",
	"less",
	"more",
	"tar",
	"zip",
	"unzip",
	"nano",
	"vim",
	"code",
	"ssh",
	"scp",
	"rsync",
	"ps",
	"env",
	"export",
	"source",
	"set",
	"sqlite3",
	"ffmpeg",
	"convert",
	"magick",
	"powershell",
	"pwsh",
	"cmd",
	"bash",
	"sh",
	"zsh",
	"fish",
];

export const DANGEROUS_TARGETS = new Set([
	"rm",
	"rmdir",
	"del",
	"erase",
	"format",
	"diskpart",
	"shutdown",
	"reboot",
	"kill",
	"pkill",
	"taskkill",
	"dd",
	"mkfs",
]);

const SUBCOMMANDS: Record<string, string[]> = {
	git: [
		"status",
		"add",
		"commit",
		"push",
		"pull",
		"fetch",
		"merge",
		"rebase",
		"checkout",
		"switch",
		"restore",
		"reset",
		"diff",
		"log",
		"show",
		"branch",
		"tag",
		"stash",
		"remote",
		"clone",
		"init",
		"config",
		"blame",
		"bisect",
		"grep",
		"clean",
		"reflog",
		"worktree",
		"submodule",
		"notes",
		"cherry-pick",
	],
	bun: [
		"install",
		"add",
		"remove",
		"run",
		"test",
		"build",
		"x",
		"pm",
		"init",
		"update",
		"upgrade",
		"create",
		"repl",
		"audit",
		"link",
		"unlink",
		"outdated",
	],
	npm: [
		"install",
		"add",
		"remove",
		"uninstall",
		"run",
		"test",
		"start",
		"build",
		"init",
		"update",
		"audit",
		"ci",
		"publish",
		"link",
		"outdated",
		"exec",
	],
	pnpm: ["install", "add", "remove", "run", "test", "build", "init", "update", "audit", "dlx", "exec"],
	yarn: ["install", "add", "remove", "run", "test", "build", "init", "upgrade", "dlx", "exec"],
	cargo: [
		"build",
		"test",
		"run",
		"check",
		"clippy",
		"fmt",
		"clean",
		"doc",
		"new",
		"init",
		"add",
		"remove",
		"update",
		"bench",
		"publish",
	],
};

function packageScripts(cwd: string): string[] {
	try {
		const path = join(cwd, "package.json");
		if (!existsSync(path)) return [];
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { scripts?: Record<string, unknown> };
		return Object.keys(parsed.scripts ?? {});
	} catch {
		return [];
	}
}

export interface CommandFix {
	corrected: string;
	reason: string;
	from: string;
	to: string;
}

export function correctCommand(command: string, options: { cwd?: string } = {}): CommandFix | undefined {
	let current = command;
	const reasons: string[] = [];
	let firstFrom = "";
	let firstTo = "";
	for (let round = 0; round < 2; round++) {
		const fix = correctCommandOnce(current, options);
		if (!fix) break;
		if (round === 0) {
			firstFrom = fix.from;
			firstTo = fix.to;
		}
		reasons.push(fix.reason);
		current = fix.corrected;
	}
	if (reasons.length === 0) return undefined;
	return { corrected: current, reason: reasons.join("; "), from: firstFrom, to: firstTo };
}

function correctCommandOnce(command: string, options: { cwd?: string } = {}): CommandFix | undefined {
	const match = /^(\s*)([^\s]+)([\s\S]*)$/.exec(command);
	if (!match) return undefined;
	const lead = match[1] ?? "";
	const token = match[2] ?? "";
	const rest = match[3] ?? "";
	if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(token)) return undefined;
	const replaceToken = (value: string, tail: string): string => `${lead}${value}${tail}`;
	const lower = token.toLowerCase();
	if (!KNOWN_COMMANDS.includes(lower)) {
		const candidate = closestToken(token, KNOWN_COMMANDS);
		if (!candidate || DANGEROUS_TARGETS.has(candidate.value)) return undefined;
		return {
			corrected: replaceToken(candidate.value, rest),
			reason: `command "${token}" looks like a typo for "${candidate.value}"`,
			from: token,
			to: candidate.value,
		};
	}
	const tailMatch = /^(\s+)([^\s]+)([\s\S]*)$/.exec(rest);
	if (tailMatch) {
		const [, space, sub, remaining] = tailMatch as unknown as [string, string, string, string];
		const subs = SUBCOMMANDS[lower];
		if (subs && !subs.includes(sub) && /^[A-Za-z][A-Za-z0-9_-]*$/.test(sub)) {
			const candidate = closestToken(sub, subs);
			if (candidate) {
				return {
					corrected: `${lead}${token}${space}${candidate.value}${remaining}`,
					reason: `"${token} ${sub}" looks like a typo for "${token} ${candidate.value}"`,
					from: sub,
					to: candidate.value,
				};
			}
		}
		if (lower === "run" || sub === "run") {
			const scriptMatch = /^(\s+)([^\s]+)([\s\S]*)$/.exec(remaining);
			if (scriptMatch && options.cwd) {
				const [, scriptSpace, script, scriptRest] = scriptMatch as unknown as [string, string, string, string];
				const scripts = packageScripts(options.cwd);
				if (scripts.length > 0 && !scripts.includes(script)) {
					const candidate = closestToken(script, scripts);
					if (candidate) {
						return {
							corrected: `${lead}${token}${space}${sub}${scriptSpace}${candidate.value}${scriptRest}`,
							reason: `package script "${script}" looks like a typo for "${candidate.value}"`,
							from: script,
							to: candidate.value,
						};
					}
				}
			}
		}
	}
	return undefined;
}

function withinWorkspace(cwd: string, file: string): boolean {
	const rel = relative(resolve(cwd), resolve(file));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function atomicWrite(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, path);
}

function isWritableRegularFile(cwd: string, path: string): boolean {
	if (!withinWorkspace(cwd, path)) return false;
	try {
		const stat = lstatSync(path);
		return stat.isFile() && !stat.isSymbolicLink() && stat.size <= 2 * 1024 * 1024;
	} catch {
		return false;
	}
}

export function stripJsonTrailingCommas(text: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i] ?? "";
		if (inString) {
			out += char;
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			out += char;
			continue;
		}
		if (char === ",") {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j] ?? "")) j++;
			const next = text[j];
			if (next === "}" || next === "]") continue;
		}
		out += char;
	}
	return out;
}

export interface LocalBuildFix {
	kind: "json-trailing-comma" | "import-path-typo";
	file: string;
	note: string;
}

const JSON_ERROR = /trailing comma|JSON\.parse|Unexpected token.*[}\]]|Expected.*after property value/i;
const IMPORT_ERROR = /TS2307|Cannot find module/i;

function extractFileFromOutput(output: string, cwd: string, extensions: string[]): string | undefined {
	const pattern = new RegExp(`((?:[A-Za-z]:\\\\[^\\s:'"(]+|[\\w./\\\\-]+)\\.(?:${extensions.join("|")}))`, "gi");
	for (const match of output.matchAll(pattern)) {
		const raw = match[1];
		if (!raw) continue;
		const path = resolve(cwd, raw);
		if (existsSync(path) && withinWorkspace(cwd, path)) return path;
	}
	return undefined;
}

function fixImportTypo(cwd: string, output: string): LocalBuildFix | undefined {
	const moduleMatch = /Cannot find module\s+['"]([^'"]+)['"]|TS2307[^\n]*['"]([^'"]+)['"]/.exec(output);
	const specifier = moduleMatch?.[1] ?? moduleMatch?.[2];
	if (!specifier?.startsWith(".")) return undefined;
	const files: string[] = [];
	const pattern = /((?:[A-Za-z]:\\[^\s:'"(]+|[\w./\\-]+)\.(?:ts|tsx|js|jsx|mjs|cjs|vue|svelte))(?::\d+|\(\d+,\d+\))/g;
	for (const match of output.matchAll(pattern)) {
		const raw = match[1];
		if (!raw) continue;
		const candidate = resolve(cwd, raw);
		if (isWritableRegularFile(cwd, candidate)) files.push(candidate);
	}
	for (const sourceFile of files) {
		let text: string;
		try {
			text = readFileSync(sourceFile, "utf8");
		} catch {
			continue;
		}
		if (!text.includes(specifier)) continue;
		const base = resolve(dirname(sourceFile), specifier);
		if (existsSync(base)) return undefined;
		let replacement: string | undefined;
		const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css"];
		for (const ext of exts) {
			if (existsSync(`${base}${ext}`)) {
				replacement = `${specifier}${ext}`;
				break;
			}
		}
		if (!replacement) {
			const dir = dirname(base);
			const wanted = basename(base);
			try {
				const names = readdirSync(dir).filter((name) => existsSync(join(dir, name)));
				const candidate = closestToken(
					wanted,
					names.map((name) => name.replace(/\.[^.]+$/, "")),
				);
				if (candidate) {
					const original = names.find((name) => name.replace(/\.[^.]+$/, "") === candidate.value);
					if (original) {
						const prefix = specifier.slice(0, specifier.length - wanted.length);
						replacement = `${prefix}${original.replace(/\.[^.]+$/, "")}`;
					}
				}
			} catch {
				void 0;
			}
		}
		if (!replacement || replacement === specifier) return undefined;
		const quoted = new RegExp(`(['"])${specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`, "g");
		if (!quoted.test(text)) return undefined;
		const next = text.replace(quoted, (_all, quote: string) => `${quote}${replacement}${quote}`);
		if (next === text) return undefined;
		try {
			atomicWrite(sourceFile, next);
			return {
				kind: "import-path-typo",
				file: sourceFile,
				note: `fixed import "${specifier}" → "${replacement}" in ${relative(cwd, sourceFile)}`,
			};
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function applyCommonBuildFix(input: { cwd: string; output: string }): LocalBuildFix | undefined {
	if (!input.output || input.output.length < 10) return undefined;
	if (JSON_ERROR.test(input.output)) {
		const file = extractFileFromOutput(input.output, input.cwd, ["json", "jsonc"]);
		if (file && isWritableRegularFile(input.cwd, file)) {
			try {
				const text = readFileSync(file, "utf8");
				const next = stripJsonTrailingCommas(text);
				if (next !== text) {
					JSON.parse(next);
					atomicWrite(file, next);
					return {
						kind: "json-trailing-comma",
						file,
						note: `removed trailing JSON comma(s) in ${relative(input.cwd, file)}`,
					};
				}
			} catch {
				void 0;
			}
		}
	}
	if (IMPORT_ERROR.test(input.output)) {
		const fixed = fixImportTypo(input.cwd, input.output);
		if (fixed) return fixed;
	}
	return undefined;
}

export interface ParamObservation {
	key: string;
	value: string;
	weight: number;
}

export function extractParamObservations(text: string): ParamObservation[] {
	const observations: ParamObservation[] = [];
	const add = (key: string, value: string, weight = 1) => {
		const existing = observations.find((entry) => entry.key === key && entry.value === value);
		if (existing) existing.weight += weight;
		else observations.push({ key, value, weight });
	};
	const positiveManager = /(?:用|使用|统一用|优先(?:使用|用)?|prefer|use)\s*(bun|npm|pnpm|yarn)\b/giu;
	for (const match of text.matchAll(positiveManager)) {
		if (match[1]) add("packageManager", match[1].toLowerCase(), 2);
	}
	const insteadManager = /(bun|npm|pnpm|yarn)\s*(?:而不是|而不是用|instead of|not)\s*(bun|npm|pnpm|yarn)\b/giu;
	for (const match of text.matchAll(insteadManager)) {
		if (match[1]) add("packageManager", match[1].toLowerCase(), 3);
		if (match[2]) add("avoidPackageManager", match[2].toLowerCase(), 2);
	}
	const negativeManager = /(?:不要用|别用|不要使用|avoid|don't use|do not use|never use)\s*(bun|npm|pnpm|yarn)\b/giu;
	for (const match of text.matchAll(negativeManager)) {
		if (match[1]) add("avoidPackageManager", match[1].toLowerCase(), 2);
	}
	const testRunner = /(?:用|使用|run|prefer|统一用)\s*(bun test|vitest|jest|pytest|cargo test|go test)\b/giu;
	for (const match of text.matchAll(testRunner)) {
		if (match[1]) add("testRunner", match[1].toLowerCase(), 2);
	}
	const language = /(?:用|使用|answer in|reply in|speak|说)\s*(中文|汉语|english|chinese|日本語|japanese)\b/giu;
	for (const match of text.matchAll(language)) {
		if (match[1]) add("language", match[1].toLowerCase(), 2);
	}
	if (/除非我说提交|不要提交|别提交|do not commit|don't commit|never commit|only commit when/i.test(text)) {
		add("commitPolicy", "explicit-only", 2);
	}
	if (/先跑测试|test first|tests first|run (?:the )?tests? (?:first|before)/i.test(text)) {
		add("verification", "test-first", 2);
	}
	if (/先复现|reproduce first|minimal repro/i.test(text)) {
		add("debugging", "reproduce-first", 2);
	}
	return observations;
}

export function tokenize(text: string): string[] {
	const lower = text.toLowerCase();
	const tokens: string[] = [];
	for (const word of lower.match(/[a-z0-9_]{2,}|[\u3400-\u9fff]{2,}/gu) ?? []) {
		if (/[\u3400-\u9fff]/u.test(word)) {
			for (let i = 0; i < word.length - 1; i++) tokens.push(word.slice(i, i + 2));
		} else {
			tokens.push(word);
		}
	}
	return tokens;
}

export const CLASSIFIER_CATEGORIES = ["correction", "preference", "question", "request", "other"] as const;
export type ClassifierCategory = (typeof CLASSIFIER_CATEGORIES)[number];

export interface NaiveBayesModel {
	docs: number;
	categories: Record<string, { docs: number; tokens: Record<string, number> }>;
}

export function emptyClassifier(): NaiveBayesModel {
	return { docs: 0, categories: {} };
}

export function trainClassifier(model: NaiveBayesModel, category: ClassifierCategory, text: string): void {
	const entry = model.categories[category] ?? { docs: 0, tokens: {} };
	model.categories[category] = entry;
	entry.docs += 1;
	model.docs += 1;
	for (const token of tokenize(text)) entry.tokens[token] = (entry.tokens[token] ?? 0) + 1;
}

export function classifyText(
	model: NaiveBayesModel,
	text: string,
): { category: ClassifierCategory; confidence: number; scores: Record<string, number> } {
	if (model.docs === 0) return { category: "other", confidence: 0, scores: {} };
	const tokens = tokenize(text);
	const vocabulary = new Set<string>();
	for (const entry of Object.values(model.categories)) {
		for (const token of Object.keys(entry.tokens)) {
			vocabulary.add(token);
		}
	}
	const vocabSize = Math.max(1, vocabulary.size);
	const scores: Record<string, number> = {};
	for (const category of CLASSIFIER_CATEGORIES) {
		const entry = model.categories[category];
		if (!entry) continue;
		let score = Math.log((entry.docs + 1) / (model.docs + CLASSIFIER_CATEGORIES.length));
		const denom = Object.values(entry.tokens).reduce((sum, count) => sum + count, 0) + vocabSize;
		for (const token of tokens) {
			score += Math.log(((entry.tokens[token] ?? 0) + 1) / denom);
		}
		scores[category] = score;
	}
	const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
	const top = ranked[0];
	if (!top) return { category: "other", confidence: 0, scores };
	const max = top[1];
	let sum = 0;
	for (const value of Object.values(scores)) sum += Math.exp(value - max);
	const confidence = sum > 0 ? 1 / sum : 0;
	return { category: top[0] as ClassifierCategory, confidence, scores };
}

export function labelUserSegment(text: string): ClassifierCategory {
	if (/(?:不要|别|不是|don't|do not|instead of|rather than|改成|改为|should be|not .* but)/iu.test(text)) {
		return "correction";
	}
	if (/(?:以后|记住|始终|总是|永远|always|never|prefer|remember|avoid|必须|优先)/iu.test(text)) return "preference";
	if (/[?？]|^(?:why|what|how|where|when|who|which|can you explain|为什么|怎么|如何|是否)/iu.test(text.trim())) {
		return "question";
	}
	return "request";
}

export interface HeuristicRuleStore {
	version: number;
	rules: HeuristicRule[];
	regressionCases: RegressionCase[];
}

export function emptyHeuristicStore(): HeuristicRuleStore {
	return { version: 1, rules: [], regressionCases: [] };
}

function storeFile(root: string): string {
	return join(root, "heuristics.json");
}

export function loadHeuristicStore(root: string): HeuristicRuleStore {
	if (!existsSync(storeFile(root))) return emptyHeuristicStore();
	try {
		const parsed = JSON.parse(readFileSync(storeFile(root), "utf8")) as Partial<HeuristicRuleStore>;
		if (!parsed || !Array.isArray(parsed.rules) || !Array.isArray(parsed.regressionCases)) return emptyHeuristicStore();
		return {
			version: typeof parsed.version === "number" ? parsed.version : 1,
			rules: parsed.rules.filter((rule) => rule && typeof rule.id === "string" && rule.when && rule.action),
			regressionCases: parsed.regressionCases.filter((item) => item && typeof item.id === "string"),
		};
	} catch {
		return emptyHeuristicStore();
	}
}

export function saveHeuristicStore(root: string, store: HeuristicRuleStore): void {
	mkdirSync(root, { recursive: true });
	atomicWrite(storeFile(root), JSON.stringify(store));
}

export function addLearnedRule(
	root: string,
	input: {
		id: string;
		kind: HeuristicRule["kind"];
		when: Condition;
		action: HeuristicAction;
		confidence: number;
		evidence: number;
		cases?: Array<{ context: Record<string, unknown>; expected: boolean }>;
		createdAt?: number;
	},
): { ok: boolean; reason?: string; store?: HeuristicRuleStore } {
	if (!/^[a-zA-Z0-9._-]{3,80}$/.test(input.id)) return { ok: false, reason: "invalid rule id" };
	if (!input.action || typeof input.action.type !== "string" || input.action.type.length > 80) {
		return { ok: false, reason: "invalid action" };
	}
	if (!Number.isFinite(input.confidence) || input.confidence < 0.8 || input.confidence > 1) {
		return { ok: false, reason: "confidence below promotion threshold" };
	}
	const store = loadHeuristicStore(root);
	if (store.rules.some((rule) => rule.id === input.id)) return { ok: false, reason: "rule id already exists" };
	const rule: HeuristicRule = {
		id: input.id,
		kind: input.kind,
		when: input.when,
		action: input.action,
		confidence: input.confidence,
		evidence: Math.max(0, Math.floor(input.evidence)),
		createdAt: input.createdAt ?? Date.now(),
		cases: input.cases,
	};
	for (const item of input.cases ?? []) {
		if (evaluateCondition(rule.when, item.context) !== item.expected) {
			return { ok: false, reason: "rule failed its own regression case" };
		}
	}
	const next: HeuristicRuleStore = {
		version: store.version + 1,
		rules: [...store.rules, rule],
		regressionCases: store.regressionCases,
	};
	const suite = runRegressionCases(
		[...BUILTIN_RULES, ...next.rules],
		[...BUILTIN_REGRESSION_CASES, ...next.regressionCases],
	);
	if (suite.failed.length > 0) return { ok: false, reason: `regression suite failed: ${suite.failed.join(", ")}` };
	saveHeuristicStore(root, next);
	return { ok: true, store: next };
}

function renderConditionSource(): string {
	return `function field(context, path) {
  let current = context;
  for (const part of path.split(".")) {
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}
export function evaluateCondition(condition, context) {
  if (condition.kind === "all") return condition.conditions.every((entry) => evaluateCondition(entry, context));
  if (condition.kind === "any") return condition.conditions.some((entry) => evaluateCondition(entry, context));
  if (condition.kind === "not") return !evaluateCondition(condition.condition, context);
  const value = field(context, condition.field);
  if (condition.kind === "truthy") return Boolean(value);
  if (condition.kind === "eq") return value === condition.value;
  if (condition.kind === "gte") return typeof value === "number" && value >= condition.value;
  if (condition.kind === "lte") return typeof value === "number" && value <= condition.value;
  if (typeof value !== "string") return false;
  if (condition.kind === "includes") return value.includes(condition.value);
  if (condition.kind === "prefix") return value.startsWith(condition.value);
  if (condition.kind === "suffix") return value.endsWith(condition.value);
  try {
    return new RegExp(condition.pattern, "i").test(value);
  } catch {
    return false;
  }
}
export function matchRule(context) {
  const sorted = [...RULES].sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id));
  return sorted.find((rule) => evaluateCondition(rule.when, context));
}`;
}

export function compileHeuristicModule(
	root: string,
	params: Record<string, unknown> = {},
): { sourcePath: string; testPath: string; rules: number; cases: number } {
	const store = loadHeuristicStore(root);
	const rules = [...BUILTIN_RULES, ...store.rules];
	const paramsSource = JSON.stringify(params, null, 2);
	const source = [
		`export const HEURISTIC_VERSION = ${store.version};`,
		`export const RULES = ${JSON.stringify(rules, null, 2)} as const;`,
		`export const PARAMS = ${paramsSource} as const;`,
		`export const REGRESSION_CASES = ${JSON.stringify([...BUILTIN_REGRESSION_CASES, ...store.regressionCases], null, 2)} as const;`,
		renderConditionSource(),
		"",
	].join("\n");
	const cases = [...BUILTIN_REGRESSION_CASES, ...store.regressionCases];
	const tests = [
		'import { expect, test } from "bun:test";',
		'import { REGRESSION_CASES, RULES, matchRule } from "./heuristics.generated.ts";',
		`test("heuristic regression suite has ${cases.length} cases", () => {`,
		"  for (const item of REGRESSION_CASES) {",
		"    expect(matchRule(item.context) !== undefined).toBe(item.expectedMatch);",
		"  }",
		"});",
		`test("rule table holds ${rules.length} deterministic rules", () => {`,
		'  for (const rule of RULES) expect(typeof rule.when).toBe("object");',
		"});",
		"",
	].join("\n");
	const dir = join(root, "compiled");
	mkdirSync(dir, { recursive: true });
	const sourcePath = join(dir, "heuristics.generated.ts");
	const testPath = join(dir, "heuristics.test.ts");
	atomicWrite(sourcePath, source);
	atomicWrite(testPath, tests);
	return { sourcePath, testPath, rules: rules.length, cases: cases.length };
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function promotePitfallRules(
	root: string,
	pitfalls: ReadonlyArray<{ signature: string; count: number; sample?: string }>,
): { added: string[]; skipped: number; store: HeuristicRuleStore } {
	const added: string[] = [];
	let skipped = 0;
	for (const entry of pitfalls) {
		if (entry.count < 2 || entry.signature.length < 8) {
			skipped++;
			continue;
		}
		const id = `pitfall.${createHash("sha256").update(entry.signature).digest("hex").slice(0, 10)}`;
		const result = addLearnedRule(root, {
			id,
			kind: "error",
			when: {
				kind: "all",
				conditions: [
					{ kind: "regex", field: "output", pattern: escapeRegex(entry.signature.slice(0, 160)) },
					{ kind: "truthy", field: "output" },
				],
			},
			action: { type: "check-pitfall", value: entry.signature.slice(0, 160) },
			confidence: Math.min(0.97, 0.82 + entry.count * 0.01),
			evidence: entry.count,
			cases: [
				{ context: { output: entry.sample ?? entry.signature }, expected: true },
				{ context: { output: "unrelated output without the signature" }, expected: false },
			],
		});
		if (result.ok) added.push(id);
		else skipped++;
	}
	return { added, skipped, store: loadHeuristicStore(root) };
}
