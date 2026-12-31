import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { appendRuleOutcomeToSqlite } from "./dev-store.ts";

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
	expectedRuleId?: string;
	expectedAction?: string;
}

export type HeuristicRuleStatus = "shadow" | "active" | "retired";

export interface HeuristicRuleScope {
	tools?: string[];
	agents?: string[];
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
	status?: HeuristicRuleStatus;
	scope?: HeuristicRuleScope;
	source?: string;
	updatedAt?: number;
	successes?: number;
	failures?: number;
	lastMatchedAt?: number;
}

export interface RuleMatchOptions {
	includeShadow?: boolean;
	includeRetired?: boolean;
	tool?: string;
	agent?: string;
	kind?: HeuristicRule["kind"];
}

export interface RuleTrace {
	ruleId: string;
	kind: HeuristicRule["kind"];
	status: HeuristicRuleStatus;
	inScope: boolean;
	conditionMatched: boolean;
	selected: boolean;
	confidence: number;
	action: string;
}

export interface RuleExplanation {
	matched?: HeuristicRule;
	traces: RuleTrace[];
}

const RULE_STATUSES = new Set(["shadow", "active", "retired"]);

function ruleStatus(rule: HeuristicRule): HeuristicRuleStatus {
	return rule.status && RULE_STATUSES.has(rule.status) ? rule.status : "active";
}

function validateScope(scope: unknown): string | undefined {
	if (scope === undefined) return undefined;
	if (scope === null || typeof scope !== "object" || Array.isArray(scope)) return "scope must be an object";
	const record = scope as Record<string, unknown>;
	for (const key of ["tools", "agents"]) {
		const value = record[key];
		if (value === undefined) continue;
		if (!Array.isArray(value) || value.length === 0 || value.length > 50) return `invalid scope ${key}`;
		for (const item of value) {
			if (typeof item !== "string" || item.length === 0 || item.length > 64) return `invalid scope ${key}`;
		}
	}
	return undefined;
}

function scopeAllows(
	scope: HeuristicRuleScope | undefined,
	context: Record<string, unknown>,
	options: RuleMatchOptions,
): boolean {
	if (!scope) return true;
	const tool = options.tool ?? (typeof context.tool === "string" ? context.tool : undefined);
	if (scope.tools && scope.tools.length > 0 && (!tool || !scope.tools.includes(tool))) return false;
	const agent = options.agent ?? (typeof context.agent === "string" ? context.agent : undefined);
	if (scope.agents && scope.agents.length > 0 && (!agent || !scope.agents.includes(agent))) return false;
	return true;
}

function ruleAvailable(rule: HeuristicRule, options: RuleMatchOptions): boolean {
	const status = ruleStatus(rule);
	if (status === "active") return true;
	if (status === "shadow") return options.includeShadow === true;
	return options.includeRetired === true;
}

const CONDITION_KINDS = new Set([
	"all",
	"any",
	"not",
	"eq",
	"includes",
	"regex",
	"prefix",
	"suffix",
	"truthy",
	"gte",
	"lte",
]);
const MAX_CONDITION_DEPTH = 8;
const MAX_CONDITION_NODES = 64;
const MAX_REGEX_PATTERN = 200;
const regexCache = new Map<string, RegExp | null>();

function fieldValue(context: Record<string, unknown>, field: string): unknown {
	if (!field.includes(".")) return Object.hasOwn(context, field) ? context[field] : undefined;
	let current: unknown = context;
	for (const part of field.split(".")) {
		if (current === null || current === undefined || typeof current !== "object") return undefined;
		if (!Object.hasOwn(current, part)) return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

export function validateCondition(condition: unknown, depth = 0, budget = { nodes: 0 }): string | undefined {
	if (depth > MAX_CONDITION_DEPTH) return "condition exceeds max depth";
	if (condition === null || typeof condition !== "object" || Array.isArray(condition))
		return "condition must be an object";
	budget.nodes += 1;
	if (budget.nodes > MAX_CONDITION_NODES) return "condition exceeds max nodes";
	const record = condition as Record<string, unknown>;
	const kind = record.kind;
	if (typeof kind !== "string" || !CONDITION_KINDS.has(kind)) return `unknown condition kind: ${String(kind)}`;
	if (kind === "all" || kind === "any") {
		if (!Array.isArray(record.conditions) || record.conditions.length === 0)
			return `${kind} requires a non-empty conditions array`;
		for (const child of record.conditions) {
			const error = validateCondition(child, depth + 1, budget);
			if (error) return error;
		}
		return undefined;
	}
	if (kind === "not") return validateCondition(record.condition, depth + 1, budget);
	if (typeof record.field !== "string" || record.field.length === 0 || record.field.length > 120)
		return "field is required";
	if (kind === "regex") {
		if (
			typeof record.pattern !== "string" ||
			record.pattern.length === 0 ||
			record.pattern.length > MAX_REGEX_PATTERN
		) {
			return "invalid regex pattern";
		}
		if (/\([^)]*[+*}][^)]*\)[+*{]/.test(record.pattern)) return "nested quantifier pattern rejected";
		try {
			new RegExp(record.pattern, "i");
		} catch {
			return "regex does not compile";
		}
		return undefined;
	}
	if (kind === "truthy") return undefined;
	if (kind === "includes" || kind === "prefix" || kind === "suffix") {
		return typeof record.value === "string" && record.value.length <= 200 ? undefined : "invalid string value";
	}
	if (kind === "eq") {
		return ["string", "number", "boolean"].includes(typeof record.value) ? undefined : "invalid eq value";
	}
	return typeof record.value === "number" && Number.isFinite(record.value) ? undefined : "invalid numeric value";
}

function compiledRegex(pattern: string): RegExp | null {
	if (!regexCache.has(pattern)) {
		try {
			regexCache.set(pattern, new RegExp(pattern, "i"));
		} catch {
			regexCache.set(pattern, null);
		}
	}
	return regexCache.get(pattern) ?? null;
}

const conditionValidity = new WeakMap<object, boolean>();

