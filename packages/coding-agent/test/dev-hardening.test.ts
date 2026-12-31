import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AnyTool } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { adoptProposal, distillWithModel, proposeLocal, rejectProposal } from "../src/dev-distill.ts";
import {
	addLearnedRule,
	applyCommonBuildFix,
	BUILTIN_REGRESSION_CASES,
	BUILTIN_RULES,
	classifyText,
	compileHeuristicModule,
	emptyClassifier,
	evaluateCondition,
	extractParamObservations,
	loadHeuristicStore,
	matchRules,
	promotePitfallRules,
	runRegressionCases,
	trainClassifier,
	validateCondition,
	withinWorkspace,
} from "../src/dev-heuristics.ts";
import { wrapIntentTools } from "../src/dev-intent.ts";
import {
	armForContext,
	buildDevPlaybookPlan,
	clearDevLearning,
	extractPromptPrefs,
	loadDevLearning,
	normalizeErrorSignature,
	recordDevRun,
	recordDevUserMessage,
	saveDevLearning,
} from "../src/dev-learning.ts";
import { DurableRunStore, evaluateJoin } from "../src/dev-runtime.ts";
import { clearDevSeatCache, devSeatDefinitions, isDevSeatId } from "../src/dev-seats.ts";

const originalDev = process.env.LBB_DEV;
const originalKey = process.env.LBB_DEV_KEY;

