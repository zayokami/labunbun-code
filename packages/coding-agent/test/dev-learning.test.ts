import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	armForContext,
	buildDevPlaybook,
	cleanEpisodeText,
	clearDevLearning,
	detectStyleFeatures,
	devLearningSummary,
	extractPromptPrefs,
	loadDevLearning,
	normalizeErrorSignature,
	observeFailure,
	observeStyle,
	recordDevRun,
	recordDevUserMessage,
	rewardStrategy,
	saveDevLearning,
	selectStrategy,
	styleRules,
} from "../src/dev-learning.ts";

const original = process.env.LBB_DEV;

afterEach(() => {
	if (original === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = original;
});

describe("local dev learning", () => {
	test("recording is disabled without the dev gate", () => {
		delete process.env.LBB_DEV;
		const home = mkdtempSync(join(tmpdir(), "lbb-dl-off-"));
		try {
			const outcome = recordDevRun({ home, agent: "v0", prompt: "fix it", report: "done", reason: "completed" });
			expect(outcome.recorded).toBe(false);
			expect(loadDevLearning(home).episodes).toEqual([]);
			expect(buildDevPlaybook("v0", "fix it", { home })).toBe("");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("redaction and error signatures strip volatile and secret text", () => {
		const text = cleanEpisodeText("Authorization: Bearer sk-test-secret-1234567890 at C:\\work\\a.ts:42 failed");
		expect(text).not.toContain("sk-test-secret");
		const a = normalizeErrorSignature("TypeError: cannot read x at /repo/src/a.ts:12:4");
		const b = normalizeErrorSignature("TypeError: cannot read x at /other/b.ts:99:1");
		expect(a).toBe(b);
		expect(a).toContain("<path>");
	});

	test("style features need repeated evidence before becoming rules", () => {
		const data = loadDevLearning(mkdtempSync(join(tmpdir(), "lbb-dl-style-")));
		const block = 'function f() {\n  const x = "a";\n  return x;\n}\n';
		const features = detectStyleFeatures(block);
		expect(features.indent).toBe("2");
		expect(features.quotes).toBe("double");
		observeStyle(data, "ts", features);
		expect(styleRules(data)).toEqual([]);
		for (let i = 0; i < 8; i++) observeStyle(data, "ts", features);
		const rules = styleRules(data);
		expect(rules.some((rule) => rule.startsWith("ts:") && rule.includes("indent=2"))).toBe(true);
	});

	test("strategy selection stays on a strong leader and probes weak arms with adaptive backoff", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-dl-ama-"));
		try {
			const data = loadDevLearning(home);
			const prompt = "fix the failing test";
			const ctx = armForContext(prompt);
			data.bandit[ctx] = {
				minimal: { alpha: 9, beta: 1 },
				explore: { alpha: 17, beta: 3 },
				plan: { alpha: 1, beta: 9 },
				"test-first": { alpha: 1, beta: 9 },
				"verify-loop": { alpha: 1, beta: 9 },
			};
			const counts: Record<string, number> = {};
			for (let i = 0; i < 400; i++) {
				const arm = selectStrategy(data, prompt, `seed-${i}`);
				counts[arm] = (counts[arm] ?? 0) + 1;
			}
			expect(counts.minimal ?? 0).toBeGreaterThan(220);
			expect(counts.explore ?? 0).toBeGreaterThan(counts.plan ?? 0);
			expect(counts.plan ?? 0).toBeLessThan(40);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("pitfalls, prompt preferences, bandit and playbook round-trip in a temp home", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-dl-on-"));
		try {
			const data = loadDevLearning(home);
			observeFailure(data, "Error: ECONNREFUSED 127.0.0.1:3000\n    at connect", 1000);
			observeFailure(data, "Error: ECONNREFUSED 127.0.0.1:3000\n    at connect", 2000);
			extractPromptPrefs(data, "以后都不要改测试文件，请先复现问题再修复。", 3000);
			extractPromptPrefs(data, "以后都不要改测试文件，请先复现问题再修复。", 4000);
			const ctx = armForContext("fix the failing test");
			expect(ctx).toContain("change");
			const arm = selectStrategy(data, "fix the failing test", "seed-1");
			expect(selectStrategy(data, "fix the failing test", "seed-1")).toBe(arm);
			rewardStrategy(data, "fix the failing test", arm, 1);
			observeStyle(data, "ts", { indent: "2", quotes: "double" });
			for (let i = 0; i < 8; i++) observeStyle(data, "ts", { indent: "2", quotes: "double" });
			saveDevLearning(data, home);
			recordDevUserMessage(home, "请永远不要再提交，除非我说提交。");
			const result = recordDevRun({
				home,
				agent: "v0",
				prompt: "请先复现问题并追到底层根因，再给最小修复。",
				report: 'fixed\n```ts\nconst x = "ok";\n```',
				reason: "completed",
				signals: ["Read: ok", "Bash: error"],
			});
			expect(result.recorded).toBe(true);
			expect(result.arm).toBeDefined();
			const saved = loadDevLearning(home);
			expect(saved.episodes.length).toBe(1);
			expect(Object.keys(saved.pitfalls).length).toBeGreaterThan(0);
			expect(Object.keys(saved.prefs).length).toBeGreaterThan(0);
			expect(devLearningSummary(home)).toContain("episodes: 1");
			const playbook = buildDevPlaybook("v0", "复现问题并修复测试", { home });
			expect(playbook).toContain("# Internal playbook");
			expect(playbook).toContain("style:");
			expect(playbook).toContain("preferred approach");
			clearDevLearning(home);
			expect(loadDevLearning(home).episodes).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