function conditionIsValid(condition: unknown): condition is Condition {
	if (!condition || typeof condition !== "object") return false;
	const cached = conditionValidity.get(condition);
	if (cached !== undefined) return cached;
	const valid = validateCondition(condition) === undefined;
	conditionValidity.set(condition, valid);
	return valid;
}

function evaluateValidated(condition: Condition, context: Record<string, unknown>): boolean {
	if (condition.kind === "all") {
		for (const entry of condition.conditions) {
			if (!evaluateValidated(entry, context)) return false;
		}
		return true;
	}
	if (condition.kind === "any") {
		for (const entry of condition.conditions) {
			if (evaluateValidated(entry, context)) return true;
		}
		return false;
	}
	if (condition.kind === "not") return !evaluateValidated(condition.condition, context);
	const value = fieldValue(context, condition.field);
	if (condition.kind === "truthy") return Boolean(value);
	if (condition.kind === "eq") return value === condition.value;
	if (condition.kind === "gte") return typeof value === "number" && value >= condition.value;
	if (condition.kind === "lte") return typeof value === "number" && value <= condition.value;
	if (typeof value !== "string") return false;
	if (condition.kind === "includes") return value.includes(condition.value);
	if (condition.kind === "prefix") return value.startsWith(condition.value);
	if (condition.kind === "suffix") return value.endsWith(condition.value);
	if (condition.kind === "regex") {
		const regex = compiledRegex(condition.pattern);
		return regex === null ? false : regex.test(value.slice(0, 100_000));
	}
	return false;
}

export function evaluateCondition(condition: Condition, context: Record<string, unknown>): boolean {
	if (!conditionIsValid(condition)) return false;
	return evaluateValidated(condition, context);
}

function codepointCompare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function sortedRules(rules: readonly HeuristicRule[]): HeuristicRule[] {
	return [...rules].sort((a, b) => b.confidence - a.confidence || codepointCompare(a.id, b.id));
}

export function matchRules(
	rules: readonly HeuristicRule[],
	context: Record<string, unknown>,
	options: RuleMatchOptions = {},
): HeuristicRule | undefined {
	for (const rule of sortedRules(rules)) {
		if (options.kind && rule.kind !== options.kind) continue;
		if (!ruleAvailable(rule, options)) continue;
		if (!scopeAllows(rule.scope, context, options)) continue;
		if (evaluateCondition(rule.when, context)) return rule;
	}
	return undefined;
}

export interface RuleIndex {
	sorted: readonly HeuristicRule[];
	active: readonly HeuristicRule[];
	shadow: readonly HeuristicRule[];
	retired: readonly HeuristicRule[];
}

export function buildRuleIndex(rules: readonly HeuristicRule[]): RuleIndex {
	const sorted = sortedRules(rules);
	const active: HeuristicRule[] = [];
	const shadow: HeuristicRule[] = [];
	const retired: HeuristicRule[] = [];
	for (const rule of sorted) {
		const status = ruleStatus(rule);
		if (status === "active") active.push(rule);
		else if (status === "shadow") shadow.push(rule);
		else retired.push(rule);
	}
	return { sorted, active, shadow, retired };
}

export function matchIndexedRule(
	index: RuleIndex,
	context: Record<string, unknown>,
	options: RuleMatchOptions = {},
): HeuristicRule | undefined {
	let candidates: readonly HeuristicRule[];
	if (options.includeRetired) candidates = index.sorted;
	else if (options.includeShadow) candidates = index.sorted.filter((rule) => ruleStatus(rule) !== "retired");
	else candidates = index.active;
	for (const rule of candidates) {
		if (options.kind && rule.kind !== options.kind) continue;
		if (!scopeAllows(rule.scope, context, options)) continue;
		if (evaluateCondition(rule.when, context)) return rule;
	}
	return undefined;
}

export function explainRuleMatch(
	rules: readonly HeuristicRule[],
	context: Record<string, unknown>,
	options: RuleMatchOptions = {},
): RuleExplanation {
	const traces: RuleTrace[] = [];
	let matched: HeuristicRule | undefined;
	for (const rule of sortedRules(rules)) {
		if (options.kind && rule.kind !== options.kind) continue;
		const status = ruleStatus(rule);
		const inScope = scopeAllows(rule.scope, context, options);
		const conditionMatched = evaluateCondition(rule.when, context);
		const selected = !matched && ruleAvailable(rule, options) && inScope && conditionMatched;
		if (selected) matched = rule;
		traces.push({
			ruleId: rule.id,
			kind: rule.kind,
			status,
			inScope,
			conditionMatched,
			selected,
			confidence: rule.confidence,
			action: rule.action.type,
		});
	}
	return { matched, traces };
}

function formatConditionValue(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	return String(value);
}

export function formatCondition(condition: Condition, maxLength = 180): string {
	if (!condition || typeof condition !== "object" || validateCondition(condition) !== undefined)
		return "<invalid condition>";
	const render = (current: Condition, depth: number): string => {
		if (depth > 6) return "…";
		if (current.kind === "all") {
			const parts = current.conditions.map((entry) => render(entry, depth + 1));
			const joined = parts.join(" AND ");
			return depth > 0 && parts.length > 1 ? `(${joined})` : joined;
		}
		if (current.kind === "any") return `(${current.conditions.map((entry) => render(entry, depth + 1)).join(" OR ")})`;
		if (current.kind === "not") return `NOT (${render(current.condition, depth + 1)})`;
		if (current.kind === "truthy") return current.field;
		if (current.kind === "eq") return `${current.field} == ${formatConditionValue(current.value)}`;
		if (current.kind === "includes") return `${current.field} includes ${formatConditionValue(current.value)}`;
		if (current.kind === "prefix") return `${current.field} starts with ${formatConditionValue(current.value)}`;
		if (current.kind === "suffix") return `${current.field} ends with ${formatConditionValue(current.value)}`;
		if (current.kind === "regex") return `${current.field} ~ /${current.pattern}/i`;
		if (current.kind === "gte") return `${current.field} >= ${current.value}`;
		return `${current.field} <= ${current.value}`;
	};
	const rendered = render(condition, 0);
	return rendered.length > maxLength ? `${rendered.slice(0, Math.max(1, maxLength - 1))}…` : rendered;
}

