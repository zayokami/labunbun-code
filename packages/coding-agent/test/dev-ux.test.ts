import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatProposal } from "../src/dev-distill.ts";
import { formatDevDoctor, formatDevStatus } from "../src/dev-doctor.ts";
import { devHelpText } from "../src/dev-help.ts";
import {
	addLearnedRule,
	explainRuleMatch,
	formatCondition,
	formatRuleDetail,
	formatRuleExplanation,
	type HeuristicRule,
} from "../src/dev-heuristics.ts";
import { devLearningRoot, recordDevRun, recordDevUserMessage } from "../src/dev-learning.ts";
import { formatDecisionTree, trainDecisionTree } from "../src/dev-tree.ts";

const originalDev = process.env.LBB_DEV;

afterEach(() => {
	if (originalDev === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = originalDev;
});

describe("readable rule diagnostics", () => {
	test("conditions render in operator syntax and stay bounded", () => {
		expect(formatCondition({ kind: "includes", field: "output", value: "quasar" })).toBe('output includes "quasar"');
		expect(
			formatCondition({
				kind: "all",
				conditions: [
					{ kind: "eq", field: "agent", value: "v0" },
					{ kind: "not", condition: { kind: "lte", field: "score", value: 3.5 } },
					{ kind: "regex", field: "output", pattern: "TS\\d+" },
				],
			}),
		).toBe('agent == "v0" AND NOT (score <= 3.5) AND output ~ /TS\\d+/i');
		expect(
			formatCondition({
				kind: "any",
				conditions: [
					{ kind: "prefix", field: "command", value: "git" },
					{ kind: "suffix", field: "file", value: ".ps1" },
				],
			}),
		).toBe('(command starts with "git" OR file ends with ".ps1")');
		expect(formatCondition({ kind: "includes", field: "output", value: "x".repeat(100) }, 30).length).toBe(30);
		expect(formatCondition({ kind: "truthy", field: "output" })).toBe("output");
		expect(formatCondition({ kind: "gte", field: "count", value: 4 })).toBe("count >= 4");
		expect(formatCondition({ kind: "eq", field: "", value: "x" } as never)).toBe("<invalid condition>");
	});

	test("rule explanations and details expose why a rule matched or was blocked", () => {
		const shadow: HeuristicRule = {
			id: "rule.shadow",
			kind: "error",
			when: { kind: "includes", field: "output", value: "zeta" },
			action: { type: "check-pitfall", value: "zeta trap" },
			confidence: 0.9,
			evidence: 4,
			createdAt: 1,
			status: "shadow",
			scope: { tools: ["Bash"] },
			source: "test",
			successes: 2,
			failures: 1,
			cases: [{ context: { output: "zeta" }, expected: true }],
		};
		const blocked = explainRuleMatch([shadow], { output: "zeta" });
		expect(blocked.matched).toBeUndefined();
		const text = formatRuleExplanation(blocked);
		expect(text).toContain("matched: none");
		expect(text).toContain("blocked: shadow (activate to use)");
		const selected = explainRuleMatch([shadow], { output: "zeta", tool: "Bash" }, { includeShadow: true });
		expect(formatRuleExplanation(selected)).toContain(
			'matched: rule.shadow -> check-pitfall · when output includes "zeta"',
		);

		const detail = formatRuleDetail(shadow);
		expect(detail).toContain("rule.shadow [error/shadow] confidence=0.90 evidence=4");
		expect(detail).toContain('when   : output includes "zeta"');
		expect(detail).toContain("action : check-pitfall zeta trap");
		expect(detail).toContain("scope  : tools=Bash");
		expect(detail).toContain("outcome: ok=2 fail=1");
		expect(detail).toContain("cases  : 1 · source=test");
		expect(detail).toContain('+ case 1: {"output":"zeta"}');
	});

	test("decision tree output names categorical and numeric splits without placeholders", () => {
		const categorical = Array.from({ length: 10 }, (_, index) => ({
			features: { agent: index < 5 ? "v0" : "v1" },
			label: index < 5 ? "ok" : "fail",
		}));
		const tree = trainDecisionTree(categorical, { minSamples: 4 });
		const text = formatDecisionTree(tree);
		expect(text).toContain("agent (n=10, gain=1.000)");
		expect(text).toContain("v0 => ok (n=5, 100%)");
		expect(text).toContain("v1 => fail (n=5, 100%)");
		expect(text).not.toContain("<value>");
		const numeric = [1, 2, 3, 4, 5].flatMap((score) =>
			[0, 1, 2].map(() => ({ features: { score }, label: score <= 3 ? "low" : "high" })),
		);
		const numericText = formatDecisionTree(trainDecisionTree(numeric, { minSamples: 4 }));
		expect(numericText).toContain("score <= 3.5 (n=15, gain=0.971)");
		expect(numericText).toContain("yes => low (n=9, 100%)");
		expect(numericText).toContain("no => high (n=6, 100%)");
	});
});

describe("proposal, doctor and console presentation", () => {
	test("proposals show evidence and actionable next steps", () => {
		const open = formatProposal({
			id: "p1",
			createdAt: 1,
			source: "local",
			status: "open",
			summary: "1 rule",
			rules: [{ kind: "prompt", text: "Always use bun", evidence: ["用 bun 不要 npm"] }],
		});
		expect(open).toContain('evidence: "用 bun 不要 npm"');
		expect(open).toContain("next: /dev adopt p1 · /dev reject p1");
		const rejected = formatProposal({
			id: "p2",
			createdAt: 1,
			source: "local",
			status: "rejected",
			summary: "1 rule",
			rules: [{ kind: "prompt", text: "Rule" }],
		});
		expect(rejected).toContain("rejected proposals are remembered");
		expect(rejected).not.toContain("next: /dev adopt");
	});

	test("doctor summary counts statuses and hints at repair on failures", () => {
		const text = formatDevDoctor({
			ok: false,
			checks: [
				{ name: "gate", status: "ok", detail: "LBB_DEV=1" },
				{ name: "store", status: "warn", detail: "quarantined" },
				{ name: "sqlite", status: "fail", detail: "integrity" },
			],
		});
		expect(text).toContain("dev doctor: needs attention (1 ok · 1 warn · 1 fail)");
		expect(text).toContain("[FAIL] sqlite: integrity");
		expect(text).toContain("/dev db repair");
	});

	test("status dashboard summarizes learning, rules, models and storage", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-ux-status-"));
		try {
			recordDevRun({
				home,
				agent: "v0",
				prompt: "fix parser",
				report: "done",
				reason: "completed",
				signals: [],
			});
			recordDevUserMessage(home, "以后都用 bun，不要用 npm。");
			const root = devLearningRoot(home);
			addLearnedRule(root, {
				id: "status.active",
				kind: "error",
				when: { kind: "includes", field: "output", value: "quasar" },
				action: { type: "check-pitfall" },
				confidence: 0.9,
				evidence: 4,
				status: "active",
				cases: [
					{ context: { output: "quasar" }, expected: true },
					{ context: { output: "calm" }, expected: false },
				],
			});
			addLearnedRule(root, {
				id: "status.shadow",
				kind: "error",
				when: { kind: "includes", field: "output", value: "nadir" },
				action: { type: "predict-outcome", value: "fail" },
				confidence: 0.9,
				evidence: 4,
				status: "shadow",
				cases: [
					{ context: { output: "nadir" }, expected: true },
					{ context: { output: "calm" }, expected: false },
				],
			});
			const text = formatDevStatus(home);
			expect(text).toContain("dev learning status");
			expect(text).toContain("gate      : on");
			expect(text).toContain("episodes=1");
			expect(text).toContain("naive-bayes docs=");
			expect(text).toContain("arms=1");
			expect(text).toContain("rules     : total=2 active=1 shadow=1 retired=0");
			expect(text).toContain("playbook  : items=");
			expect(text).toContain("sqlite    : ok · episodes=1");
			delete process.env.LBB_DEV;
			const off = formatDevStatus(home);
			expect(off).toContain("gate      : off (set LBB_DEV=1)");
			expect(off).toContain("playbook  : skipped (gate off)");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("dev help groups every command with a one-line description", () => {
		const help = devHelpText();
		for (const group of ["Learning:", "Rules:", "Storage:", "Durable runs:"]) expect(help).toContain(group);
		for (const command of [
			"/dev status",
			"/dev tree [save]",
			"/dev rules [id|status]",
			"/dev explain <text>",
			"/dev db [repair]",
			"/dev doctor",
			"/dev resume <run-id>",
		]) {
			expect(help).toContain(command);
		}
		expect(help).toContain("requires LBB_DEV=1");
	});
});
