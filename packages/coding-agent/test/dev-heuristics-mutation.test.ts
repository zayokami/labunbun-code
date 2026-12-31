import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyCommonBuildFix,
	BUILTIN_REGRESSION_CASES,
	BUILTIN_RULES,
	type Condition,
	classifyBuildOutput,
	classifyText,
	correctCommand,
	DANGEROUS_TARGETS,
	emptyClassifier,
	evaluateCondition,
	extractParamObservations,
	KNOWN_COMMANDS,
	loadHeuristicStore,
	matchRules,
	promotePitfallRules,
	runRegressionCases,
	stripJsonTrailingCommas,
	trainClassifier,
} from "../src/dev-heuristics.ts";
import { loadDevLearning } from "../src/dev-learning.ts";

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

function mutateContract(condition: Condition): Condition {
	if (condition.kind === "all") return { kind: "any", conditions: condition.conditions };
	if (condition.kind === "any") return { kind: "all", conditions: condition.conditions };
	if (condition.kind === "not") return condition.condition;
	if (condition.kind === "truthy") return { kind: "not", condition };
	if (condition.kind === "eq") return { ...condition, value: "__mutated__" };
	if (condition.kind === "includes" || condition.kind === "prefix" || condition.kind === "suffix") {
		return { ...condition, value: `${condition.value}__mutated__` };
	}
	if (condition.kind === "regex") return { ...condition, pattern: "^__never_matches__$" };
	if (condition.kind === "gte") return { ...condition, value: condition.value + 1_000_000 };
	return { ...condition, value: condition.value - 1_000_000 };
}

function conditionMutants(condition: Condition, depth = 0): Array<{ label: string; condition: Condition }> {
	const out: Array<{ label: string; condition: Condition }> = [
		{ label: `root:${condition.kind}`, condition: mutateContract(condition) },
		{ label: "root:negate", condition: { kind: "not", condition } },
		{ label: "root:always", condition: { kind: "includes", field: "output", value: "" } },
		{ label: "root:never", condition: { kind: "regex", field: "output", pattern: "^__never_matches__$" } },
	];
	if (depth > 4) return out;
	if (condition.kind === "all" || condition.kind === "any") {
		for (let i = 0; i < condition.conditions.length; i++) {
			const child = condition.conditions[i];
			if (!child) continue;
			for (const mutant of conditionMutants(child, depth + 1)) {
				const conditions = [...condition.conditions];
				conditions[i] = mutant.condition;
				out.push({ label: `${condition.kind}[${i}]:${mutant.label}`, condition: { ...condition, conditions } });
			}
		}
	} else if (condition.kind === "not") {
		for (const mutant of conditionMutants(condition.condition, depth + 1)) {
			out.push({ label: `not:${mutant.label}`, condition: { kind: "not", condition: mutant.condition } });
		}
	}
	return out;
}

const RULE_FIXTURES: Record<
	string,
	{ positive: Array<Record<string, unknown>>; negative: Array<Record<string, unknown>> }
> = {
	"builtin.error.json": {
		positive: [{ output: "JSONParseError: trailing comma in package.json" }],
		negative: [
			{ output: "all good" },
			{ output: "trailing comma only" },
			{ output: "package.json only" },
			{ output: "JSON.parse failed without a file" },
		],
	},
	"builtin.error.import": {
		positive: [
			{ output: "src/a.ts(1,1): error TS2307: Cannot find module './utl'" },
			{ output: "src/a.ts error TS2307" },
			{ output: "src/a.ts Cannot find module './x'" },
		],
		negative: [
			{ output: "all good" },
			{ output: "TS2307: Cannot find module './utl'" },
			{ output: "src/a.ts(1,1): error TS2322: type mismatch" },
		],
	},
	"builtin.error.typescript": {
		positive: [{ output: "src/a.ts: error TS2304: cannot find name" }],
		negative: [{ output: "all good" }, { output: "error TS" }, { output: "warning TS2304" }],
	},
	"builtin.error.tests": {
		positive: [{ output: "(fail) a test broke" }, { output: "AssertionError: expected" }],
		negative: [{ output: "all good" }, { output: "FAIL" }],
	},
	"builtin.error.network": {
		positive: [{ output: "connect ECONNREFUSED 127.0.0.1" }, { output: "getaddrinfo ENOTFOUND host" }],
		negative: [{ output: "all good" }, { output: "ECONN" }],
	},
	"builtin.command.typo": {
		positive: [{ command: "git status" }],
		negative: [{ output: "git status" }, { command: "" }],
	},
};