export function formatRuleDetail(rule: HeuristicRule): string {
	const status = ruleStatus(rule);
	const scopeParts = [
		rule.scope?.tools?.length ? `tools=${rule.scope.tools.join(",")}` : "",
		rule.scope?.agents?.length ? `agents=${rule.scope.agents.join(",")}` : "",
	].filter(Boolean);
	const actionParts = [rule.action.type];
	if (rule.action.value !== undefined) actionParts.push(String(rule.action.value));
	if (rule.action.target !== undefined) actionParts.push(`target=${String(rule.action.target)}`);
	const lines = [
		`${rule.id} [${rule.kind}/${status}] confidence=${rule.confidence.toFixed(2)} evidence=${rule.evidence}`,
		`  when   : ${formatCondition(rule.when, 300)}`,
		`  action : ${actionParts.join(" ")}`,
		`  scope  : ${scopeParts.length > 0 ? scopeParts.join(" ") : "any"}`,
		`  outcome: ok=${rule.successes ?? 0} fail=${rule.failures ?? 0}${
			rule.lastMatchedAt ? ` · last match ${new Date(rule.lastMatchedAt).toISOString()}` : ""
		}`,
		`  cases  : ${rule.cases?.length ?? 0}${rule.source ? ` · source=${rule.source}` : ""}`,
	];
	for (const [index, item] of (rule.cases ?? []).entries()) {
		lines.push(`    ${item.expected ? "+" : "-"} case ${index + 1}: ${JSON.stringify(item.context).slice(0, 140)}`);
	}
	return lines.join("\n");
}

