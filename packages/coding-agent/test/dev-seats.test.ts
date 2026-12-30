import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAUX_MODEL, fauxProvider, type StreamFn } from "@labunbun/ai";
import { loadDevLearning as loadLearning, recordDevUserMessage } from "../src/dev-learning.ts";
import { clearDevSeatCache, DEV_SEAT_IDS, devGateEnabled, devSeatDefinitions, isDevSeatId } from "../src/dev-seats.ts";
import { createSubagentTools, loadAgentDefinitions } from "../src/subagents.ts";

const original = process.env.LBB_DEV;
const originalKey = process.env.LBB_DEV_KEY;

afterEach(() => {
	if (original === undefined) delete process.env.LBB_DEV;
	else process.env.LBB_DEV = original;
	if (originalKey === undefined) delete process.env.LBB_DEV_KEY;
	else process.env.LBB_DEV_KEY = originalKey;
	clearDevSeatCache();
});

describe("opaque dev seats", () => {
	test("gate off hides every definition from the loader and catalogue", () => {
		delete process.env.LBB_DEV;
		const home = mkdtempSync(join(tmpdir(), "lbb-ds-off-"));
		try {
			expect(devGateEnabled()).toBe(false);
			expect(devSeatDefinitions(home)).toEqual([]);
			expect(isDevSeatId("v0")).toBe(false);
			const loaded = loadAgentDefinitions(home, home);
			expect(loaded.some((entry) => entry.source === "hidden")).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("gate on decrypts the four opaque definitions with tools intact", () => {
		process.env.LBB_DEV = "1";
		clearDevSeatCache();
		const home = mkdtempSync(join(tmpdir(), "lbb-ds-on-"));
		try {
			expect(devGateEnabled()).toBe(true);
			const defs = devSeatDefinitions(home);
			expect(defs.map((entry) => entry.agentType)).toEqual([...DEV_SEAT_IDS]);
			for (const def of defs) {
				expect(def.source).toBe("hidden");
				expect(def.home).toBe(home);
				expect((def.body ?? "").length).toBeGreaterThan(40);
			}
			expect(defs.find((entry) => entry.agentType === "v1")?.tools).toEqual(["Read", "Grep", "Glob", "LS", "RepoMap"]);
			expect(defs.find((entry) => entry.agentType === "v3")?.tools).toEqual(["Read", "Grep", "Glob", "LS", "RepoMap"]);
			expect(defs.find((entry) => entry.agentType === "v0")?.tools).toBeUndefined();
			expect(isDevSeatId("v2")).toBe(true);
			expect(isDevSeatId("v9")).toBe(false);
			const loaded = loadAgentDefinitions(home, home);
			expect(loaded.filter((entry) => entry.source === "hidden").map((entry) => entry.agentType)).toEqual([
				...DEV_SEAT_IDS,
			]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a wrong key yields no seats and does not throw", () => {
		process.env.LBB_DEV = "1";
		process.env.LBB_DEV_KEY = "wrong-key";
		clearDevSeatCache();
		expect(devSeatDefinitions()).toEqual([]);
	});

	test("gate off makes Task reject opaque seats and writes no learning data", async () => {
		delete process.env.LBB_DEV;
		const home = mkdtempSync(join(tmpdir(), "lbb-ds-task-off-"));
		try {
			const faux = fauxProvider([{ text: "should not run" }]);
			const [taskTool] = createSubagentTools({
				streamFn: faux.streamFn,
				model: () => FAUX_MODEL,
				allTools: () => [],
				definitions: () => loadAgentDefinitions(home, home),
				home,
			});
			const result = await taskTool.call(
				{ description: "x", prompt: "hello", subagent_type: "v0" },
				{
					callId: "t1",
					signal: new AbortController().signal,
					cwd: home,
					sandbox: "workspace-write",
					network: { access: "enabled", domains: [] },
					onUpdate: () => {},
				},
			);
			expect(result.isError).toBe(true);
			expect(result.content.map((block) => (block.type === "text" ? block.text : "")).join(" ")).toContain(
				"Unknown agent type",
			);
			expect(loadLearning(home).episodes).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("gate on spawns an opaque seat with the playbook and records the run", async () => {
		process.env.LBB_DEV = "1";
		clearDevSeatCache();
		const home = mkdtempSync(join(tmpdir(), "lbb-ds-task-on-"));
		try {
			recordDevUserMessage(home, "请永远不要修改测试文件。");
			recordDevUserMessage(home, "请永远不要修改测试文件。");
			const prompts: string[] = [];
			const faux = fauxProvider([{ text: "done report" }]);
			const streamFn: StreamFn = async function* (model, context, options) {
				prompts.push(context.systemPrompt ?? "");
				yield* faux.streamFn(model, context, options);
			};
			const [taskTool] = createSubagentTools({
				streamFn,
				model: () => FAUX_MODEL,
				allTools: () => [],
				definitions: () => loadAgentDefinitions(home, home),
				home,
			});
			const result = await taskTool.call(
				{ description: "x", prompt: "fix the parser", subagent_type: "v0" },
				{
					callId: "t1",
					signal: new AbortController().signal,
					cwd: home,
					sandbox: "workspace-write",
					network: { access: "enabled", domains: [] },
					onUpdate: () => {},
				},
			);
			expect(result.isError).not.toBe(true);
			expect(result.content.map((block) => (block.type === "text" ? block.text : "")).join(" ")).toContain(
				"done report",
			);
			expect(prompts[0]).toContain("# Internal playbook");
			const episodes = loadLearning(home).episodes;
			expect(episodes.length).toBe(1);
			expect(episodes[0]?.agent).toBe("v0");
			expect(episodes[0]?.reason).toBe("completed");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