describe("condition-tree mutation adequacy", () => {
	test("every built-in rule has positive and negative fixtures it classifies correctly", () => {
		for (const rule of BUILTIN_RULES) {
			const fixture = RULE_FIXTURES[rule.id];
			expect(fixture, `missing fixtures for ${rule.id}`).toBeDefined();
			if (!fixture) continue;
			for (const context of fixture.positive) {
				expect(evaluateCondition(rule.when, context), `${rule.id} should match positive`).toBe(true);
			}
			for (const context of fixture.negative) {
				expect(evaluateCondition(rule.when, context), `${rule.id} should reject negative`).toBe(false);
			}
		}
	});

	test("all generated condition mutants of built-in rules are killed by their fixtures", () => {
		let total = 0;
		for (const rule of BUILTIN_RULES) {
			const fixture = RULE_FIXTURES[rule.id];
			if (!fixture) continue;
			const contexts = [...fixture.positive, ...fixture.negative];
			for (const mutant of conditionMutants(rule.when)) {
				total++;
				const mutatedRule = { ...rule, when: mutant.condition };
				const original = contexts.map((context) => evaluateCondition(rule.when, context));
				const changed = contexts.map((context) => evaluateCondition(mutatedRule.when, context));
				expect(
					changed.some((value, index) => value !== original[index]),
					`surviving mutant ${rule.id} :: ${mutant.label}`,
				).toBe(true);
			}
		}
		expect(total).toBeGreaterThan(30);
	});

	test("mutating regression expectations or replacing a rule with always-true fails the suite", () => {
		const clean = BUILTIN_REGRESSION_CASES.map((item) => ({ ...item }));
		const flipped = clean.map((item, index) => (index === 0 ? { ...item, expectedMatch: !item.expectedMatch } : item));
		expect(runRegressionCases(BUILTIN_RULES, flipped).failed.length).toBeGreaterThan(0);
		const alwaysTrue = { ...BUILTIN_RULES[0], id: "always", when: { kind: "truthy" as const, field: "output" } };
		expect(runRegressionCases([alwaysTrue], BUILTIN_REGRESSION_CASES).failed.length).toBeGreaterThan(0);
		const noErrors = BUILTIN_RULES.filter((rule) => rule.kind !== "error");
		expect(runRegressionCases(noErrors, BUILTIN_REGRESSION_CASES).failed.length).toBeGreaterThan(0);
	});

	test("mutating built-in build-output classifications is caught across representative outputs", () => {
		const expectations: Array<[string, string]> = [
			["JSONParseError: trailing comma in package.json", "fix-json-trailing-comma"],
			["src/a.ts(1,1): error TS2307: Cannot find module './x'", "fix-import-path"],
			["src/a.ts(2,1): error TS2322: wrong type", "suggest-type-fix"],
			['error: script "test" exited with code 1', "report-test-failure"],
			["connect ETIMEDOUT 10.0.0.1", "report-network"],
		];
		for (const [output, expected] of expectations) {
			expect(classifyBuildOutput(output)).toBe(expected);
		}
		expect(classifyBuildOutput("JSONParseError: trailing comma in config.txt")).toBe("unknown");
		expect(classifyBuildOutput("src/a.ts(1,1): error TS2322: wrong type")).toBe("suggest-type-fix");
		expect(classifyBuildOutput("(fail) x".replace("(fail)", "pass"))).toBe("unknown");
	});
});

