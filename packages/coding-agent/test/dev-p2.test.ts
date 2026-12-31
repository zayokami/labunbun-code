import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDevDoctor, runDevDoctor } from "../src/dev-doctor.ts";
import {
	emptyFtrlClassifier,
	emptyFtrlModel,
	ftrlClassify,
	ftrlFeatures,
	ftrlModelStats,
	ftrlPredict,
	ftrlTrain,
	ftrlUpdate,
	normalizeFtrlClassifier,
} from "../src/dev-ftrl.ts";
import {
	addLearnedRule,
	evaluateCondition,
	loadHeuristicStore,
	matchRules,
	recordRuleOutcome,
	setRuleStatus,
	validateCondition,
} from "../src/dev-heuristics.ts";
import {
	buildDevPlaybookPlan,
	classifyDevTextFtrl,
	clearDevLearning,
	devFtrlSummary,
	devLearningRoot,
	loadDevLearning,
	recordDevRun,
	recordDevUserMessage,
	saveDevLearning,
} from "../src/dev-learning.ts";
import {
	checkSqliteIntegrity,
	querySqliteEpisodes,
	sqliteRuleOutcomeStats,
	sqliteStoreExists,
	sqliteStorePath,
	sqliteStoreStats,
} from "../src/dev-store.ts";
import {
	extractTreeRules,
	formatDecisionTree,
	mineTreeRulesFromEpisodes,
	predictDecisionTree,
	trainDecisionTree,
} from "../src/dev-tree.ts";

const originalDev = process.env.LBB_DEV;

