import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { adoptProposal, distillWithModel, listProposals, proposeLocal, rejectProposal } from "../src/dev-distill.ts";
import { buildDevPlaybook, loadDevLearning, recordDevRun, recordDevUserMessage } from "../src/dev-learning.ts";

const original = process.env.LBB_DEV;
afterEach(() => {
	if (original === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = original;
});

describe("learning proposals and distillation", () => {
	test("local proposals dedupe, adopt into pinned rules and feed the playbook", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-dd-local-"));
		try {
			for (let i = 0; i < 3; i++) recordDevUserMessage(home, "请永远不要直接修改测试文件。");
			recordDevRun({
				home,
				agent: "v0",
				prompt: "fix",
				report: "failed",
				reason: "error",
				signals: ["Bash: error"],
			});
			const first = proposeLocal(home, 1000);
			expect(first).toBeDefined();
			expect(first?.rules.length).toBeGreaterThan(0);
			expect(proposeLocal(home, 1001)).toBeUndefined();
			expect(listProposals(home).length).toBe(1);
			const adopted = adoptProposal(home, first?.id ?? "", 2000);
			expect(adopted?.status).toBe("adopted");
			expect(loadDevLearning(home).pinnedRules.length).toBe(first?.rules.length ?? 0);
			const playbook = buildDevPlaybook("v0", "fix", { home });
			expect(playbook).toContain("- rule (");
			expect(adoptProposal(home, first?.id ?? "")?.status).toBe("adopted");
			const second = proposeLocal(home, 3000);
			expect(second).toBeUndefined();
			const rejected = rejectProposal(home, first?.id ?? "");
			expect(rejected?.status).toBe("adopted");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("rejection persists and closed proposals stay closed", () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-dd-reject-"));
		try {
			for (let i = 0; i < 3; i++) recordDevUserMessage(home, "请永远不要直接修改测试文件。");
			const proposal = proposeLocal(home, 1000);
			const rejected = rejectProposal(home, proposal?.id ?? "");
			expect(rejected?.status).toBe("rejected");
			expect(adoptProposal(home, proposal?.id ?? "")?.status).toBe("rejected");
			expect(listProposals(home)[0]?.status).toBe("rejected");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("model distillation validates evidence, creates a proposal once and respects the daily budget", async () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-dd-model-"));
		try {
			recordDevUserMessage(home, "请永远不要直接修改测试文件。");
			recordDevUserMessage(home, "请永远不要直接修改测试文件。");
			const reply = JSON.stringify({
				rules: [
					{
						kind: "prompt",
						text: "Never edit tests directly without asking.",
						evidence: ["请永远不要直接修改测试文件"],
					},
					{
						kind: "style",
						text: "Rule with absent evidence.",
						evidence: ["not present anywhere"],
					},
				],
			});
			const faux = fauxProvider([{ text: `\`\`\`json\n${reply}\n\`\`\`` }, { text: reply }]);
			const outcome = await distillWithModel({
				home,
				streamFn: faux.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 1,
				now: 5000,
			});
			expect(outcome.proposal?.source).toBe("model");
			expect(outcome.proposal?.rules.length).toBeGreaterThan(0);
			expect(outcome.proposal?.rules.some((rule) => rule.text.includes("absent evidence"))).toBe(false);
			const skipped = await distillWithModel({
				home,
				streamFn: faux.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 1,
				now: 6000,
			});
			expect(skipped.skipped).toContain("budget");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("invalid distillation output is an error and does not consume budget", async () => {
		process.env.LBB_DEV = "1";
		const home = mkdtempSync(join(tmpdir(), "lbb-dd-bad-"));
		try {
			recordDevRun({ home, agent: "v0", prompt: "x", report: "ok", reason: "completed" });
			const faux = fauxProvider([{ text: "not json at all" }]);
			const outcome = await distillWithModel({
				home,
				streamFn: faux.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 1,
				now: 5000,
			});
			expect(outcome.error).toContain("no valid rules");
			const withBad = fauxProvider([
				{
					text: JSON.stringify({
						rules: [{ kind: "strategy", text: "Prefer smallest verifiable change first.", evidence: [] }],
					}),
				},
			]);
			const rejected = await distillWithModel({
				home,
				streamFn: withBad.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 1,
				now: 5500,
			});
			expect(rejected.error).toContain("no valid rules");
			const fauxGood = fauxProvider([
				{
					text: JSON.stringify({
						rules: [
							{
								kind: "strategy",
								text: "Prefer smallest verifiable change first.",
								evidence: ["episode v0 completed: x => ok"],
							},
						],
					}),
				},
			]);
			const second = await distillWithModel({
				home,
				streamFn: fauxGood.streamFn,
				model: FAUX_MODEL,
				maxPerDay: 1,
				now: 6000,
			});
			expect(second.proposal).toBeDefined();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