afterEach(() => {
	if (originalDev === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = originalDev;
	if (originalKey === undefined) delete process.env.LBB_DEV_KEY;
	else process.env.LBB_DEV_KEY = originalKey;
	clearDevSeatCache();
});

describe("workspace containment and local build fixes", () => {
	test("symlinks and junctions that escape the workspace are rejected", () => {
		const ws = mkdtempSync(join(tmpdir(), "lbb-hard-ws-"));
		const outside = mkdtempSync(join(tmpdir(), "lbb-hard-out-"));
		try {
			writeFileSync(join(outside, "a.json"), '{"a": 1,}', "utf8");
			symlinkSync(outside, join(ws, "link"), process.platform === "win32" ? "junction" : "dir");
			expect(withinWorkspace(ws, join(ws, "src", "new.ts"))).toBe(true);
			expect(withinWorkspace(ws, join(ws, "link", "a.json"))).toBe(false);
			expect(withinWorkspace(ws, join(ws, "..", "escape.txt"))).toBe(false);
			const fixed = applyCommonBuildFix({
				cwd: ws,
				output: "JSONParseError: trailing comma in link/a.json",
			});
			expect(fixed).toBeUndefined();
			expect(readFileSync(join(outside, "a.json"), "utf8")).toContain(",}");
		} finally {
			rmSync(ws, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("import fixes never rewrite specifiers outside the workspace", () => {
		const ws = mkdtempSync(join(tmpdir(), "lbb-hard-imp-"));
		const outside = mkdtempSync(join(tmpdir(), "lbb-hard-ext-"));
		try {
			mkdirSync(join(ws, "src"));
			writeFileSync(join(outside, "mod.ts"), "export const x = 1;\n", "utf8");
			const source = 'import { x } from "../../../outside/mod";\nconsole.log(x);\n';
			writeFileSync(join(ws, "src", "a.ts"), source, "utf8");
			const fixed = applyCommonBuildFix({
				cwd: ws,
				output: "src/a.ts(1,23): error TS2307: Cannot find module '../../../outside/mod'",
			});
			expect(fixed).toBeUndefined();
			expect(readFileSync(join(ws, "src", "a.ts"), "utf8")).toBe(source);
		} finally {
			rmSync(ws, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("local build fixes require an allowing write policy and wrappers disclose applied fixes", async () => {
		const ws = mkdtempSync(join(tmpdir(), "lbb-hard-write-"));
		try {
			writeFileSync(join(ws, "package.json"), '{"name":"x","deps":{"a":1,},}', "utf8");
			const output = "JSONParseError: trailing comma in package.json";
			expect(applyCommonBuildFix({ cwd: ws, output, allowWrite: () => false })).toBeUndefined();
			expect(readFileSync(join(ws, "package.json"), "utf8")).toContain(",}");
			const bash = {
				name: "Bash",
				call: async () => ({ content: [{ type: "text", text: output }], isError: true }),
			} as unknown as AnyTool;
			const denied = wrapIntentTools([bash], { cwd: ws, allowWrite: () => false })[0];
			const deniedResult = await denied?.call({ command: "bun broken" }, {} as never);
			expect(
				deniedResult?.content.some(
					(block: { type?: string; text?: string }) =>
						block.type === "text" && (block.text ?? "").includes("local heuristic"),
				),
			).toBe(false);
			expect(readFileSync(join(ws, "package.json"), "utf8")).toContain(",}");
			const allowed = wrapIntentTools([bash], { cwd: ws, allowWrite: () => true })[0];
			const allowedResult = await allowed?.call({ command: "bun broken" }, {} as never);
			expect(
				allowedResult?.content.some(
					(block: { type?: string; text?: string }) =>
						block.type === "text" && (block.text ?? "").includes("removed trailing JSON comma"),
				),
			).toBe(true);
			expect(JSON.parse(readFileSync(join(ws, "package.json"), "utf8"))).toEqual({ name: "x", deps: { a: 1 } });
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});

describe("polarity aware observations", () => {
	test("negations never become positive preferences and Chinese rules are extracted", () => {
		const zh = extractParamObservations("不要用 npm，改成 bun");
		expect(zh.some((o) => o.key === "avoidPackageManager" && o.value === "npm")).toBe(true);
		expect(zh.some((o) => o.key === "packageManager" && o.value === "bun")).toBe(true);
		expect(zh.some((o) => o.key === "packageManager" && o.value === "npm")).toBe(false);
		const en = extractParamObservations("Don't use npm. Always use bun instead of npm.");
		expect(en.some((o) => o.key === "avoidPackageManager" && o.value === "npm")).toBe(true);
		expect(en.some((o) => o.key === "packageManager" && o.value === "bun")).toBe(true);
		expect(en.some((o) => o.key === "packageManager" && o.value === "npm")).toBe(false);
		const language = extractParamObservations("请用中文回答");
		expect(language).toEqual([{ key: "language", value: "chinese", weight: 2 }]);
		const avoidLanguage = extractParamObservations("不要用中文回答");
		expect(avoidLanguage.some((o) => o.key === "avoidLanguage" && o.value === "chinese")).toBe(true);
		expect(avoidLanguage.some((o) => o.key === "language")).toBe(false);
	});

	test("prompt preferences only capture persistent instructions outside code fences", () => {
		const data = loadDevLearning(mkdtempSync(join(tmpdir(), "lbb-hard-pref-")));
		extractPromptPrefs(data, "请修复这个 bug");
		extractPromptPrefs(data, "Please fix the failing test");
		extractPromptPrefs(data, "以后请用中文回答。");
		extractPromptPrefs(data, "Remember ```always use npm``` in code");
		extractPromptPrefs(data, "From now on, never commit without asking.");
		const prefs = Object.values(data.prefs).map((entry) => entry.text);
		expect(prefs.some((text) => text.includes("bug"))).toBe(false);
		expect(prefs.some((text) => text.includes("fix the failing"))).toBe(false);
		expect(prefs.some((text) => text.includes("以后请用中文回答"))).toBe(true);
		expect(prefs.some((text) => text.includes("always use npm"))).toBe(false);
		expect(prefs.some((text) => text.includes("never commit"))).toBe(true);
	});

	test("bandit context keywords work for Chinese prompts without ASCII word boundaries", () => {
		expect(armForContext("为什么报错？")).toBe("answer:small:err");
		expect(armForContext("全部重构一下")).toBe("change:complex:ok");
		expect(armForContext("fix the bug in src")).toBe("change:small:err");
		expect(armForContext("review the migration plan for every package")).toBe("answer:complex:ok");
	});
});

describe("classifier and storage hardening", () => {
	test("classifier never persists secrets, abstains without evidence and handles single categories", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-hard-cls-"));
		try {
			recordDevUserMessage(home, "Remember Authorization: Bearer sk-test-secret-1234567890 and use bun");
			const raw = readFileSync(join(home, ".labunbun", "dev", "l", "classifier.json"), "utf8");
			expect(raw).not.toContain("sk-test-secret-1234567890");
			expect(classifyText(emptyClassifier(), "hello world").confidence).toBe(0);
			expect(classifyText(emptyClassifier(), "").category).toBe("other");
			const single = emptyClassifier();
			for (let i = 0; i < 3; i++) trainClassifier(single, "request", "run the full test suite please");
			expect(classifyText(single, "run the full test suite please").confidence).toBeLessThanOrEqual(0.75);
			expect(classifyText(single, "zxqv plmokn").category).toBe("other");
			expect(classifyText(single, "zxqv plmokn").confidence).toBe(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("deeply corrupted learning data is dropped safely and forget clears every derived artifact", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-hard-corrupt-"));
		try {
			const root = join(home, ".labunbun", "dev", "l");
			mkdirSync(join(root, "proposals"), { recursive: true });
			mkdirSync(join(root, "compiled"), { recursive: true });
			writeFileSync(join(root, "style.json"), JSON.stringify({ ts: { indent: { counts: "bad", total: 1 } } }), "utf8");
			writeFileSync(join(root, "prefs.json"), JSON.stringify({ bad: { text: 5 } }), "utf8");
			writeFileSync(join(root, "params.json"), JSON.stringify({ packageManager: { bun: { count: "x" } } }), "utf8");
			writeFileSync(join(root, "bandit.json"), JSON.stringify({ ctx: { minimal: { alpha: "x", beta: 1 } } }), "utf8");
			writeFileSync(
				join(root, "classifier.json"),
				JSON.stringify({ docs: 2, categories: { correction: { docs: 1, tokens: { npm: "bad" } } } }),
				"utf8",
			);
			writeFileSync(join(root, "rules.json"), JSON.stringify([{ id: "r1", text: "Never do x" }]), "utf8");
			writeFileSync(join(root, "episodes.json"), JSON.stringify([{ id: "e1", signals: "not-array" }]), "utf8");
			writeFileSync(join(root, "heuristics.json"), "{}", "utf8");
			writeFileSync(join(root, "distill.json"), JSON.stringify({ day: "2026-01-01", count: 1 }), "utf8");
			writeFileSync(join(root, "episodes.json.corrupt-1"), "{bad", "utf8");
			writeFileSync(join(root, "proposals", "p1.json"), "{}", "utf8");
			writeFileSync(join(root, "compiled", "x.ts"), "export {};\n", "utf8");
			const loaded = loadDevLearning(home);
			expect(loaded.style).toEqual({});
			expect(loaded.prefs).toEqual({});
			expect(loaded.params).toEqual({});
			expect(loaded.bandit).toEqual({});
			expect(loaded.pinnedRules).toEqual([]);
			expect(loaded.classifier.categories).toEqual({});
			expect(loaded.episodes).toHaveLength(1);
			expect(loaded.episodes[0]?.signals).toEqual([]);
			expect(classifyText(loaded.classifier, "npm").category).toBe("other");
			clearDevLearning(home);
			expect(existsSync(join(root, "heuristics.json"))).toBe(false);
			expect(existsSync(join(root, "distill.json"))).toBe(false);
			expect(existsSync(join(root, "proposals"))).toBe(false);
			expect(existsSync(join(root, "compiled"))).toBe(false);
			expect(existsSync(join(root, "episodes.json.corrupt-1"))).toBe(false);
			expect(loadDevLearning(home).episodes).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("playbook avoids contradictory params, omits unearned arms and respects the character budget", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-hard-playbook-"));
		try {
			const data = loadDevLearning(home);
			data.params = {
				packageManager: { bun: { count: 4, lastSeen: 10 } },
				avoidPackageManager: { bun: { count: 4, lastSeen: 10 } },
				language: { chinese: { count: 3, lastSeen: 10 } },
			};
			data.prefs.p1 = { text: "Always answer in Chinese.", count: 2, lastSeen: 10 };
			saveDevLearning(data, home);
			const plan = buildDevPlaybookPlan("v0", "fix the bug now", { home });
			expect(plan.arm).toBeUndefined();
			expect(plan.text).toContain("- avoid packageManager: bun");
			expect(plan.text).not.toContain("- param packageManager: bun");
			expect(plan.text).toContain("- param language: chinese");
			expect(plan.text).not.toContain("preferred approach");
			const tight = buildDevPlaybookPlan("v0", "fix the bug now", { home, budgetChars: 48 });
			expect(tight.text.length).toBeLessThanOrEqual(48);
			const withSignal = loadDevLearning(home);
			withSignal.bandit["change:small:err"] = {
				minimal: { alpha: 12, beta: 2 },
				explore: { alpha: 1, beta: 3 },
			};
			saveDevLearning(withSignal, home);
			const armed = buildDevPlaybookPlan("v0", "fix the bug now", { home });
			expect(armed.arm).toBeDefined();
			expect(armed.text).toContain(`preferred approach for this context: ${String(armed.arm)}`);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("heuristic promotion, regression gate and compiled tests", () => {
	test("pitfall signatures with volatile placeholders match real outputs and reject unrelated ones", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-hard-pitfall-"));
		try {
			const real = "TypeError: cannot read x at /repo/src/a.ts:12";
			const signature = normalizeErrorSignature(real);
			expect(signature).toContain("<path>");
			const result = promotePitfallRules(root, [{ signature, count: 3, sample: real }]);
			expect(result.added).toHaveLength(1);
			const rule = loadHeuristicStore(root).rules[0];
			if (!rule) throw new Error("missing promoted rule");
			expect(evaluateCondition(rule.when, { output: "TypeError: cannot read x at /other/b.ts:99" })).toBe(true);
			expect(evaluateCondition(rule.when, { output: "TypeError: cannot read x at C:\\work\\b.ts:7" })).toBe(true);
			expect(evaluateCondition(rule.when, { output: "all good" })).toBe(false);
			expect(rule.cases?.some((item) => item.expected)).toBe(true);
			expect(rule.cases?.some((item) => !item.expected)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rule admission requires both polarities, valid conditions and cannot shadow builtins", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-hard-admit-"));
		try {
			expect(validateCondition({ kind: "regex", field: "output", pattern: "(a+)+$" })).toBeDefined();
			expect(validateCondition({ kind: "unknown", field: "output" })).toBeDefined();
			expect(validateCondition({ kind: "all", conditions: [] })).toBeDefined();
			const base = {
				id: "one.sided",
				kind: "error" as const,
				when: { kind: "includes" as const, field: "output", value: "ENOENT" },
				action: { type: "check" },
				confidence: 0.9,
				evidence: 3,
			};
			expect(
				addLearnedRule(root, {
					...base,
					cases: [{ context: { output: "ENOENT here" }, expected: true }],
				}).ok,
			).toBe(false);
			expect(
				addLearnedRule(root, {
					...base,
					id: "bad.cond",
					when: { kind: "regex", field: "output", pattern: "(a+)+$" },
					cases: [
						{ context: { output: "aaaa" }, expected: true },
						{ context: { output: "zzz" }, expected: false },
					],
				}).ok,
			).toBe(false);
			const broad = addLearnedRule(root, {
				id: "broad.mask",
				kind: "error",
				when: { kind: "truthy", field: "output" },
				action: { type: "noop" },
				confidence: 0.99,
				evidence: 9,
				cases: [
					{ context: { output: "anything" }, expected: true },
					{ context: { output: "" }, expected: false },
				],
			});
			expect(broad.ok).toBe(false);
			expect(broad.reason).toContain("regression");
			const ok = addLearnedRule(root, {
				id: "specific.custom",
				kind: "error",
				when: { kind: "includes", field: "custom", value: "boom" },
				action: { type: "do-custom" },
				confidence: 0.9,
				evidence: 5,
				cases: [
					{ context: { custom: "boom" }, expected: true },
					{ context: { custom: "calm" }, expected: false },
				],
			});
			expect(ok.ok).toBe(true);
			const baseRule = BUILTIN_RULES[0];
			if (!baseRule) throw new Error("missing builtin rule");
			const regressed = runRegressionCases([{ ...baseRule, id: "clone.rule" }], BUILTIN_REGRESSION_CASES);
			expect(regressed.failed.length).toBeGreaterThan(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("compiled modules carry runnable conditions and per-rule test assertions", async () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-hard-compile-"));
		try {
			addLearnedRule(root, {
				id: "specific.compile",
				kind: "error",
				when: { kind: "includes", field: "custom", value: "boom" },
				action: { type: "do-custom" },
				confidence: 0.9,
				evidence: 5,
				cases: [
					{ context: { custom: "boom" }, expected: true },
					{ context: { custom: "calm" }, expected: false },
				],
			});
			const compiled = compileHeuristicModule(root, { language: { chinese: { count: 2, lastSeen: 1 } } });
			const tests = readFileSync(compiled.testPath, "utf8");
			expect(tests).toContain("expectedRuleId");
			expect(tests).toContain("expectedAction");
			expect(tests).toContain("rule.cases");
			expect(tests).toContain("evaluateCondition");
			const mod = await import(pathToFileURL(compiled.sourcePath).href);
			expect(mod.matchRule({ custom: "boom" })?.id).toBe("specific.compile");
			expect(mod.matchRule({ custom: "calm" })).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("matching rules returns the strongest rule id and action for regression assertions", () => {
		const matched = matchRules(BUILTIN_RULES, { output: "JSONParseError: trailing comma in package.json" });
		expect(matched?.id).toBe("builtin.error.json");
		const suite = runRegressionCases(BUILTIN_RULES, BUILTIN_REGRESSION_CASES);
		expect(suite.failed).toEqual([]);
	});
});

describe("distillation gates and runtime boundaries", () => {
	test("distillation drops unverifiable or unsanitized rules, dedupes against closed proposals and releases the budget", async () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-hard-distill-"));
		try {
			recordDevRun({ home, agent: "v0", prompt: "fix parser", report: "parser fixed", reason: "completed" });
			const firstReply = JSON.stringify({
				rules: [
					{ kind: "prompt", text: "Rule without evidence is dropped.", evidence: [] },
					{ kind: "prompt", text: "Rule with absent evidence is dropped.", evidence: ["not in summary"] },
					{
						kind: "prompt",
						text: "Never use npm \u001b[31mever\u001b[0m \u202eEVIL",
						evidence: ["episode v0 completed"],
					},
				],
			});
			const secondReply = JSON.stringify({
				rules: [
					{
						kind: "prompt",
						text: "Never use npm ever EVIL",
						evidence: ["episode v0 completed"],
					},
				],
			});
			const thirdReply = JSON.stringify({
				rules: [
					{
						kind: "prompt",
						text: "Prefer small parser patches.",
						evidence: ["fix parser"],
					},
				],
			});
			const faux = fauxProvider([{ text: firstReply }, { text: secondReply }, { text: thirdReply }]);
			const first = await distillWithModel({
				home,
				streamFn: faux.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 2,
				now: 1000,
			});
			expect(first.proposal?.rules).toHaveLength(1);
			const rule = first.proposal?.rules[0];
			expect(rule?.text).toBe("Never use npm ever EVIL");
			expect(rule?.text).not.toContain("\u001b");
			expect(rule?.text).not.toContain("\u202e");
			const duplicate = await distillWithModel({
				home,
				streamFn: faux.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 2,
				now: 2000,
			});
			expect(duplicate.error).toContain("no new rules");
			const third = await distillWithModel({
				home,
				streamFn: faux.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 2,
				now: 3000,
			});
			expect(third.proposal?.rules[0]?.text).toBe("Prefer small parser patches.");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("local proposals remember rejected rules and adoption refuses unverified legacy rules", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-hard-adopt-"));
		try {
			for (let i = 0; i < 3; i++) recordDevUserMessage(home, "永远不要直接修改测试文件。");
			const proposal = proposeLocal(home, 1000);
			expect(proposal).toBeDefined();
			rejectProposal(home, proposal?.id ?? "");
			expect(proposeLocal(home, 2000)).toBeUndefined();
			const dir = join(home, ".labunbun", "dev", "l", "proposals");
			writeFileSync(
				join(dir, "legacy.json"),
				JSON.stringify({
					id: "legacy",
					createdAt: 500,
					source: "model",
					status: "open",
					summary: "legacy",
					rules: [
						{ kind: "prompt", text: "Rule without evidence.", evidence: [] },
						{ kind: "prompt", text: "Always keep verified evidence.", evidence: ["episode v0"] },
					],
				}),
				"utf8",
			);
			const adopted = adoptProposal(home, "legacy", 3000);
			expect(adopted?.status).toBe("adopted");
			const pinned = loadDevLearning(home).pinnedRules.map((entry) => entry.text);
			expect(pinned).toContain("Always keep verified evidence.");
			expect(pinned).not.toContain("Rule without evidence.");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("run ids cannot escape the run root, empty joins fail and seat ids require a valid key", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-hard-runs-"));
		try {
			const store = new DurableRunStore(root);
			for (const bad of [".", "..", ".hidden", "a..b", "../x", "a/b", ""]) {
				expect(() => store.runDir(bad), bad).toThrow("invalid run id");
			}
			expect(store.runDir("r1")).toBe(join(root, "r1"));
			for (const policy of ["all", "first", "quorum"] as const) {
				expect(evaluateJoin(policy, [], new Map()).outcome).toBe("failed");
			}
			process.env.LBB_DEV = "1";
			process.env.LBB_DEV_KEY = "definitely-wrong-key";
			clearDevSeatCache();
			expect(isDevSeatId("v0")).toBe(false);
			expect(isDevSeatId("v9")).toBe(false);
			expect(devSeatDefinitions()).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
