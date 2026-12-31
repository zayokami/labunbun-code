import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addLearnedRule,
	applyCommonBuildFix,
	BUILTIN_REGRESSION_CASES,
	BUILTIN_RULES,
	classifyBuildOutput,
	classifyText,
	compileHeuristicModule,
	correctCommand,
	emptyClassifier,
	evaluateCondition,
	extractParamObservations,
	labelUserSegment,
	loadHeuristicStore,
	matchRules,
	promotePitfallRules,
	runRegressionCases,
	stripJsonTrailingCommas,
	trainClassifier,
} from "../src/dev-heuristics.ts";

describe("deterministic condition trees", () => {
	test("conditions evaluate nested all/any/not and typed comparisons", () => {
		const rule = BUILTIN_RULES.find((entry) => entry.id === "builtin.error.json");
		expect(rule).toBeDefined();
		expect(evaluateCondition(rule?.when as never, { output: "JSONParseError: trailing comma in package.json" })).toBe(
			true,
		);
		expect(evaluateCondition(rule?.when as never, { output: "all good" })).toBe(false);
		expect(
			evaluateCondition(
				{
					kind: "all",
					conditions: [
						{ kind: "gte", field: "n", value: 3 },
						{ kind: "not", condition: { kind: "eq", field: "s", value: "x" } },
					],
				},
				{ n: 3, s: "y" },
			),
		).toBe(true);
		expect(classifyBuildOutput("src/a.ts(1,1): error TS2307: Cannot find module './x'")).toBe("fix-import-path");
		expect(classifyBuildOutput("(fail) something broke")).toBe("report-test-failure");
		expect(classifyBuildOutput("ECONNREFUSED 127.0.0.1")).toBe("report-network");
		expect(classifyBuildOutput("ok")).toBe("unknown");
		expect(matchRules(BUILTIN_RULES, { command: "ls" })?.id).toBe("builtin.command.typo");
	});

	test("built-in regression suite passes and detects broken rules", () => {
		const result = runRegressionCases(BUILTIN_RULES, BUILTIN_REGRESSION_CASES);
		expect(result.failed).toEqual([]);
		expect(result.passed).toBeGreaterThanOrEqual(BUILTIN_REGRESSION_CASES.length);
		const first = BUILTIN_RULES[0];
		if (!first) throw new Error("builtin rule missing");
		const broken = runRegressionCases(
			[{ ...first, id: "broken", when: { kind: "truthy", field: "never" } }],
			BUILTIN_REGRESSION_CASES,
		);
		expect(broken.failed.length).toBeGreaterThan(0);
	});
});

describe("local command correction", () => {
	test("corrects command, subcommand and package script typos", () => {
		expect(correctCommand("git stauts")?.corrected).toBe("git status");
		expect(correctCommand("bun instal")?.corrected).toBe("bun install");
		expect(correctCommand("gti stauts")?.corrected).toBe("git status");
		expect(correctCommand("git status")).toBeUndefined();
		const dir = mkdtempSync(join(tmpdir(), "lbb-heur-cmd-"));
		try {
			writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "bun run build.ts" } }), "utf8");
			expect(correctCommand("bun run buld", { cwd: dir })?.corrected).toBe("bun run build");
			expect(correctCommand("npm run buld", { cwd: dir })?.corrected).toBe("npm run build");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("never corrects into destructive commands or ambiguous tokens", () => {
		expect(correctCommand("rn -rf /")).toBeUndefined();
		expect(correctCommand("./fodler/bin")).toBeUndefined();
		expect(correctCommand("FOO=1 gti stauts")).toBeUndefined();
	});
});