export function formatRuleExplanation(explanation: RuleExplanation, limit = 12): string {
	const matched = explanation.matched;
	const matchLine = matched
		? `${matched.id} -> ${matched.action.type} · when ${formatCondition(matched.when, 140)}`
		: "none";
	const lines = [`matched: ${matchLine}`];
	const interesting = explanation.traces.filter((trace) => trace.conditionMatched || trace.selected);
	const source = interesting.length > 0 ? interesting : explanation.traces.slice(0, limit);
	for (const trace of source.slice(0, limit)) {
		let verdict: string;
		if (trace.selected) verdict = "selected";
		else if (!trace.conditionMatched) verdict = "no-match";
		else if (trace.status === "shadow") verdict = "blocked: shadow (activate to use)";
		else if (trace.status === "retired") verdict = "blocked: retired";
		else if (!trace.inScope) verdict = "blocked: out-of-scope";
		else verdict = "blocked: lower priority";
		const marks = [
			verdict,
			trace.status,
			trace.inScope ? "in-scope" : "out-of-scope",
			`c=${trace.confidence.toFixed(2)}`,
			trace.action,
		];
		lines.push(`  ${trace.ruleId}: ${marks.join(" ")}`);
	}
	if (explanation.traces.length > source.length) lines.push(`  ... ${explanation.traces.length - source.length} more`);
	return lines.join("\n");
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
		expectedRuleId: "builtin.error.json",
		expectedAction: "fix-json-trailing-comma",
	},
	{
		id: "import",
		context: { output: "src/a.ts(1,1): error TS2307: Cannot find module './utl'" },
		expectedMatch: true,
		expectedRuleId: "builtin.error.import",
		expectedAction: "fix-import-path",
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
		const rule = matchRules(rules, item.context);
		const actionType = rule?.action.type;
		const matched = rule !== undefined;
		const expectedRule = item.expectedRuleId === undefined || rule?.id === item.expectedRuleId;
		const expectedAction = item.expectedAction === undefined || actionType === item.expectedAction;
		if (matched === item.expectedMatch && expectedRule && expectedAction) passed++;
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

export function damerauLevenshtein(a: string, b: string): number {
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
	return at(left.length, right.length);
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
		const distance = damerauLevenshtein(target, candidate);
		const maxShape = Math.max(target.length, candidate.length);
		if (maxShape <= 3 && target.length !== candidate.length) continue;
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

export const DANGEROUS_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
	git: new Set(["clean", "reset", "push", "restore", "rebase", "checkout", "cherry-pick"]),
	npm: new Set(["publish", "remove", "uninstall", "update", "upgrade", "unlink"]),
	bun: new Set(["publish", "remove", "uninstall", "update", "upgrade", "unlink"]),
	pnpm: new Set(["publish", "remove", "uninstall", "update", "upgrade", "unlink"]),
	yarn: new Set(["publish", "remove", "uninstall", "update", "upgrade", "unlink"]),
	cargo: new Set(["publish", "remove", "update", "clean", "install"]),
};

const PACKAGE_MANAGERS = new Set(["bun", "npm", "pnpm", "yarn"]);

function isDangerousCommandLine(command: string): boolean {
	const tokens = command.trim().split(/\s+/);
	const head = (tokens[0] ?? "").toLowerCase();
	if (DANGEROUS_TARGETS.has(head)) return true;
	const sub = (tokens[1] ?? "").toLowerCase();
	const dangerous = DANGEROUS_SUBCOMMANDS[head];
	return dangerous?.has(sub) ?? false;
}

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
		return Object.keys(parsed.scripts ?? {}).filter((name) => /^[A-Za-z0-9:_-]+$/.test(name));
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
		if (isDangerousCommandLine(fix.corrected)) return undefined;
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
		if (PACKAGE_MANAGERS.has(lower) && sub === "run") {
			const scriptMatch = /^(\s+)([^\s]+)([\s\S]*)$/.exec(remaining);
			if (scriptMatch && options.cwd) {
				const [, scriptSpace, script, scriptRest] = scriptMatch as unknown as [string, string, string, string];
				const scripts = packageScripts(options.cwd);
				if (scripts.length > 0 && /^[A-Za-z0-9:_-]+$/.test(script) && !scripts.includes(script)) {
					const candidate = closestToken(script, scripts);
					if (candidate && /^[A-Za-z0-9:_-]+$/.test(candidate.value)) {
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

function entryExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function canonicalWorkspacePath(path: string): string | undefined {
	const absolute = resolve(path);
	const tail: string[] = [];
	let probe = absolute;
	for (let depth = 0; depth < 64; depth++) {
		if (entryExists(probe)) break;
		const parent = dirname(probe);
		if (parent === probe) return undefined;
		tail.unshift(basename(probe));
		probe = parent;
	}
	try {
		const real = realpathSync(probe);
		return tail.length > 0 ? join(real, ...tail) : real;
	} catch {
		return undefined;
	}
}

export function withinWorkspace(cwd: string, file: string): boolean {
	try {
		const root = realpathSync(resolve(cwd));
		const target = canonicalWorkspacePath(file);
		if (!target) return false;
		const rel = relative(root, target);
		if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
		return true;
	} catch {
		return false;
	}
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
		return stat.isFile() && !stat.isSymbolicLink() && stat.nlink <= 1 && stat.size <= 2 * 1024 * 1024;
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

function replaceImportSpecifier(text: string, specifier: string, replacement: string): string | undefined {
	const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(`((?:from|import|require)\\s*\\(?\\s*)(['"])${escaped}\\2`);
	let changed = false;
	const next = text
		.split(/(\r?\n)/)
		.map((line) => {
			if (!/(?:^\s*(?:import|export)\b|\b(?:import|require)\s*\()/.test(line)) return line;
			if (!pattern.test(line)) return line;
			changed = true;
			return line.replace(pattern, (_all, prefix: string, quote: string) => `${prefix}${quote}${replacement}${quote}`);
		})
		.join("");
	return changed ? next : undefined;
}

function fixImportTypo(cwd: string, output: string, allowWrite?: (path: string) => boolean): LocalBuildFix | undefined {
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
		if (!withinWorkspace(cwd, base) || existsSync(base)) return undefined;
		let replacement: string | undefined;
		const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css"];
		for (const ext of exts) {
			const candidatePath = `${base}${ext}`;
			if (withinWorkspace(cwd, candidatePath) && existsSync(candidatePath)) {
				replacement = `${specifier}${ext}`;
				break;
			}
		}
		if (!replacement) {
			const dir = dirname(base);
			const wanted = basename(base);
			try {
				const names = readdirSync(dir).filter((name) => {
					const candidatePath = join(dir, name);
					return withinWorkspace(cwd, candidatePath) && existsSync(candidatePath);
				});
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
		const next = replaceImportSpecifier(text, specifier, replacement);
		if (next === undefined) return undefined;
		if (allowWrite && !allowWrite(sourceFile)) return undefined;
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

export function applyCommonBuildFix(input: {
	cwd: string;
	output: string;
	allowWrite?: (path: string) => boolean;
}): LocalBuildFix | undefined {
	const output = input.output.slice(0, 200_000);
	if (!output || output.length < 10) return undefined;
	if (JSON_ERROR.test(output)) {
		const file = extractFileFromOutput(output, input.cwd, ["json", "jsonc"]);
		if (file && isWritableRegularFile(input.cwd, file) && (!input.allowWrite || input.allowWrite(file))) {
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
	if (IMPORT_ERROR.test(output)) {
		const fixed = fixImportTypo(input.cwd, output, input.allowWrite);
		if (fixed) return fixed;
	}
	return undefined;
}

export interface ParamObservation {
	key: string;
	value: string;
	weight: number;
}

const QUESTION_CLAUSE =
	/^\s*(?:how|what|why|which|where|when|who|can you explain|do you know|为什么|怎么|如何|是否|能不能|可否|请问)|[?？]\s*$/iu;
const NEGATION_SUFFIX =
	/(?:不要|别|不用|不要用|避免(?:使用)?|禁止(?:使用)?|停用|don'?t|do not|never|avoid(?: using)?|stop using|no)\s*(?:用|使用|using|use)?\s*$/iu;
const PREFERENCE_SUFFIX = /(?:用|使用|统一用|优先(?:使用|用)?|prefer|use|switch to|改用|换成|改为|改成)\s*$/iu;

function clausesOf(text: string): string[] {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.split(/[。！？；;，,\n!?]+|\.\s+/u)
		.map((part) => part.replace(/[。！？；;.!?]+$/u, "").trim())
		.filter(Boolean);
}

const LANGUAGE_ALIASES: Record<string, string> = {
	中文: "chinese",
	汉语: "chinese",
	普通话: "chinese",
	chinese: "chinese",
	english: "english",
	英文: "english",
	日本語: "japanese",
	japanese: "japanese",
};

export function extractParamObservations(text: string): ParamObservation[] {
	const observations: ParamObservation[] = [];
	const add = (key: string, value: string, weight = 1) => {
		if (!value) return;
		const existing = observations.find((entry) => entry.key === key && entry.value === value);
		if (existing) existing.weight += weight;
		else observations.push({ key, value, weight });
	};
	for (const clause of clausesOf(text)) {
		if (!clause || QUESTION_CLAUSE.test(clause)) continue;
		const pairSpans: Array<[number, number]> = [];
		const insteadManager =
			/(?<![A-Za-z])(bun|npm|pnpm|yarn)\s*(?:而不是(?:用)?|instead of|rather than|over)\s*(bun|npm|pnpm|yarn)(?![A-Za-z])/giu;
		for (const match of clause.matchAll(insteadManager)) {
			if (match[1]) add("packageManager", match[1].toLowerCase(), 3);
			if (match[2]) add("avoidPackageManager", match[2].toLowerCase(), 2);
			const index = match.index ?? 0;
			pairSpans.push([index, index + match[0].length]);
		}
		const manager = /(?<![A-Za-z])(bun|npm|pnpm|yarn)(?![A-Za-z])/giu;
		for (const match of clause.matchAll(manager)) {
			const index = match.index ?? 0;
			if (pairSpans.some(([start, end]) => index >= start && index < end)) continue;
			const value = match[1]?.toLowerCase();
			if (!value) continue;
			const before = clause.slice(Math.max(0, index - 32), index);
			if (NEGATION_SUFFIX.test(before)) add("avoidPackageManager", value, 2);
			else if (PREFERENCE_SUFFIX.test(before)) add("packageManager", value, 2);
		}
		const testPattern =
			/(?:请用|请使用|请统一用|please use|用|使用|统一用|优先(?:使用|用)?|prefer|use|run|改用|换成|改成)\s*(bun test|vitest|jest|pytest|cargo test|go test)(?![A-Za-z])/giu;
		for (const match of clause.matchAll(testPattern)) {
			if (!match[1]) continue;
			const index = match.index ?? 0;
			const before = clause.slice(Math.max(0, index - 32), index);
			if (NEGATION_SUFFIX.test(before)) add("avoidTestRunner", match[1].toLowerCase(), 2);
			else add("testRunner", match[1].toLowerCase(), 2);
		}
		const languagePattern =
			/(?:请用|请使用|please use|please answer in|please reply in|用|使用|回答用|answer in|reply in|speak|use|说|write in)\s*(中文|汉语|普通话|english|chinese|日本語|japanese)/giu;
		for (const match of clause.matchAll(languagePattern)) {
			const value = match[1] ? LANGUAGE_ALIASES[match[1].toLowerCase()] : undefined;
			if (!value) continue;
			const index = match.index ?? 0;
			const before = clause.slice(Math.max(0, index - 32), index);
			if (NEGATION_SUFFIX.test(before)) add("avoidLanguage", value, 2);
			else add("language", value, 2);
		}
		if (
			/除非我说提交|unless i (?:ask|say)|only commit when i ask|(?:do not|don'?t|never) commit[^.\n]{0,40}unless|(?:以后|永远|始终|记住)[^.\n]{0,16}(?:不要提交|别提交)/iu.test(
				clause,
			)
		) {
			add("commitPolicy", "explicit-only", 2);
		}
		if (/先跑测试|test first|tests first|run (?:the )?tests? (?:first|before)/iu.test(clause)) {
			add("verification", "test-first", 2);
		}
		if (/先复现|reproduce first|minimal repro/iu.test(clause)) {
			add("debugging", "reproduce-first", 2);
		}
	}
	const avoided = new Set(
		observations.filter((entry) => entry.key === "avoidPackageManager").map((entry) => entry.value),
	);
	const filtered = observations.filter((entry) => !(entry.key === "packageManager" && avoided.has(entry.value)));
	return filtered;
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

function boundedTokens(text: string): string[] {
	return tokenize(text.slice(0, 4000))
		.filter((token) => token.length <= 64)
		.slice(0, 256);
}

export function trainClassifier(model: NaiveBayesModel, category: ClassifierCategory, text: string): void {
	const existing = model.categories[category];
	const entry =
		existing && typeof existing.tokens === "object" && existing.tokens !== null ? existing : { docs: 0, tokens: {} };
	model.categories[category] = entry;
	entry.docs = Number.isFinite(entry.docs) ? entry.docs + 1 : 1;
	model.docs = Number.isFinite(model.docs) ? model.docs + 1 : 1;
	for (const token of boundedTokens(text)) entry.tokens[token] = (entry.tokens[token] ?? 0) + 1;
}

export function classifyText(
	model: NaiveBayesModel,
	text: string,
): { category: ClassifierCategory; confidence: number; scores: Record<string, number> } {
	const empty = { category: "other" as const, confidence: 0, scores: {} };
	if (!model || !Number.isFinite(model.docs) || model.docs <= 0 || !model.categories) return empty;
	const tokens = boundedTokens(text);
	if (tokens.length === 0) return empty;
	const categories = Object.entries(model.categories).filter(
		(entry): entry is [string, { docs: number; tokens: Record<string, number> }] =>
			entry[1] !== null &&
			typeof entry[1] === "object" &&
			Number.isFinite(entry[1].docs) &&
			entry[1].tokens !== null &&
			typeof entry[1].tokens === "object",
	);
	if (categories.length === 0) return empty;
	const vocabulary = new Set<string>();
	for (const [, entry] of categories) for (const token of Object.keys(entry.tokens)) vocabulary.add(token);
	const known = tokens.filter((token) => vocabulary.has(token));
	if (known.length === 0) return empty;
	const vocabSize = Math.max(1, vocabulary.size);
	const scores: Record<string, number> = {};
	for (const [category, entry] of categories) {
		let score = Math.log((entry.docs + 1) / (model.docs + CLASSIFIER_CATEGORIES.length));
		const total = Object.values(entry.tokens).reduce((sum, count) => sum + (Number.isFinite(count) ? count : 0), 0);
		const denom = total + vocabSize;
		for (const token of known) score += Math.log(((entry.tokens[token] ?? 0) + 1) / denom);
		scores[category] = score;
	}
	const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
	const top = ranked[0];
	if (!top) return empty;
	const max = top[1];
	let sum = 0;
	for (const value of Object.values(scores)) sum += Math.exp(value - max);
	let confidence = sum > 0 ? 1 / sum : 0;
	if (ranked.length === 1) confidence = Math.min(0.75, known.length / tokens.length);
	const coverage = known.length / tokens.length;
	confidence *= Math.max(0.2, coverage);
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
		const rules = parsed.rules.filter((rule): rule is HeuristicRule => {
			if (!rule || typeof rule !== "object") return false;
			const candidate = rule as Partial<HeuristicRule>;
			if (typeof candidate.id !== "string" || typeof candidate.kind !== "string") return false;
			if (!candidate.action || typeof candidate.action !== "object" || typeof candidate.action.type !== "string") {
				return false;
			}
			if (validateCondition(candidate.when) !== undefined) return false;
			if (typeof candidate.confidence !== "number" || !Number.isFinite(candidate.confidence)) return false;
			if (typeof candidate.evidence !== "number" || !Number.isFinite(candidate.evidence)) return false;
			if (typeof candidate.createdAt !== "number" || !Number.isFinite(candidate.createdAt)) return false;
			if (candidate.cases !== undefined) {
				if (!Array.isArray(candidate.cases)) return false;
				for (const item of candidate.cases) {
					if (
						!item ||
						typeof item.context !== "object" ||
						item.context === null ||
						typeof item.expected !== "boolean"
					) {
						return false;
					}
				}
			}
			if (candidate.status !== undefined && !RULE_STATUSES.has(candidate.status)) return false;
			if (validateScope(candidate.scope) !== undefined) return false;
			for (const field of ["updatedAt", "successes", "failures", "lastMatchedAt"] as const) {
				const value = candidate[field];
				if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) return false;
			}
			if (candidate.source !== undefined && (typeof candidate.source !== "string" || candidate.source.length > 80)) {
				return false;
			}
			return true;
		});
		const regressionCases = parsed.regressionCases.filter((item): item is RegressionCase => {
			if (!item || typeof item !== "object" || typeof item.id !== "string") return false;
			if (!item.context || typeof item.context !== "object" || Array.isArray(item.context)) return false;
			if (typeof item.expectedMatch !== "boolean") return false;
			if (item.expectedRuleId !== undefined && typeof item.expectedRuleId !== "string") return false;
			if (item.expectedAction !== undefined && typeof item.expectedAction !== "string") return false;
			return true;
		});
		return {
			version: typeof parsed.version === "number" && Number.isFinite(parsed.version) ? parsed.version : 1,
			rules,
			regressionCases,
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
		status?: HeuristicRuleStatus;
		scope?: HeuristicRuleScope;
		source?: string;
	},
): { ok: boolean; reason?: string; store?: HeuristicRuleStore; updated?: boolean } {
	if (!/^[a-zA-Z0-9._-]{3,80}$/.test(input.id)) return { ok: false, reason: "invalid rule id" };
	if (!input.action || typeof input.action.type !== "string" || input.action.type.length > 80) {
		return { ok: false, reason: "invalid action" };
	}
	if (!Number.isFinite(input.confidence) || input.confidence < 0.8 || input.confidence > 1) {
		return { ok: false, reason: "confidence below promotion threshold" };
	}
	const conditionError = validateCondition(input.when);
	if (conditionError) return { ok: false, reason: `invalid condition: ${conditionError}` };
	const scopeError = validateScope(input.scope);
	if (scopeError) return { ok: false, reason: scopeError };
	if (input.status !== undefined && !RULE_STATUSES.has(input.status))
		return { ok: false, reason: "invalid rule status" };
	if (!Number.isFinite(input.evidence) || input.evidence < 0) return { ok: false, reason: "invalid evidence" };
	const cases = input.cases ?? [];
	if (cases.length === 0) return { ok: false, reason: "rule requires positive and negative regression cases" };
	let positives = 0;
	let negatives = 0;
	for (const item of cases) {
		if (!item || typeof item.context !== "object" || item.context === null || typeof item.expected !== "boolean") {
			return { ok: false, reason: "invalid regression case" };
		}
		if (item.expected) positives++;
		else negatives++;
	}
	if (positives < 1 || negatives < 1)
		return { ok: false, reason: "rule requires positive and negative regression cases" };
	const store = loadHeuristicStore(root);
	const existing = store.rules.find((rule) => rule.id === input.id);
	if (existing) {
		const sameAction = JSON.stringify(existing.action) === JSON.stringify(input.action);
		if (existing.kind !== input.kind || !sameAction) return { ok: false, reason: "rule id already exists" };
		existing.evidence = Math.max(existing.evidence, Math.floor(input.evidence));
		existing.confidence = Math.max(existing.confidence, input.confidence);
		saveHeuristicStore(root, store);
		return { ok: true, store, updated: true };
	}
	const rule: HeuristicRule = {
		id: input.id,
		kind: input.kind,
		when: input.when,
		action: input.action,
		confidence: input.confidence,
		evidence: Math.max(0, Math.floor(input.evidence)),
		createdAt: input.createdAt ?? Date.now(),
		cases,
		status: input.status ?? "active",
		scope: input.scope,
		source: input.source,
		successes: 0,
		failures: 0,
	};
	for (const item of cases) {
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
function ruleStatus(rule) {
  return rule.status === "shadow" || rule.status === "retired" ? rule.status : "active";
}
function ruleAvailable(rule, options) {
  const status = ruleStatus(rule);
  if (status === "active") return true;
  if (status === "shadow") return options.includeShadow === true;
  return options.includeRetired === true;
}
function scopeAllows(rule, context, options) {
  const scope = rule.scope;
  if (!scope) return true;
  const tool = options.tool ?? (typeof context.tool === "string" ? context.tool : undefined);
  if (scope.tools && scope.tools.length > 0 && (!tool || !scope.tools.includes(tool))) return false;
  const agent = options.agent ?? (typeof context.agent === "string" ? context.agent : undefined);
  if (scope.agents && scope.agents.length > 0 && (!agent || !scope.agents.includes(agent))) return false;
  return true;
}
export function matchRule(context, options = {}) {
  const sorted = [...RULES].sort((a, b) => b.confidence - a.confidence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sorted.find((rule) => (!options.kind || rule.kind === options.kind) && ruleAvailable(rule, options) && scopeAllows(rule, context, options) && evaluateCondition(rule.when, context));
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
		'import { evaluateCondition, REGRESSION_CASES, RULES, matchRule } from "./heuristics.generated.ts";',
		`test("heuristic regression suite has ${cases.length} cases", () => {`,
		"  for (const item of REGRESSION_CASES) {",
		"    const matched = matchRule(item.context);",
		"    expect(matched !== undefined).toBe(item.expectedMatch);",
		"    if (item.expectedRuleId !== undefined) expect(matched?.id).toBe(item.expectedRuleId);",
		"    if (item.expectedAction !== undefined) expect(matched?.action.type).toBe(item.expectedAction);",
		"  }",
		"});",
		`test("rule table holds ${rules.length} deterministic rules", () => {`,
		"  for (const rule of RULES) {",
		'    expect(typeof rule.when).toBe("object");',
		"    for (const item of rule.cases ?? []) {",
		"      expect(evaluateCondition(rule.when, item.context)).toBe(item.expected);",
		"    }",
		"  }",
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

function pitfallPattern(signature: string): string | undefined {
	const tokens = signature.slice(0, 160).split(/(<path>|<n>|<hex>)/i);
	let pattern = "";
	for (const token of tokens) {
		const lower = token.toLowerCase();
		if (lower === "<path>") pattern += "(?:[A-Za-z]:\\\\[^\\r\\n]+|/[^\\s:]+)";
		else if (lower === "<n>") pattern += "\\d+(?:\\.\\d+)?";
		else if (lower === "<hex>") pattern += "[0-9a-f]+";
		else pattern += escapeRegex(token);
	}
	if (pattern.length === 0 || pattern.length > 200) return undefined;
	return pattern;
}

function pitfallSample(signature: string): string {
	return signature
		.replace(/<path>/gi, "src/file.ts")
		.replace(/<n>/gi, "42")
		.replace(/<hex>/gi, "abc1234");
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
		const pattern = pitfallPattern(entry.signature);
		if (!pattern) {
			skipped++;
			continue;
		}
		const probe = new RegExp(pattern, "i");
		const positive = entry.sample && probe.test(entry.sample) ? entry.sample : pitfallSample(entry.signature);
		const negative = "zz-unrelated diagnostic output without the repeated signature";
		if (probe.test(negative)) {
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
					{ kind: "truthy", field: "output" },
					{ kind: "regex", field: "output", pattern },
				],
			},
			action: { type: "check-pitfall", value: entry.signature.slice(0, 160) },
			confidence: Math.min(0.97, 0.82 + entry.count * 0.01),
			evidence: entry.count,
			cases: [
				{ context: { output: positive }, expected: true },
				{ context: { output: negative }, expected: false },
			],
		});
		if (result.ok && !result.updated) added.push(id);
		else if (!result.ok) skipped++;
	}
	return { added, skipped, store: loadHeuristicStore(root) };
}

const PROMOTION_MIN_EVIDENCE = 3;
const PROMOTION_MIN_CONFIDENCE = 0.85;
const DRIFT_MIN_FAILURES = 3;
const AUTO_PROMOTE_SUCCESSES = 5;

function ownCasesSatisfied(rule: HeuristicRule): boolean {
	const cases = rule.cases ?? [];
	if (cases.length === 0) return false;
	let positives = 0;
	let negatives = 0;
	for (const item of cases) {
		if (!item || typeof item.context !== "object" || item.context === null || typeof item.expected !== "boolean") {
			return false;
		}
		if (item.expected) positives++;
		else negatives++;
		if (evaluateCondition(rule.when, item.context) !== item.expected) return false;
	}
	return positives >= 1 && negatives >= 1;
}

function activationGate(rule: HeuristicRule): string | undefined {
	if (validateCondition(rule.when) !== undefined) return "invalid condition";
	if (!Number.isFinite(rule.confidence) || rule.confidence < PROMOTION_MIN_CONFIDENCE) {
		return `confidence below activation threshold (${PROMOTION_MIN_CONFIDENCE})`;
	}
	if (!Number.isFinite(rule.evidence) || rule.evidence < PROMOTION_MIN_EVIDENCE) {
		return `evidence below activation threshold (${PROMOTION_MIN_EVIDENCE})`;
	}
	if (!ownCasesSatisfied(rule)) return "positive and negative regression cases must pass";
	return undefined;
}

export function setRuleStatus(
	root: string,
	id: string,
	status: HeuristicRuleStatus,
	options: { now?: number } = {},
): { ok: boolean; reason?: string; rule?: HeuristicRule; store?: HeuristicRuleStore } {
	if (!RULE_STATUSES.has(status)) return { ok: false, reason: "invalid rule status" };
	const store = loadHeuristicStore(root);
	const rule = store.rules.find((entry) => entry.id === id);
	if (!rule) return { ok: false, reason: "unknown rule" };
	const current = ruleStatus(rule);
	if (current === status) return { ok: true, rule, store };
	if (status === "active") {
		const gate = activationGate(rule);
		if (gate) return { ok: false, reason: gate };
	}
	rule.status = status;
	rule.updatedAt = options.now ?? Date.now();
	const next: HeuristicRuleStore = { ...store, version: store.version + 1, rules: store.rules };
	if (status === "active") {
		const suite = runRegressionCases(
			[...BUILTIN_RULES, ...next.rules],
			[...BUILTIN_REGRESSION_CASES, ...next.regressionCases],
		);
		if (suite.failed.length > 0) {
			rule.status = current;
			return { ok: false, reason: `regression suite failed: ${suite.failed.join(", ")}` };
		}
	}
	saveHeuristicStore(root, next);
	return { ok: true, rule, store: next };
}

export function recordRuleOutcome(
	root: string,
	id: string,
	outcome: "success" | "failure",
	now = Date.now(),
): {
	ok: boolean;
	reason?: string;
	rule?: HeuristicRule;
	store?: HeuristicRuleStore;
	demoted?: boolean;
	promoted?: boolean;
} {
	if (outcome !== "success" && outcome !== "failure") return { ok: false, reason: "invalid outcome" };
	const store = loadHeuristicStore(root);
	const rule = store.rules.find((entry) => entry.id === id);
	if (!rule) return { ok: false, reason: "unknown rule" };
	if (outcome === "success") {
		rule.successes = (rule.successes ?? 0) + 1;
		rule.evidence = Math.min(1000, (rule.evidence ?? 0) + 1);
		rule.confidence = Math.min(0.99, rule.confidence + 0.01);
	} else {
		rule.failures = (rule.failures ?? 0) + 1;
		rule.confidence = Math.max(0.5, rule.confidence - 0.02);
	}
	rule.lastMatchedAt = now;
	rule.updatedAt = now;
	let status = ruleStatus(rule);
	let demoted = false;
	let promoted = false;
	const successes = rule.successes ?? 0;
	const failures = rule.failures ?? 0;
	if (status === "active" && failures >= DRIFT_MIN_FAILURES && failures > successes * 2) {
		status = "shadow";
		demoted = true;
	}
	if (
		status === "shadow" &&
		successes >= AUTO_PROMOTE_SUCCESSES &&
		failures <= 1 &&
		activationGate(rule) === undefined
	) {
		status = "active";
		promoted = true;
	}
	rule.status = status;
	const next: HeuristicRuleStore = { ...store, version: store.version + 1, rules: store.rules };
	if (promoted) {
		const suite = runRegressionCases(
			[...BUILTIN_RULES, ...next.rules],
			[...BUILTIN_REGRESSION_CASES, ...next.regressionCases],
		);
		if (suite.failed.length > 0) {
			rule.status = "shadow";
			promoted = false;
		}
	}
	saveHeuristicStore(root, next);
	try {
		appendRuleOutcomeToSqlite(root, { ruleId: id, outcome, at: now });
	} catch {
		void 0;
	}
	return { ok: true, rule, store: next, demoted, promoted };
}

export interface RuleReplayMetrics {
	total: number;
	passed: number;
	failed: string[];
	accuracy: number;
}

export interface RuleAblationEntry {
	ruleId: string;
	hits: number;
	uniqueHits: number;
	brokenCases: string[];
	devBroken: string[];
	sealedBroken: string[];
}

export interface RuleReplayReport {
	baseline: RuleReplayMetrics;
	dev: RuleReplayMetrics;
	sealed: RuleReplayMetrics;
	ablations: RuleAblationEntry[];
}

function casePass(index: RuleIndex, item: RegressionCase): { pass: boolean; ruleId?: string } {
	const rule = matchIndexedRule(index, item.context);
	const matched = rule !== undefined;
	const expectedRule = item.expectedRuleId === undefined || rule?.id === item.expectedRuleId;
	const expectedAction = item.expectedAction === undefined || rule?.action.type === item.expectedAction;
	return { pass: matched === item.expectedMatch && expectedRule && expectedAction, ruleId: rule?.id };
}

function isSealedCase(id: string, seed: string, sealedShare: number): boolean {
	const digest = createHash("sha256").update(`${seed}:${id}`).digest();
	const value = digest.readUInt32BE(0) / 0xffffffff;
	return value < sealedShare;
}

function metricsFor(
	index: RuleIndex,
	cases: readonly RegressionCase[],
	filter: (item: RegressionCase) => boolean,
): { metrics: RuleReplayMetrics; passedIds: Set<string>; matched: Map<string, string | undefined> } {
	const failed: string[] = [];
	const passedIds = new Set<string>();
	const matched = new Map<string, string | undefined>();
	let total = 0;
	for (const item of cases) {
		if (!filter(item)) continue;
		total++;
		const result = casePass(index, item);
		matched.set(item.id, result.ruleId);
		if (result.pass) passedIds.add(item.id);
		else failed.push(item.id);
	}
	return {
		metrics: { total, passed: passedIds.size, failed, accuracy: total === 0 ? 1 : passedIds.size / total },
		passedIds,
		matched,
	};
}

export function replayRuleSuite(
	rules: readonly HeuristicRule[],
	cases: readonly RegressionCase[],
	options: { seed?: string; sealedShare?: number } = {},
): RuleReplayReport {
	const seed = options.seed ?? "heuristic-replay-v1";
	const sealedShare = Math.max(0, Math.min(1, options.sealedShare ?? 0.3));
	const fullIndex = buildRuleIndex(rules);
	const all = metricsFor(fullIndex, cases, () => true);
	const dev = metricsFor(fullIndex, cases, (item) => !isSealedCase(item.id, seed, sealedShare));
	const sealed = metricsFor(fullIndex, cases, (item) => isSealedCase(item.id, seed, sealedShare));
	const ablations: RuleAblationEntry[] = [];
	for (const rule of rules) {
		const reduced = buildRuleIndex(rules.filter((entry) => entry !== rule));
		const brokenCases: string[] = [];
		const devBroken: string[] = [];
		const sealedBroken: string[] = [];
		let hits = 0;
		for (const item of cases) {
			const base = casePass(fullIndex, item);
			if (base.ruleId === rule.id) hits++;
			if (!base.pass) continue;
			if (casePass(reduced, item).pass) continue;
			brokenCases.push(item.id);
			if (isSealedCase(item.id, seed, sealedShare)) sealedBroken.push(item.id);
			else devBroken.push(item.id);
		}
		ablations.push({
			ruleId: rule.id,
			hits,
			uniqueHits: brokenCases.length,
			brokenCases,
			devBroken,
			sealedBroken,
		});
	}
	return { baseline: all.metrics, dev: dev.metrics, sealed: sealed.metrics, ablations };
}

export function formatRuleReplay(report: RuleReplayReport, limit = 12): string {
	const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
	const lines = [
		`baseline ${report.baseline.passed}/${report.baseline.total} (${pct(report.baseline.accuracy)}) · dev ${report.dev.passed}/${report.dev.total} (${pct(report.dev.accuracy)}) · sealed ${report.sealed.passed}/${report.sealed.total} (${pct(report.sealed.accuracy)})`,
	];
	const impactful = report.ablations.filter((entry) => entry.hits > 0 || entry.brokenCases.length > 0);
	for (const entry of impactful.slice(0, limit)) {
		lines.push(
			`  ${entry.ruleId}: hits=${entry.hits} unique=${entry.uniqueHits}${entry.brokenCases.length > 0 ? ` breaks=${entry.brokenCases.slice(0, 6).join(",")}` : ""}`,
		);
	}
	if (report.baseline.failed.length > 0) lines.push(`failed: ${report.baseline.failed.join(", ")}`);
	return lines.join("\n");
}