afterEach(() => {
	if (originalDev === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = originalDev;
});

describe("FTRL online linear models", () => {
	test("binary FTRL learns separable features and ignores unseen ones", () => {
		const model = emptyFtrlModel({ alpha: 1, beta: 1, l1: 0, l2: 0 });
		const good = ftrlFeatures("good alpha signal");
		const bad = ftrlFeatures("bad beta noise");
		expect(good).toContain("~bias");
		for (let i = 0; i < 40; i++) {
			ftrlUpdate(model, good, 1);
			ftrlUpdate(model, bad, 0);
		}
		expect(model.updates).toBe(80);
		expect(ftrlPredict(model, good)).toBeGreaterThan(0.8);
		expect(ftrlPredict(model, bad)).toBeLessThan(0.2);
		expect(ftrlPredict(model, ftrlFeatures("unseen tokens here"))).toBeGreaterThan(0.1);
		expect(ftrlPredict(model, ftrlFeatures("unseen tokens here"))).toBeLessThan(0.9);
	});

	test("multiclass FTRL classifies, abstains and survives corrupt serialization", () => {
		const model = emptyFtrlClassifier();
		const rows: Array<[string, string]> = [
			["correction", "don't use npm use bun instead"],
			["request", "run the complete test suite now"],
			["question", "why does the build fail with an error"],
		];
		for (let i = 0; i < 12; i++) {
			for (const [category, text] of rows) ftrlTrain(model, category, text);
		}
		expect(model.docs).toBe(36);
		const result = ftrlClassify(model, "don't use npm use bun instead");
		expect(result.category).toBe("correction");
		expect(result.confidence).toBeGreaterThan(0.4);
		expect(ftrlClassify(model, "zzzz qqqq").category).toBe("other");
		expect(ftrlClassify(model, "zzzz qqqq").confidence).toBe(0);
		expect(ftrlClassify(emptyFtrlClassifier(), "anything").confidence).toBe(0);
		const single = emptyFtrlClassifier();
		for (let i = 0; i < 5; i++) ftrlTrain(single, "request", "run the test suite");
		const singleResult = ftrlClassify(single, "run the test suite");
		expect(singleResult.category).toBe("request");
		expect(singleResult.confidence).toBeLessThanOrEqual(0.75);
		const normalized = normalizeFtrlClassifier({
			docs: 3,
			models: {
				bad: null,
				ok: {
					version: 1,
					updates: 2,
					alpha: 0.5,
					beta: 1,
					l1: 0.02,
					l2: 0.1,
					weights: { a: { z: 1, n: 1 }, broken: { z: "x", n: 2 }, negative: { z: 1, n: -1 } },
				},
			},
		});
		expect(Object.keys(normalized.models)).toEqual(["ok"]);
		expect(Object.keys(normalized.models.ok?.weights ?? {})).toEqual(["a"]);
		expect(ftrlModelStats(normalized)).toEqual({ docs: 3, categories: 1, weights: 1 });
	});
});

describe("FTRL integration with the learning store", () => {
	test("recording user messages trains the persisted linear classifier alongside naive Bayes", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p2-ftrl-"));
		try {
			for (let i = 0; i < 5; i++) {
				recordDevUserMessage(home, "不要用 npm，改成 bun");
				recordDevUserMessage(home, "请运行测试");
				recordDevUserMessage(home, "为什么会报错？");
			}
			const loaded = loadDevLearning(home);
			expect(loaded.ftrl.docs).toBe(15);
			expect(loaded.ftrl.models.correction?.updates).toBeGreaterThan(0);
			expect(existsSync(join(devLearningRoot(home), "ftrl.json"))).toBe(true);
			const predicted = classifyDevTextFtrl(home, "不要用 npm，改成 bun");
			expect(predicted.category).toBe("correction");
			expect(predicted.confidence).toBeGreaterThan(0.3);
			expect(devFtrlSummary(home)).toContain("ftrl docs=15");
			clearDevLearning(home);
			expect(loadDevLearning(home).ftrl.docs).toBe(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("SQLite learning mirror", () => {
	test("saving learning data mirrors tables, supports filtered search and keeps rule outcomes", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p2-sqlite-"));
		try {
			const root = devLearningRoot(home);
			recordDevRun({
				home,
				agent: "v0",
				prompt: "100% parser coverage fix",
				report: "parser fixed",
				reason: "completed",
				signals: ["Bash: ok"],
			});
			recordDevUserMessage(home, "以后都用 bun，不要用 npm。");
			expect(loadDevLearning(home).episodes).toHaveLength(1);
			expect(sqliteStoreExists(root)).toBe(true);
			expect(existsSync(sqliteStorePath(root))).toBe(true);
			const stats = sqliteStoreStats(root);
			expect(stats).toMatchObject({
				exists: true,
				schemaVersion: 1,
				episodes: 1,
				prefs: 1,
			});
			expect(stats.params).toBeGreaterThan(0);
			expect(stats.bandit).toBeGreaterThan(0);
			expect(checkSqliteIntegrity(root).ok).toBe(true);
			expect(querySqliteEpisodes(root, { agent: "v0", ok: true, search: "parser" })).toHaveLength(1);
			expect(querySqliteEpisodes(root, { search: "100%" })).toHaveLength(1);
			expect(querySqliteEpisodes(root, { search: "nomatch-zzz" })).toHaveLength(0);
			expect(querySqliteEpisodes(root, { ok: false })).toHaveLength(0);
			expect(querySqliteEpisodes(root, { limit: 1 })[0]?.prompt).toContain("parser");

			expect(
				addLearnedRule(root, {
					id: "sqlite.rule",
					kind: "error",
					when: { kind: "includes", field: "output", value: "quasar" },
					action: { type: "probe" },
					confidence: 0.9,
					evidence: 5,
					cases: [
						{ context: { output: "quasar" }, expected: true },
						{ context: { output: "empty" }, expected: false },
					],
				}).ok,
			).toBe(true);
			recordRuleOutcome(root, "sqlite.rule", "failure", 100);
			recordRuleOutcome(root, "sqlite.rule", "success", 200);
			recordRuleOutcome(root, "sqlite.rule", "failure", 300);
			expect(sqliteRuleOutcomeStats(root)["sqlite.rule"]).toEqual({ successes: 1, failures: 2 });
			saveDevLearning(loadDevLearning(home), home);
			expect(sqliteRuleOutcomeStats(root)["sqlite.rule"]).toEqual({ successes: 1, failures: 2 });

			const report = runDevDoctor(home, { now: Date.now() });
			const byName = Object.fromEntries(report.checks.map((check) => [check.name, check]));
			expect(byName.sqlite?.status).toBe("ok");
			expect(byName.sqlite?.detail).toContain("episodes=1");
			expect(byName.ftrl?.status).toBe("ok");
			expect(formatDevDoctor(report)).toContain("[ok] sqlite");

			clearDevLearning(home);
			expect(sqliteStoreExists(root)).toBe(false);
			expect(sqliteStoreStats(root).exists).toBe(false);
			expect(querySqliteEpisodes(root)).toEqual([]);
			expect(checkSqliteIntegrity(root).ok).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("playbook loading skips episode and model files", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p2-lazy-"));
		try {
			const root = devLearningRoot(home);
			mkdirSync(root, { recursive: true });
			writeFileSync(join(root, "episodes.json"), "{broken", "utf8");
			writeFileSync(join(root, "classifier.json"), "{broken", "utf8");
			writeFileSync(join(root, "ftrl.json"), "{broken", "utf8");
			writeFileSync(
				join(root, "prefs.json"),
				JSON.stringify({ p1: { text: "Always use bun", count: 2, lastSeen: Date.now() } }),
				"utf8",
			);
			const plan = buildDevPlaybookPlan("v0", "use bun", { home });
			expect(plan.text).toContain("Always use bun");
			expect(existsSync(join(root, "episodes.json"))).toBe(true);
			expect(existsSync(join(root, "classifier.json"))).toBe(true);
			expect(existsSync(join(root, "ftrl.json"))).toBe(true);
			expect(existsSync(join(root, "episodes.json.corrupt-1"))).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a corrupt SQLite mirror fails integrity checks without crashing doctor", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-p2-sqlite-bad-"));
		try {
			const root = devLearningRoot(home);
			mkdirSync(root, { recursive: true });
			writeFileSync(sqliteStorePath(root), "this is not a sqlite database", "utf8");
			const integrity = checkSqliteIntegrity(root);
			expect(integrity.ok).toBe(false);
			expect(sqliteStoreStats(root)).toMatchObject({ exists: true, episodes: 0 });
			const report = runDevDoctor(home);
			expect(report.checks.find((check) => check.name === "sqlite")?.status).toBe("fail");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("shallow decision tree mining", () => {
	test("categorical and numeric splits train, predict and convert into valid rule conditions", () => {
		const categorical = Array.from({ length: 10 }, (_, index) => ({
			features: { agent: index < 5 ? "v0" : "v1" },
			label: index < 5 ? "ok" : "fail",
		}));
		const tree = trainDecisionTree(categorical, { minSamples: 4 });
		expect(tree.kind).toBe("split");
		if (tree.kind !== "split") throw new Error("expected split");
		expect(tree.feature).toBe("agent");
		expect(tree.operator).toBe("eq");
		expect(predictDecisionTree(tree, { agent: "v0" })).toBe("ok");
		expect(predictDecisionTree(tree, { agent: "v1" })).toBe("fail");
		expect(predictDecisionTree(tree, {})).toBeDefined();
		expect(formatDecisionTree(tree)).toContain("agent");
		const rules = extractTreeRules(tree, categorical, { minEvidence: 5, minPurity: 0.8 });
		expect(rules).toHaveLength(2);
		const okRule = rules.find((rule) => rule.action.value === "ok");
		if (!okRule) throw new Error("missing ok rule");
		expect(validateCondition(okRule.when)).toBeUndefined();
		expect(evaluateCondition(okRule.when, { agent: "v0" })).toBe(true);
		expect(evaluateCondition(okRule.when, { agent: "v1" })).toBe(false);
		for (const item of okRule.cases) expect(evaluateCondition(okRule.when, item.context)).toBe(item.expected);

		const numeric = [1, 2, 3, 4, 5].flatMap((score) =>
			[0, 1, 2].map(() => ({ features: { score }, label: score <= 3 ? "low" : "high" })),
		);
		const numericTree = trainDecisionTree(numeric, { minSamples: 4 });
		expect(numericTree.kind).toBe("split");
		if (numericTree.kind !== "split") throw new Error("expected split");
		expect(numericTree.operator).toBe("lte");
		expect(numericTree.value).toBe(3.5);
		expect(predictDecisionTree(numericTree, { score: 2 })).toBe("low");
		expect(predictDecisionTree(numericTree, { score: 5 })).toBe("high");
		const numericRules = extractTreeRules(numericTree, numeric, { minEvidence: 5 });
		expect(numericRules.length).toBe(2);
		for (const rule of numericRules) {
			expect(validateCondition(rule.when)).toBeUndefined();
			for (const item of rule.cases) expect(evaluateCondition(rule.when, item.context)).toBe(item.expected);
		}
		expect(trainDecisionTree(categorical, { maxDepth: 0 }).kind).toBe("leaf");
		expect(trainDecisionTree([]).kind).toBe("leaf");
	});

	test("episode outcomes mine into shadow rules that can be activated through the lifecycle", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-p2-tree-"));
		try {
			const episodes = Array.from({ length: 12 }, (_, index) => ({
				id: `e${index}`,
				agent: index < 6 ? "v0" : "v1",
				prompt: "fix the parser",
				report: "done",
				signals: [],
				arm: "minimal",
				ok: index < 6,
			}));
			const mined = mineTreeRulesFromEpisodes(episodes, { minEvidence: 5, minPurity: 0.8 });
			expect(mined.samples).toHaveLength(12);
			expect(mined.tree.kind).toBe("split");
			expect(mined.rules).toHaveLength(2);
			const okRule = mined.rules.find((rule) => rule.action.value === "ok");
			if (!okRule) throw new Error("missing mined ok rule");
			expect(okRule.status).toBe("shadow");
			expect(evaluateCondition(okRule.when, { agent: "v0" })).toBe(true);
			expect(evaluateCondition(okRule.when, { agent: "v1" })).toBe(false);
			const added = addLearnedRule(root, okRule);
			expect(added.ok).toBe(true);
			expect(matchRules(loadHeuristicStore(root).rules, { agent: "v0" })).toBeUndefined();
			const activated = setRuleStatus(root, okRule.id, "active");
			expect(activated.ok).toBe(true);
			expect(matchRules(loadHeuristicStore(root).rules, { agent: "v0" })?.id).toBe(okRule.id);
			expect(matchRules(loadHeuristicStore(root).rules, { agent: "v1" })).toBeUndefined();
			const tooFew = mineTreeRulesFromEpisodes(episodes.slice(0, 3), { minEvidence: 5 });
			expect(tooFew.rules).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