describe("local build error fixes", () => {
	test("removes trailing commas without touching string contents", () => {
		const text = '{"a": ",}", "b": [1, 2,], "c": { "d": "x,}", },}';
		expect(JSON.parse(stripJsonTrailingCommas(text))).toEqual({ a: ",}", b: [1, 2], c: { d: "x,}" } });
	});

	test("fixes a JSON file and a misspelled relative import in place", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-heur-fix-"));
		try {
			writeFileSync(join(dir, "package.json"), '{"name": "x", "deps": {"a": 1,},}', "utf8");
			const jsonFix = applyCommonBuildFix({
				cwd: dir,
				output: "JSONParseError: trailing comma in package.json",
			});
			expect(jsonFix?.kind).toBe("json-trailing-comma");
			expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))).toEqual({ name: "x", deps: { a: 1 } });
			mkdirSync(join(dir, "src"), { recursive: true });
			writeFileSync(join(dir, "src", "util.ts"), "export const x = 1;\n", "utf8");
			writeFileSync(join(dir, "src", "app.ts"), 'import { x } from "./utl";\nconsole.log(x);\n', "utf8");
			const importFix = applyCommonBuildFix({
				cwd: dir,
				output: "src/app.ts(1,20): error TS2307: Cannot find module './utl'",
			});
			expect(importFix?.kind).toBe("import-path-typo");
			expect(readFileSync(join(dir, "src", "app.ts"), "utf8")).toContain('from "./util"');
			expect(
				applyCommonBuildFix({ cwd: dir, output: "src/app.ts(1,1): error TS2307: Cannot find module '../outside'" }),
			).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("conversation subtext learning", () => {
	test("extracts parameter preferences from mixed-language text", () => {
		const obs = extractParamObservations("以后都用 bun，不要用 npm；先跑测试再提交，除非我说提交。");
		expect(obs.some((entry) => entry.key === "packageManager" && entry.value === "bun")).toBe(true);
		expect(obs.some((entry) => entry.key === "avoidPackageManager" && entry.value === "npm")).toBe(true);
		expect(obs.some((entry) => entry.key === "verification" && entry.value === "test-first")).toBe(true);
		expect(obs.some((entry) => entry.key === "commitPolicy" && entry.value === "explicit-only")).toBe(true);
		expect(
			extractParamObservations("prefer pnpm instead of npm").some(
				(entry) => entry.key === "packageManager" && entry.value === "pnpm",
			),
		).toBe(true);
	});

	test("online naive Bayes classifier separates corrections from requests", () => {
		const model = emptyClassifier();
		for (let i = 0; i < 4; i++) {
			trainClassifier(model, "correction", "don't use npm, use bun instead");
			trainClassifier(model, "correction", "不要用 npm，改成 bun");
			trainClassifier(model, "request", "run the test suite please");
			trainClassifier(model, "request", "请运行测试");
			trainClassifier(model, "question", "why did the build fail?");
			trainClassifier(model, "question", "为什么会报错？");
		}
		const correction = classifyText(model, "不要用 npm，请改成 bun");
		expect(correction.category).toBe("correction");
		expect(correction.confidence).toBeGreaterThan(0.4);
		expect(classifyText(model, "run tests now").category).toBe("request");
		expect(labelUserSegment("should be bun instead of npm")).toBe("correction");
	});
});

describe("promotable heuristic rules and compiled artifacts", () => {
	test("rule store rejects bad or regressing rules and compiles source plus tests", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-heur-store-"));
		try {
			expect(
				addLearnedRule(root, {
					id: "bad.low",
					kind: "error",
					when: { kind: "includes", field: "output", value: "foo" },
					action: { type: "noop" },
					confidence: 0.5,
					evidence: 3,
				}).ok,
			).toBe(false);
			expect(
				addLearnedRule(root, {
					id: "bad.case",
					kind: "error",
					when: { kind: "includes", field: "output", value: "foo" },
					action: { type: "noop" },
					confidence: 0.9,
					evidence: 3,
					cases: [{ context: { output: "bar" }, expected: true }],
				}).ok,
			).toBe(false);
			const added = addLearnedRule(root, {
				id: "learned.windows.path",
				kind: "error",
				when: {
					kind: "all",
					conditions: [
						{ kind: "includes", field: "output", value: "ENOENT" },
						{ kind: "suffix", field: "file", value: ".ps1" },
					],
				},
				action: { type: "check-script-path" },
				confidence: 0.9,
				evidence: 4,
				cases: [
					{ context: { output: "ENOENT: missing", file: "build.ps1" }, expected: true },
					{ context: { output: "ENOENT: missing", file: "build.sh" }, expected: false },
				],
			});
			expect(added.ok).toBe(true);
			expect(
				addLearnedRule(root, {
					id: "learned.windows.path",
					kind: "error",
					when: { kind: "includes", field: "output", value: "ENOENT" },
					action: { type: "dup" },
					confidence: 0.9,
					evidence: 4,
				}).ok,
			).toBe(false);
			const store = loadHeuristicStore(root);
			expect(store.rules.map((rule) => rule.id)).toEqual(["learned.windows.path"]);
			const compiled = compileHeuristicModule(root, { packageManager: { bun: { count: 2, lastSeen: 1 } } });
			expect(compiled.rules).toBe(BUILTIN_RULES.length + 1);
			const source = readFileSync(compiled.sourcePath, "utf8");
			const tests = readFileSync(compiled.testPath, "utf8");
			expect(source).toContain("learned.windows.path");
			expect(source).toContain("export function evaluateCondition");
			expect(tests).toContain("REGRESSION_CASES");
			expect(tests).toContain("bun:test");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("repeated pitfalls become versioned deterministic rules with regression cases", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-heur-promote-"));
		try {
			const first = promotePitfallRules(root, [
				{
					signature: "error ts2304: cannot find name 'fodler'",
					count: 3,
					sample: "error TS2304: cannot find name 'fodler'",
				},
				{ signature: "short", count: 9 },
			]);
			expect(first.added.length).toBe(1);
			expect(first.skipped).toBe(1);
			const second = promotePitfallRules(root, [{ signature: "error ts2304: cannot find name 'fodler'", count: 4 }]);
			expect(second.added).toEqual([]);
			expect(loadHeuristicStore(root).rules.length).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
