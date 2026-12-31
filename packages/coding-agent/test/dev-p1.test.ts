import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { formatDevDoctor, runDevDoctor } from "../src/dev-doctor.ts";
import {
	addLearnedRule,
	buildRuleIndex,
	compileHeuristicModule,
	explainRuleMatch,
	formatRuleReplay,
	type HeuristicRule,
	loadHeuristicStore,
	matchIndexedRule,
	matchRules,
	recordRuleOutcome,
	replayRuleSuite,
	setRuleStatus,
} from "../src/dev-heuristics.ts";
import {
	buildDevPlaybookPlan,
	devLearningRoot,
	extractPromptPrefs,
	formatDevReplay,
	loadDevLearning,
	rankParamValues,
	recordDevRun,
	replayDevEpisodes,
	saveDevLearning,
} from "../src/dev-learning.ts";
import { clearDevSeatCache } from "../src/dev-seats.ts";

const originalDev = process.env.LBB_DEV;
const originalKey = process.env.LBB_DEV_KEY;

afterEach(() => {
	if (originalDev === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = originalDev;
	if (originalKey === undefined) delete process.env.LBB_DEV_KEY;
	else process.env.LBB_DEV_KEY = originalKey;
	clearDevSeatCache();
});

describe("rule lifecycle, scopes and explanations", () => {
	test("shadow rules stay out of matching until activated and respect tool scopes", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-p1-life-"));
		try {
			const created = addLearnedRule(root, {
				id: "shadow.nebula",
				kind: "error",
				when: { kind: "includes", field: "output", value: "nebula" },
				action: { type: "probe" },
				confidence: 0.9,
				evidence: 4,
				status: "shadow",
				scope: { tools: ["Bash"] },
				source: "test",
				cases: [
					{ context: { output: "nebula detected" }, expected: true },
					{ context: { output: "clear sky" }, expected: false },
				],
			});
			expect(created.ok).toBe(true);
			let store = loadHeuristicStore(root);
			let rules = [...store.rules];
			expect(matchRules(rules, { output: "nebula", tool: "Bash" })).toBeUndefined();
			expect(matchRules(rules, { output: "nebula", tool: "Bash" }, { includeShadow: true })?.id).toBe("shadow.nebula");
			expect(
				matchRules(rules, { output: "nebula", tool: "Read" }, { includeShadow: true, tool: "Read" }),
			).toBeUndefined();
			const trace = explainRuleMatch(rules, { output: "nebula" }, { includeShadow: true, tool: "Read" });
			expect(trace.matched).toBeUndefined();
			expect(trace.traces[0]).toMatchObject({
				ruleId: "shadow.nebula",
				status: "shadow",
				inScope: false,
				conditionMatched: true,
				selected: false,
			});
			const activated = setRuleStatus(root, "shadow.nebula", "active");
			expect(activated.ok).toBe(true);
			store = loadHeuristicStore(root);
			rules = [...store.rules];
			expect(matchRules(rules, { output: "nebula", tool: "Bash" })?.id).toBe("shadow.nebula");
			expect(matchRules(rules, { output: "nebula", tool: "Read" })).toBeUndefined();
			expect(matchRules(rules, { output: "nebula" }, { tool: "Bash" })?.id).toBe("shadow.nebula");
			const retired = setRuleStatus(root, "shadow.nebula", "retired");
			expect(retired.ok).toBe(true);
			rules = loadHeuristicStore(root).rules;
			expect(matchRules(rules, { output: "nebula", tool: "Bash" })).toBeUndefined();
			expect(matchRules(rules, { output: "nebula", tool: "Bash" }, { includeRetired: true })?.id).toBe("shadow.nebula");
			const retiredTrace = explainRuleMatch(rules, { output: "nebula", tool: "Bash" }, { includeRetired: true });
			expect(retiredTrace.traces[0]?.status).toBe("retired");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("activation requires evidence and outcomes can demote drift or promote earned shadows", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-p1-drift-"));
		try {
			const base = {
				kind: "error" as const,
				action: { type: "probe" },
				confidence: 0.9,
				cases: [
					{ context: { output: "quasar" }, expected: true },
					{ context: { output: "empty" }, expected: false },
				],
			};
			expect(
				addLearnedRule(root, {
					...base,
					id: "weak.shadow",
					when: { kind: "includes", field: "output", value: "quasar" },
					evidence: 1,
					status: "shadow",
				}).ok,
			).toBe(true);
			const denied = setRuleStatus(root, "weak.shadow", "active");
			expect(denied.ok).toBe(false);
			expect(denied.reason).toContain("evidence");
			expect(setRuleStatus(root, "missing.rule", "active").ok).toBe(false);

			expect(
				addLearnedRule(root, {
					...base,
					id: "drift.rule",
					when: { kind: "includes", field: "output", value: "quasar" },
					evidence: 5,
					status: "active",
				}).ok,
			).toBe(true);
			expect(recordRuleOutcome(root, "drift.rule", "failure").demoted).toBe(false);
			expect(recordRuleOutcome(root, "drift.rule", "failure").demoted).toBe(false);
			const third = recordRuleOutcome(root, "drift.rule", "failure");
			expect(third.demoted).toBe(true);
			expect(third.rule?.status).toBe("shadow");
			expect(matchRules(loadHeuristicStore(root).rules, { output: "quasar" })).toBeUndefined();

			expect(
				addLearnedRule(root, {
					...base,
					id: "earned.shadow",
					when: { kind: "includes", field: "output", value: "quasar" },
					evidence: 5,
					status: "shadow",
				}).ok,
			).toBe(true);
			let promoted = false;
			for (let i = 0; i < 5; i++) {
				const outcome = recordRuleOutcome(root, "earned.shadow", "success", 1000 + i);
				if (i < 4) expect(outcome.promoted).toBe(false);
				promoted = outcome.promoted === true;
			}
			expect(promoted).toBe(true);
			expect(loadHeuristicStore(root).rules.find((rule) => rule.id === "earned.shadow")?.status).toBe("active");
			expect(matchRules(loadHeuristicStore(root).rules, { output: "quasar" })?.id).toBe("earned.shadow");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rule index agrees with direct matching across statuses and scopes", () => {
		const rules: HeuristicRule[] = [
			{
				id: "index.active",
				kind: "error",
				when: { kind: "includes", field: "output", value: "nova" },
				action: { type: "a" },
				confidence: 0.9,
				evidence: 5,
				createdAt: 1,
				status: "active",
			},
			{
				id: "index.shadow",
				kind: "error",
				when: { kind: "includes", field: "output", value: "nova" },
				action: { type: "b" },
				confidence: 0.99,
				evidence: 5,
				createdAt: 1,
				status: "shadow",
			},
			{
				id: "index.retired",
				kind: "error",
				when: { kind: "includes", field: "output", value: "nova" },
				action: { type: "c" },
				confidence: 1,
				evidence: 5,
				createdAt: 1,
				status: "retired",
			},
		];
		const index = buildRuleIndex(rules);
		expect(index.active.map((rule) => rule.id)).toEqual(["index.active"]);
		expect(index.shadow.map((rule) => rule.id)).toEqual(["index.shadow"]);
		expect(index.retired.map((rule) => rule.id)).toEqual(["index.retired"]);
		for (const options of [
			{},
			{ includeShadow: true },
			{ includeShadow: true, includeRetired: true },
			{ kind: "command" as const },
		]) {
			expect(matchIndexedRule(index, { output: "nova" }, options)?.id).toBe(
				matchRules(rules, { output: "nova" }, options)?.id,
			);
		}
		expect(matchIndexedRule(index, { output: "nova" }, { includeShadow: true })?.id).toBe("index.shadow");
		expect(matchIndexedRule(index, { output: "nova" }, { includeShadow: true, includeRetired: true })?.id).toBe(
			"index.retired",
		);
	});

	test("compiled modules enforce status and scope like the runtime matcher", async () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-p1-compile-"));
		try {
			addLearnedRule(root, {
				id: "shadow.compiled",
				kind: "error",
				when: { kind: "includes", field: "output", value: "nebula" },
				action: { type: "probe" },
				confidence: 0.9,
				evidence: 4,
				status: "shadow",
				scope: { tools: ["Bash"] },
				cases: [
					{ context: { output: "nebula" }, expected: true },
					{ context: { output: "clear" }, expected: false },
				],
			});
			const compiled = compileHeuristicModule(root);
			const mod = await import(pathToFileURL(compiled.sourcePath).href);
			expect(mod.matchRule({ output: "nebula", tool: "Bash" })).toBeUndefined();
			expect(mod.matchRule({ output: "nebula", tool: "Read" }, { includeShadow: true, tool: "Read" })).toBeUndefined();
			expect(mod.matchRule({ output: "nebula" }, { includeShadow: true, tool: "Bash" })?.id).toBe("shadow.compiled");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("rule replay and ablation", () => {
	test("replay splits dev and sealed cases deterministically and reports per-rule impact", () => {
		const rules: HeuristicRule[] = [
			{
				id: "r.high",
				kind: "error",
				when: { kind: "includes", field: "output", value: "alpha" },
				action: { type: "act-a" },
				confidence: 0.95,
				evidence: 10,
				createdAt: 1,
			},
			{
				id: "r.low",
				kind: "error",
				when: { kind: "includes", field: "output", value: "beta" },
				action: { type: "act-b" },
				confidence: 0.9,
				evidence: 10,
				createdAt: 1,
			},
			{
				id: "r.fallback",
				kind: "error",
				when: { kind: "truthy", field: "output" },
				action: { type: "act-f" },
				confidence: 0.8,
				evidence: 10,
				createdAt: 1,
			},
		];
		const cases = [
			{
				id: "c1",
				context: { output: "alpha" },
				expectedMatch: true,
				expectedRuleId: "r.high",
				expectedAction: "act-a",
			},
			{ id: "c2", context: { output: "beta" }, expectedMatch: true, expectedRuleId: "r.low", expectedAction: "act-b" },
			{
				id: "c3",
				context: { output: "gamma" },
				expectedMatch: true,
				expectedRuleId: "r.fallback",
				expectedAction: "act-f",
			},
			{ id: "c4", context: { output: "" }, expectedMatch: false },
		];
		const report = replayRuleSuite(rules, cases, { seed: "p1-seed", sealedShare: 0.5 });
		expect(report.baseline).toMatchObject({ total: 4, passed: 4, accuracy: 1, failed: [] });
		expect(report.dev.total + report.sealed.total).toBe(4);
		expect(report.dev.passed).toBe(report.dev.total);
		expect(report.sealed.passed).toBe(report.sealed.total);
		const again = replayRuleSuite(rules, cases, { seed: "p1-seed", sealedShare: 0.5 });
		expect(again.dev).toEqual(report.dev);
		expect(again.sealed).toEqual(report.sealed);
		const byId = Object.fromEntries(report.ablations.map((entry) => [entry.ruleId, entry]));
		expect(byId["r.high"]?.uniqueHits).toBe(1);
		expect(byId["r.high"]?.brokenCases).toEqual(["c1"]);
		expect(byId["r.low"]?.brokenCases).toEqual(["c2"]);
		expect(byId["r.fallback"]?.brokenCases).toEqual(["c3"]);
		expect(byId["r.fallback"]?.hits).toBe(1);
		expect(formatRuleReplay(report)).toContain("baseline 4/4");
		expect(replayRuleSuite(rules, []).baseline.accuracy).toBe(1);
	});
});

describe("playbook retrieval ranking and preference v2", () => {
	test("relevant preferences rank first, Chinese queries match, and recency breaks parameter ties", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p1-rank-"));
		try {
			const now = 1_800_000_000_000;
			const data = loadDevLearning(home);
			data.prefs.tests = { text: "Always run tests before committing", count: 2, lastSeen: now };
			data.prefs.deploy = { text: "Never touch deployment secrets", count: 2, lastSeen: now };
			data.prefs.zh = { text: "以后修复测试必须先用中文写说明", count: 1, lastSeen: now };
			data.params.packageManager = {
				npm: { count: 10, lastSeen: now - 120 * 24 * 60 * 60 * 1000 },
				bun: { count: 4, lastSeen: now },
			};
			saveDevLearning(data, home);
			const plan = buildDevPlaybookPlan("v0", "how do I run tests", { home, now });
			expect(plan.items?.[0]?.line).toContain("Always run tests before committing");
			expect(plan.text).toContain("param packageManager: bun (4x)");
			const zhPlan = buildDevPlaybookPlan("v0", "修复测试", { home, now });
			expect(zhPlan.text).toContain("以后修复测试必须先用中文写说明");
			const ranked = rankParamValues(data.params.packageManager ?? {}, now);
			expect(ranked.map((entry) => entry.value)).toEqual(["bun", "npm"]);
			const tight = buildDevPlaybookPlan("v0", "how do I run tests", { home, now, budgetChars: 70 });
			expect(tight.text.length).toBeLessThanOrEqual(70);
			expect(tight.items?.length).toBeGreaterThan(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("near-duplicate preferences merge instead of multiplying entries", () => {
		const data = loadDevLearning(mkdtempSync(join(tmpdir(), "lbb-p1-pref-")));
		extractPromptPrefs(data, "Always run tests before committing.", 1000);
		extractPromptPrefs(data, "Always run tests before committing now.", 2000);
		expect(Object.keys(data.prefs)).toHaveLength(1);
		const pref = Object.values(data.prefs)[0];
		expect(pref?.count).toBe(2);
		expect(pref?.lastSeen).toBe(2000);
		expect(pref?.text).toContain("now");
	});

	test("episode replay computes logged reward, best fixed arm, regret and dev/sealed drift", () => {
		const data = loadDevLearning(mkdtempSync(join(tmpdir(), "lbb-p1-replay-")));
		const make = (id: string, arm: string, ok: boolean) => ({
			id,
			at: "2026-01-01T00:00:00.000Z",
			agent: "v0",
			prompt: "p",
			report: "r",
			reason: "completed",
			signals: [],
			arm,
			ok,
		});
		data.episodes = [
			make("e1", "minimal", true),
			make("e2", "minimal", false),
			make("e3", "explore", true),
			make("e4", "explore", true),
			make("e5", "explore", true),
		];
		const report = replayDevEpisodes(data);
		expect(report.outcomeEpisodes).toBe(5);
		expect(report.loggedReward).toBe(4);
		expect(report.bestFixedArm).toBe("explore");
		expect(report.bestFixedReward).toBeCloseTo(5, 6);
		expect(report.regret).toBeCloseTo(1, 6);
		expect(report.dev).toMatchObject({ episodes: 3, reward: 2 });
		expect(report.sealed).toMatchObject({ episodes: 2, reward: 2, rate: 1 });
		expect(report.drift).toBeCloseTo(1 / 3, 6);
		expect(formatDevReplay(report)).toContain("regret: 1.00");
		expect(formatDevReplay(replayDevEpisodes(loadDevLearning(mkdtempSync(join(tmpdir(), "lbb-p1-empty-")))))).toContain(
			"No episodes",
		);
	});

	test("episode arm and outcome round-trip through storage and recording", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p1-ep-"));
		try {
			const recorded = recordDevRun({
				home,
				agent: "v0",
				prompt: "fix the failing parser test",
				report: "fixed and verified",
				reason: "completed",
				signals: ["Bash: ok"],
			});
			expect(recorded.recorded).toBe(true);
			const saved = loadDevLearning(home);
			expect(saved.episodes).toHaveLength(1);
			expect(saved.episodes[0]?.arm).toBe(recorded.arm);
			expect(saved.episodes[0]?.ok).toBe(true);
			const data = saved;
			data.episodes.push({
				id: "bad-arm",
				at: "",
				agent: "",
				prompt: "",
				report: "",
				reason: "",
				signals: [],
				arm: "bogus",
				ok: true,
			});
			saveDevLearning(data, home);
			const reloaded = loadDevLearning(home);
			expect(reloaded.episodes.find((episode) => episode.id === "bad-arm")?.arm).toBeUndefined();
			expect(reloaded.episodes.find((episode) => episode.id === "bad-arm")?.ok).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("doctor self checks", () => {
	test("doctor reports gate, store, rules and playbook health", () => {
		process.env.LBB_DEV = "1";
		clearDevSeatCache();
		const home = mkdtempSync(join(tmpdir(), "lbb-p1-doc-"));
		try {
			recordDevRun({
				home,
				agent: "v0",
				prompt: "fix parser",
				report: "done",
				reason: "completed",
				signals: ["Bash: ok"],
			});
			const report = runDevDoctor(home, { now: Date.now() });
			const byName = Object.fromEntries(report.checks.map((check) => [check.name, check]));
			expect(byName.gate?.status).toBe("ok");
			expect(byName.store?.status).toBe("ok");
			expect(byName.rules?.status).toBe("ok");
			expect(byName.playbook?.status).toBe("ok");
			expect(byName.replay?.status).toBe("ok");
			expect(formatDevDoctor(report)).toContain("dev doctor:");
			const root = devLearningRoot(home);
			mkdirSync(root, { recursive: true });
			writeFileSync(
				join(root, "heuristics.json"),
				JSON.stringify({
					version: 2,
					rules: [
						{
							id: "bad.active",
							kind: "error",
							when: { kind: "truthy", field: "output" },
							action: { type: "noop" },
							confidence: 0.99,
							evidence: 10,
							createdAt: 1,
							cases: [
								{ context: { output: "x" }, expected: true },
								{ context: { output: "" }, expected: false },
							],
						},
					],
					regressionCases: [],
				}),
				"utf8",
			);
			const broken = runDevDoctor(home, { now: Date.now() });
			expect(broken.ok).toBe(false);
			expect(broken.checks.find((check) => check.name === "rules")?.status).toBe("fail");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("doctor fails when the gate is off", () => {
		delete process.env.LBB_DEV;
		clearDevSeatCache();
		const home = mkdtempSync(join(tmpdir(), "lbb-p1-doc-off-"));
		try {
			const report = runDevDoctor(home);
			expect(report.ok).toBe(false);
			expect(report.checks.find((check) => check.name === "gate")?.status).toBe("fail");
			expect(report.checks.find((check) => check.name === "seats")?.status).toBe("fail");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
