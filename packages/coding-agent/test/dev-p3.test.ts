import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnyTool } from "@labunbun/agent";
import { addLearnedRule, loadHeuristicStore, matchRules } from "../src/dev-heuristics.ts";
import { wrapIntentTools } from "../src/dev-intent.ts";
import {
	armForContext,
	devLearningRoot,
	formatDevReplay,
	loadDevLearning,
	observeStrategyOutcome,
	recordDevRun,
	recordDevUserMessage,
	repairDevSqliteMirror,
	replayDevEpisodes,
	saveDevLearning,
	selectStrategy,
} from "../src/dev-learning.ts";
import { checkSqliteIntegrity, sqliteRuleOutcomeStats, sqliteStorePath, sqliteStoreStats } from "../src/dev-store.ts";
import { ingestTreeRules } from "../src/dev-tree.ts";

const originalDev = process.env.LBB_DEV;

afterEach(() => {
	if (originalDev === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = originalDev;
});

function fakeBash(output: string): AnyTool {
	return {
		name: "Bash",
		call: async () => ({ content: [{ type: "text", text: output }], isError: true }),
	} as unknown as AnyTool;
}

function resultText(result: { content: Array<{ type?: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("runtime rule feedback loop", () => {
	test("active learned rules advise on errors, apply fixes and record outcomes", async () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p3-runtime-home-"));
		const ws = mkdtempSync(join(tmpdir(), "lbb-p3-runtime-ws-"));
		try {
			const root = devLearningRoot(home);
			writeFileSync(join(ws, "custombad.json"), '{"a": 1,}', "utf8");
			expect(
				addLearnedRule(root, {
					id: "runtime.pitfall",
					kind: "error",
					when: { kind: "includes", field: "output", value: "quasar" },
					action: { type: "check-pitfall", value: "quasar trap" },
					confidence: 0.9,
					evidence: 5,
					status: "active",
					cases: [
						{ context: { output: "quasar failed" }, expected: true },
						{ context: { output: "all clear" }, expected: false },
					],
				}).ok,
			).toBe(true);
			expect(
				addLearnedRule(root, {
					id: "runtime.jsonfix",
					kind: "error",
					when: { kind: "includes", field: "output", value: "custombad.json" },
					action: { type: "fix-json-trailing-comma" },
					confidence: 0.99,
					evidence: 5,
					status: "active",
					cases: [
						{ context: { output: "JSONParseError: trailing comma in custombad.json" }, expected: true },
						{ context: { output: "clean output" }, expected: false },
					],
				}).ok,
			).toBe(true);
			expect(
				addLearnedRule(root, {
					id: "runtime.missingfix",
					kind: "error",
					when: { kind: "includes", field: "output", value: "missingfix.json" },
					action: { type: "fix-json-trailing-comma" },
					confidence: 0.99,
					evidence: 5,
					status: "active",
					cases: [
						{ context: { output: "JSONParseError: trailing comma in missingfix.json" }, expected: true },
						{ context: { output: "clean output" }, expected: false },
					],
				}).ok,
			).toBe(true);
			expect(
				addLearnedRule(root, {
					id: "runtime.shadow",
					kind: "error",
					when: { kind: "includes", field: "output", value: "nadir" },
					action: { type: "predict-outcome", value: "fail" },
					confidence: 0.9,
					evidence: 5,
					status: "shadow",
					cases: [
						{ context: { output: "nadir failure" }, expected: true },
						{ context: { output: "sunny" }, expected: false },
					],
				}).ok,
			).toBe(true);

			const adviceTool = wrapIntentTools([fakeBash("quasar failed")], {
				cwd: ws,
				allowWrite: () => true,
				root,
				agent: "v0",
			})[0];
			if (!adviceTool) throw new Error("missing wrapped tool");
			const advice = await adviceTool.call({ command: "run" }, {} as never);
			expect(resultText(advice)).toContain("runtime.pitfall");
			expect(resultText(advice)).toContain("known pitfall");
			expect(resultText(advice)).toContain("quasar trap");
			let store = loadHeuristicStore(root);
			expect(store.rules.find((rule) => rule.id === "runtime.pitfall")).toMatchObject({
				successes: 1,
				failures: 0,
			});
			expect(store.rules.find((rule) => rule.id === "runtime.pitfall")?.evidence).toBeGreaterThanOrEqual(6);

			const fixTool = wrapIntentTools([fakeBash("JSONParseError: trailing comma in custombad.json")], {
				cwd: ws,
				allowWrite: () => true,
				root,
				agent: "v0",
			})[0];
			if (!fixTool) throw new Error("missing wrapped tool");
			const fixed = await fixTool.call({ command: "bun broken" }, {} as never);
			expect(resultText(fixed)).toContain("removed trailing JSON comma");
			expect(JSON.parse(readFileSync(join(ws, "custombad.json"), "utf8"))).toEqual({ a: 1 });
			store = loadHeuristicStore(root);
			expect(store.rules.find((rule) => rule.id === "runtime.jsonfix")?.successes).toBe(1);
			expect(store.rules.find((rule) => rule.id === "runtime.jsonfix")?.failures).toBe(0);

			const failTool = wrapIntentTools([fakeBash("JSONParseError: trailing comma in missingfix.json")], {
				cwd: ws,
				allowWrite: () => true,
				root,
				agent: "v0",
			})[0];
			if (!failTool) throw new Error("missing wrapped tool");
			await failTool.call({ command: "bun broken" }, {} as never);
			store = loadHeuristicStore(root);
			expect(store.rules.find((rule) => rule.id === "runtime.missingfix")?.failures).toBe(1);

			const shadowTool = wrapIntentTools([fakeBash("nadir failure")], {
				cwd: ws,
				allowWrite: () => true,
				root,
				agent: "v0",
			})[0];
			if (!shadowTool) throw new Error("missing wrapped tool");
			const shadowResult = await shadowTool.call({ command: "run" }, {} as never);
			expect(resultText(shadowResult)).not.toContain("runtime.shadow");
			store = loadHeuristicStore(root);
			expect(store.rules.find((rule) => rule.id === "runtime.shadow")).toMatchObject({
				status: "shadow",
				successes: 1,
			});
			expect(matchRules(store.rules, { output: "nadir" })).toBeUndefined();
			expect(matchRules(store.rules, { output: "nadir" }, { includeShadow: true })?.id).toBe("runtime.shadow");
			const stats = sqliteRuleOutcomeStats(root);
			expect(stats["runtime.jsonfix"]).toEqual({ successes: 1, failures: 0 });
			expect(stats["runtime.shadow"]).toEqual({ successes: 1, failures: 0 });
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(ws, { recursive: true, force: true });
		}
	});
});

describe("FTRL strategy selection", () => {
	test("per-arm FTRL predictions bias strategy selection and persist", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-p3-arms-"));
		try {
			const data = loadDevLearning(home);
			const prompt = "deploy the service carefully";
			const ctx = armForContext(prompt);
			data.bandit[ctx] = {
				minimal: { alpha: 2, beta: 2 },
				explore: { alpha: 2, beta: 2 },
				plan: { alpha: 2, beta: 2 },
				"test-first": { alpha: 2, beta: 2 },
				"verify-loop": { alpha: 2, beta: 2 },
			};
			for (let i = 0; i < 10; i++) {
				observeStrategyOutcome(data, prompt, "explore", true);
				observeStrategyOutcome(data, prompt, "minimal", false);
				observeStrategyOutcome(data, prompt, "plan", false);
				observeStrategyOutcome(data, prompt, "test-first", false);
				observeStrategyOutcome(data, prompt, "verify-loop", false);
			}
			expect(data.armFtrl.explore?.updates).toBe(10);
			const counts: Record<string, number> = {};
			for (let i = 0; i < 200; i++) {
				const arm = selectStrategy(data, prompt, `p3-seed-${i}`);
				counts[arm] = (counts[arm] ?? 0) + 1;
			}
			expect(counts.explore ?? 0).toBeGreaterThan(110);
			expect(counts.explore ?? 0).toBeGreaterThan((counts.minimal ?? 0) * 3);
			saveDevLearning(data, home);
			const reloaded = loadDevLearning(home);
			expect(reloaded.armFtrl.explore?.updates).toBe(10);
			expect(reloaded.armFtrl.minimal?.updates).toBe(10);
			expect(existsSync(join(devLearningRoot(home), "arm-ftrl.json"))).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("recording a run trains the selected arm model", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p3-arm-run-"));
		try {
			const recorded = recordDevRun({
				home,
				agent: "v0",
				prompt: "fix the parser",
				report: "done",
				reason: "completed",
				signals: ["Bash: ok"],
				durationMs: 120,
				tokens: 340,
			});
			if (!recorded.arm) throw new Error("missing selected arm");
			const saved = loadDevLearning(home);
			expect(saved.armFtrl[recorded.arm]?.updates).toBe(1);
			expect(saved.episodes[0]?.arm).toBe(recorded.arm);
			expect(saved.episodes[0]?.durationMs).toBe(120);
			expect(saved.episodes[0]?.tokens).toBe(340);
			const replay = replayDevEpisodes(saved);
			expect(replay.totalDurationMs).toBe(120);
			expect(replay.totalTokens).toBe(340);
			expect(formatDevReplay(replay)).toContain("metrics: avg 120.0ms/episode");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("automatic rule lifecycle and storage recovery", () => {
	test("ingested tree rules return shadow rules whose feedback promotes them after earned successes", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p3-tree-"));
		try {
			const root = devLearningRoot(home);
			const episodes = Array.from({ length: 12 }, (_, index) => ({
				id: `e${index}`,
				agent: index < 6 ? "v0" : "v1",
				prompt: "fix the parser",
				report: "done",
				signals: [],
				arm: "minimal",
				ok: index < 6,
			}));
			const first = ingestTreeRules(root, episodes, { minEvidence: 5, minPurity: 0.8 });
			expect(first.rules).toHaveLength(2);
			expect(first.added).toHaveLength(2);
			expect(first.updated).toEqual([]);
			const second = ingestTreeRules(root, episodes, { minEvidence: 5, minPurity: 0.8 });
			expect(second.added).toEqual([]);
			expect(second.updated).toHaveLength(2);
			const okRule = first.rules.find((rule) => rule.action.value === "ok");
			if (!okRule) throw new Error("missing mined ok rule");
			expect(loadHeuristicStore(root).rules.find((rule) => rule.id === okRule.id)?.status).toBe("shadow");
			for (let i = 0; i < 5; i++) {
				recordDevRun({
					home,
					agent: "v0",
					prompt: "fix the parser",
					report: "done",
					reason: "completed",
					signals: [],
				});
			}
			const store = loadHeuristicStore(root);
			const promoted = store.rules.find((rule) => rule.id === okRule.id);
			expect(promoted?.status).toBe("active");
			expect(promoted?.successes).toBe(5);
			expect(matchRules(store.rules, { agent: "v0" })?.id).toBe(okRule.id);
			expect(matchRules(store.rules, { agent: "v1" })).toBeUndefined();
			expect(sqliteRuleOutcomeStats(root)[okRule.id]?.successes).toBeGreaterThanOrEqual(5);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("corrupt SQLite mirrors rebuild automatically from JSON and on explicit repair", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-p3-repair-"));
		try {
			const root = devLearningRoot(home);
			recordDevRun({
				home,
				agent: "v0",
				prompt: "fix parser",
				report: "done",
				reason: "completed",
				signals: [],
			});
			recordDevUserMessage(home, "以后都用 bun，不要用 npm。");
			expect(checkSqliteIntegrity(root).ok).toBe(true);
			writeFileSync(sqliteStorePath(root), "corrupt sqlite bytes", "utf8");
			recordDevUserMessage(home, "记住先跑测试。");
			expect(checkSqliteIntegrity(root).ok).toBe(true);
			let stats = sqliteStoreStats(root);
			expect(stats.episodes).toBe(1);
			expect(stats.prefs).toBeGreaterThanOrEqual(1);
			writeFileSync(sqliteStorePath(root), "corrupt again", "utf8");
			expect(repairDevSqliteMirror(home)).toBe(true);
			expect(checkSqliteIntegrity(root).ok).toBe(true);
			stats = sqliteStoreStats(root);
			expect(stats.episodes).toBe(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("section-selective loading skips unrelated files", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-p3-sections-"));
		try {
			const root = devLearningRoot(home);
			mkdirSync(root, { recursive: true });
			writeFileSync(join(root, "bandit.json"), "{broken", "utf8");
			writeFileSync(
				join(root, "prefs.json"),
				JSON.stringify({ p1: { text: "Always use bun", count: 2, lastSeen: 1 } }),
				"utf8",
			);
			const partial = loadDevLearning(home, { sections: ["prefs"] });
			expect(partial.prefs.p1?.text).toBe("Always use bun");
			expect(partial.bandit).toEqual({});
			expect(existsSync(join(root, "bandit.json"))).toBe(true);
			expect(existsSync(join(root, "bandit.json.corrupt-1"))).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