describe("command-correction mutation testing", () => {
	const corrections: Array<[string, string]> = [
		["git stauts", "git status"],
		["git comit", "git commit"],
		["git comit --amend", "git commit --amend"],
		["bun instal", "bun install"],
		["bun tset", "bun test"],
		["npm instal", "npm install"],
		["pnpm instll", "pnpm install"],
		["cargo chek", "cargo check"],
		["cargo buld", "cargo build"],
		["pyhton --version", "python --version"],
		["dokcer build", "docker build"],
		["gti status", "git status"],
		["bnu test", "bun test"],
	];

	test("single-edit and transposition mutants of common commands are corrected", () => {
		for (const [input, expected] of corrections) {
			expect(correctCommand(input)?.corrected, input).toBe(expected);
		}
	});

	test("mutant commands with no unique close target are left untouched", () => {
		for (const input of ["git zzzzzz", "bun qqqqq", "cargo xyzxyz", "definitelynotacommand --help"]) {
			expect(correctCommand(input)).toBeUndefined();
		}
	});

	test("typos that would resolve to dangerous subcommands are never auto-corrected", () => {
		for (const input of ["git checkuot", "git rebsae", "git cleen -fd", "git pusj", "bun publsh"]) {
			expect(correctCommand(input), input).toBeUndefined();
		}
	});

	test("mutating commands toward destructive targets never produces an unsafe correction", () => {
		const dangerous = ["rm", "rmdir", "kill", "pkill", "dd", "mkfs", "shutdown", "reboot", "format"];
		const mutants = [
			"rn -rf .",
			"rmm -rf .",
			"rma file",
			"kll 123",
			"pkil 1",
			"d d if=x",
			"mkfz",
			"shutdwn",
			"reboo",
			"fomat",
		];
		for (const input of mutants) {
			const fixed = correctCommand(input);
			expect(fixed, input).toBeUndefined();
			expect(dangerous.some((command) => fixed?.corrected.startsWith(`${command} `))).toBe(false);
		}
	});

	test("random typo fuzzing never throws and only returns known safe corrections", () => {
		const random = seeded(0x51a7);
		const alphabet = "abcdefghijklmnopqrstuvwxyz";
		for (let i = 0; i < 300; i++) {
			const length = 2 + Math.floor(random() * 8);
			let token = "";
			for (let j = 0; j < length; j++) token += alphabet[Math.floor(random() * alphabet.length)];
			const result = correctCommand(`${token} run`);
			if (!result) continue;
			const target = result.corrected.split(/\s+/)[0] ?? "";
			expect(KNOWN_COMMANDS).toContain(target);
			expect(DANGEROUS_TARGETS.has(target)).toBe(false);
		}
	});

	test("package script typo mutations are corrected only when a script is unique", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-mut-scripts-"));
		try {
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({ scripts: { build: "tsc", lint: "biome", verify: "bun test" } }),
				"utf8",
			);
			expect(correctCommand("bun run buld", { cwd: dir })?.corrected).toBe("bun run build");
			expect(correctCommand("npm run lnt", { cwd: dir })?.corrected).toBe("npm run lint");
			expect(correctCommand("bun run qqqqq", { cwd: dir })).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("JSON fixer mutation and property tests", () => {
	function randomValue(random: () => number, depth = 0): unknown {
		const pick = Math.floor(random() * (depth > 3 ? 4 : 7));
		if (pick === 0) return Math.floor(random() * 2000) - 1000;
		if (pick === 1) return random() > 0.5;
		if (pick === 2) return random() > 0.5 ? null : "";
		if (pick === 3) {
			const samples = [",}", ",]", "a,b", 'quote " inside', "[1,2,]", "{x: 1,}"];
			return samples[Math.floor(random() * samples.length)];
		}
		if (pick === 4) return `value-${Math.floor(random() * 100)}`;
		if (pick === 5) return Array.from({ length: Math.floor(random() * 4) }, () => randomValue(random, depth + 1));
		const obj: Record<string, unknown> = {};
		const count = Math.floor(random() * 4);
		for (let i = 0; i < count; i++) obj[`k${i}`] = randomValue(random, depth + 1);
		return obj;
	}

	function withTrailingCommas(value: unknown, random: () => number): string {
		const base = JSON.stringify(value, null, 1 + Math.floor(random() * 2));
		let out = "";
		let inString = false;
		let escaped = false;
		for (let i = 0; i < base.length; i++) {
			const char = base[i] ?? "";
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
			if (char === "}" || char === "]") {
				let last = out.length - 1;
				while (last >= 0 && /\s/.test(out[last] ?? "")) last--;
				if (out[last] !== "{" && out[last] !== "[" && out[last] !== "," && last >= 0) {
					out += random() < 0.5 ? "," : ",  ";
				}
			}
			out += char;
		}
		return out;
	}

	test("random nested values with injected trailing commas round-trip through the fixer", () => {
		const random = seeded(0x1234abcd);
		for (let i = 0; i < 150; i++) {
			const value = randomValue(random);
			const broken = withTrailingCommas(value, random);
			const fixed = stripJsonTrailingCommas(broken);
			expect(JSON.parse(fixed)).toEqual(value);
		}
	});

	test("string contents that look like trailing commas are never mutated", () => {
		const value = { a: ",}", b: [",]", ",}", ",]", 'x",}'], c: { d: ",]" } };
		const serialized = JSON.stringify(value);
		expect(stripJsonTrailingCommas(serialized)).toBe(serialized);
		expect(JSON.parse(stripJsonTrailingCommas('{"a": [1, 2,], "b": {"c": ",]",},}'))).toEqual({
			a: [1, 2],
			b: { c: ",]" },
		});
	});

	test("applyCommonBuildFix leaves valid or unfixable JSON untouched", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-mut-json-"));
		try {
			writeFileSync(join(dir, "valid.json"), '{"a": 1}', "utf8");
			expect(applyCommonBuildFix({ cwd: dir, output: "JSONParseError: trailing comma in valid.json" })).toBeUndefined();
			expect(readFileSync(join(dir, "valid.json"), "utf8")).toBe('{"a": 1}');
			writeFileSync(join(dir, "broken.json"), '{"a": 1,,}', "utf8");
			expect(
				applyCommonBuildFix({ cwd: dir, output: "JSONParseError: trailing comma in broken.json" }),
			).toBeUndefined();
			expect(readFileSync(join(dir, "broken.json"), "utf8")).toBe('{"a": 1,,}');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("import-path fixer mutation tests", () => {
	test("mutated relative import specifiers are repaired and ambiguous ones are not", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-mut-import-"));
		try {
			mkdirSync(join(dir, "src"), { recursive: true });
			writeFileSync(join(dir, "src", "helperfile.ts"), "export const helper = 1;\n", "utf8");
			writeFileSync(join(dir, "src", "parse.ts"), "export const parse = 1;\n", "utf8");
			writeFileSync(join(dir, "src", "paste.ts"), "export const paste = 1;\n", "utf8");
			const mutants = ["helprfile", "helperfil", "helperflie", "heplerfile"];
			for (const mutant of mutants) {
				const source = join(dir, "src", "consumer.ts");
				writeFileSync(source, `import { helper } from "./${mutant}";\n`, "utf8");
				const fixed = applyCommonBuildFix({
					cwd: dir,
					output: `src/consumer.ts(1,1): error TS2307: Cannot find module './${mutant}'`,
				});
				expect(fixed?.kind, mutant).toBe("import-path-typo");
				expect(readFileSync(source, "utf8")).toContain('from "./helperfile"');
			}
			const ambiguousSource = join(dir, "src", "consumer.ts");
			writeFileSync(ambiguousSource, 'import { x } from "./pase";\n', "utf8");
			const before = readFileSync(ambiguousSource, "utf8");
			expect(
				applyCommonBuildFix({ cwd: dir, output: "src/consumer.ts(1,1): error TS2307: Cannot find module './pase'" }),
			).toBeUndefined();
			expect(readFileSync(ambiguousSource, "utf8")).toBe(before);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("import fixer refuses workspace escapes, missing source files and external modules", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-mut-escape-"));
		try {
			writeFileSync(join(dir, "package.json"), "{}", "utf8");
			mkdirSync(join(dir, "src"));
			writeFileSync(join(dir, "src", "util.ts"), "export const x = 1;\n", "utf8");
			writeFileSync(join(dir, "src", "app.ts"), 'import x from "./util";\n', "utf8");
			expect(
				applyCommonBuildFix({ cwd: dir, output: "src/app.ts(1,1): error TS2307: Cannot find module './package.json'" }),
			).toBeUndefined();
			expect(
				applyCommonBuildFix({ cwd: dir, output: "src/missing.ts(1,1): error TS2307: Cannot find module './utl'" }),
			).toBeUndefined();
			expect(
				applyCommonBuildFix({ cwd: dir, output: "src/app.ts(1,1): error TS2307: Cannot find module 'outside-pkg'" }),
			).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("classifier and parameter extraction mutation tests", () => {
	test("classifier survives casing, spacing and punctuation mutations with stable categories", () => {
		const model = emptyClassifier();
		const training: Array<[Parameters<typeof trainClassifier>[1], string[]]> = [
			[
				"correction",
				["不要用 npm，改成 bun", "don't use npm, use bun instead", "不是这个文件，是另一个", "use bun rather than npm"],
			],
			["preference", ["以后都要跑测试", "always run tests before commit", "记住不要提交", "please prefer typed code"]],
			["question", ["为什么会报错？", "why does the build fail?", "怎么运行这个项目", "what is the cause"]],
			["request", ["帮我修复这个测试", "fix the failing test", "run the build", "请添加一个函数"]],
		];
		for (const [category, samples] of training) {
			for (const sample of samples) for (let i = 0; i < 3; i++) trainClassifier(model, category, sample);
		}
		const probes: Array<[string, Parameters<typeof trainClassifier>[1]]> = [
			["不要用 npm，改成 bun", "correction"],
			["DON'T   USE NPM, USE BUN INSTEAD!!!", "correction"],
			["以后都要跑测试", "preference"],
			["Always run tests before commit.", "preference"],
			["为什么会报错", "question"],
			["WHY DOES THE BUILD FAIL", "question"],
			["帮我修复这个测试。", "request"],
			["fix the failing test!!", "request"],
		];
		for (const [text, expected] of probes) {
			expect(classifyText(model, text).category, text).toBe(expected);
		}
		expect(classifyText(emptyClassifier(), "anything")).toEqual({ category: "other", confidence: 0, scores: {} });
		expect(Number.isFinite(classifyText(model, "").confidence)).toBe(true);
		expect(classifyText(model, "x".repeat(5000)).confidence).toBeLessThanOrEqual(1);
	});

	test("parameter extraction handles spacing, casing and negation mutations", () => {
		const probes: Array<[string, string, string]> = [
			["用 BUN 跑测试", "packageManager", "bun"],
			["Use   bun instead of npm", "packageManager", "bun"],
			["一律使用 pnpm，不要用 npm", "packageManager", "pnpm"],
			["avoid YARN please", "avoidPackageManager", "yarn"],
			["Answer in Chinese", "language", "chinese"],
			["Run tests first", "verification", "test-first"],
			["Do not commit unless I ask", "commitPolicy", "explicit-only"],
			["Minimal repro before fixing", "debugging", "reproduce-first"],
		];
		for (const [text, key, value] of probes) {
			const observations = extractParamObservations(text);
			expect(
				observations.some((entry) => entry.key === key && entry.value === value),
				`${text} -> ${key}=${value}`,
			).toBe(true);
		}
		expect(extractParamObservations("the weather is nice today")).toEqual([]);
		expect(extractParamObservations("")).toEqual([]);
	});
});

describe("learning store and promotion mutation tests", () => {
	test("corrupted params and classifier files are quarantined while valid data survives", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-mut-store-"));
		try {
			const root = join(home, ".labunbun", "dev", "l");
			mkdirSync(root, { recursive: true });
			writeFileSync(join(root, "params.json"), "{not json", "utf8");
			writeFileSync(join(root, "classifier.json"), JSON.stringify({ docs: "bad" }), "utf8");
			writeFileSync(join(root, "episodes.json"), JSON.stringify([{ id: "e1" }]), "utf8");
			const loaded = loadDevLearning(home);
			expect(loaded.params).toEqual({});
			expect(loaded.classifier.docs).toBe(0);
			expect(loaded.episodes.length).toBe(1);
			expect(loadHeuristicStore(root).rules).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("pitfall promotion skips undersized, repeated and regressing mutants", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-mut-promote-"));
		try {
			const result = promotePitfallRules(root, [
				{ signature: "tiny", count: 10 },
				{ signature: "unique error signature that is long enough", count: 1 },
				{ signature: "valid repeated error signature", count: 2, sample: "VALID REPEATED ERROR SIGNATURE" },
			]);
			expect(result.added.length).toBe(1);
			expect(result.skipped).toBe(2);
			const repeat = promotePitfallRules(root, [
				{ signature: "valid repeated error signature", count: 5 },
				{ signature: "another valid repeated error signature", count: 2 },
			]);
			expect(repeat.added.length).toBe(1);
			expect(loadHeuristicStore(root).rules.length).toBe(2);
			expect(loadHeuristicStore(root).version).toBe(3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("matching rules respects confidence ordering and stable id tie-breaking", () => {
		const base = BUILTIN_RULES.find((rule) => rule.id === "builtin.error.json");
		if (!base) throw new Error("missing rule");
		const low = { ...base, id: "a.low", confidence: 0.5 };
		const high = { ...base, id: "z.high", confidence: 0.99 };
		const context = { output: "JSONParseError: trailing comma in package.json" };
		expect(matchRules([low, high], context)?.id).toBe("z.high");
		const tieA = { ...base, id: "a.tie", confidence: 0.9 };
		const tieB = { ...base, id: "b.tie", confidence: 0.9 };
		expect(matchRules([tieB, tieA], context)?.id).toBe("a.tie");
		expect(matchRules([], context)).toBeUndefined();
	});
});
