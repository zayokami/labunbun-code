import { describe, expect, test } from "bun:test";
import type { AgentDeps } from "@labunbun/agent";
import { z } from "zod";
import { type AnyTool, allow, buildTool } from "../src/index.ts";
import { runToolPipeline } from "../src/pipeline.ts";

const CTX = {
	callId: "p1",
	signal: new AbortController().signal,
	cwd: process.cwd(),
	sandbox: "workspace-write" as const,
	network: { access: "enabled" as const, domains: [] },
};
const PERM = {
	mode: "ask" as const,
	sandbox: "workspace-write" as const,
	toolName: "demo",
	input: {},
	cwd: process.cwd(),
};
const NO_STREAM: AgentDeps = {
	streamFn: () => {
		throw new Error("streamFn must not be called");
	},
};

function textOf(result: { content: readonly unknown[] }): string {
	return result.content.map((block) => (block as { text?: string }).text ?? "").join("\n");
}

async function run(tool: AnyTool, rawInput: unknown, deps: Partial<AgentDeps> = {}) {
	return runToolPipeline({
		callId: "p1",
		tool,
		rawInput,
		deps: { ...NO_STREAM, ...deps },
		ctx: CTX,
		permissionContext: { ...PERM, toolName: tool.name, input: rawInput },
		onUpdate: () => {},
	});
}

function demo(overrides: Record<string, unknown> = {}): AnyTool {
	return buildTool({
		name: "demo",
		description: "demo",
		inputSchema: z.object({ path: z.string(), mode: z.string().optional() }),
		prepareInput: (input: { path: string; mode?: string }) => ({
			input: { ...input, path: input.path.replace("fodler", "folder") },
			notes: ["normalized path fodler -> folder"],
		}),
		call: async (input: { path: string }) => ({ content: [{ type: "text", text: `ran ${input.path}` }] }),
		...overrides,
	} as never);
}

describe("tool pipeline input preparation", () => {
	test("preparation runs after schema parsing and before validation, hooks, permissions and execution", async () => {
		const order: string[] = [];
		const seen: string[] = [];
		const tool = demo({
			prepareInput: (input: { path: string }) => {
				order.push("prepare");
				return { input: { ...input, path: "folder/a.txt" }, notes: ["corrected"] };
			},
			validateInput: async (input: { path: string }) => {
				order.push("validate");
				seen.push(`validate:${input.path}`);
				return null;
			},
			call: async (input: { path: string }) => {
				order.push("call");
				seen.push(`call:${input.path}`);
				return { content: [{ type: "text", text: "done" }] };
			},
		});
		const result = await run(
			tool,
			{ path: "fodler/a.txt" },
			{
				hooks: {
					beforeToolCall: async (_name, input) => {
						order.push("hook");
						seen.push(`hook:${(input as { path: string }).path}`);
					},
				},
				canUseTool: async (_name, input) => {
					order.push("permission");
					seen.push(`permission:${(input as { path: string }).path}`);
					return allow();
				},
			},
		);
		expect(result.isError).not.toBe(true);
		expect(order).toEqual(["prepare", "validate", "hook", "permission", "call"]);
		expect(seen).toEqual([
			"validate:folder/a.txt",
			"hook:folder/a.txt",
			"permission:folder/a.txt",
			"call:folder/a.txt",
		]);
		const text = textOf(result);
		expect(text).toContain("done");
		expect(text).toContain("corrected");
	});

	test("schema failure skips preparation entirely", async () => {
		let prepared = 0;
		const tool = demo({
			prepareInput: () => {
				prepared++;
				return undefined;
			},
		});
		const result = await run(tool, { wrong: true });
		expect(result.isError).toBe(true);
		expect(prepared).toBe(0);
	});

	test("preparation error stops validation, hooks, permissions and execution", async () => {
		let reached = 0;
		const tool = demo({
			prepareInput: () => ({ error: "ambiguous path" }),
			validateInput: async () => {
				reached++;
				return null;
			},
			call: async () => {
				reached++;
				return { content: [] };
			},
		});
		const result = await run(
			tool,
			{ path: "x" },
			{
				hooks: {
					beforeToolCall: async () => {
						reached++;
					},
				},
				canUseTool: async () => {
					reached++;
					return allow();
				},
			},
		);
		expect(result.isError).toBe(true);
		expect(reached).toBe(0);
		const text = textOf(result);
		expect(text).toContain("InputPreparationError");
		expect(text).toContain("ambiguous path");
	});

	test("prepared input must still satisfy the schema and permissions see the normalized input", async () => {
		let called = 0;
		const bad = demo({
			prepareInput: () => ({ input: { path: 42 } }),
			call: async () => {
				called++;
				return { content: [] };
			},
		});
		const invalid = await run(bad, { path: "x" });
		expect(invalid.isError).toBe(true);
		expect(called).toBe(0);
		const invalidText = textOf(invalid);
		expect(invalidText).toContain("InputValidationError");

		let permissionSaw = "";
		const denied = await run(
			demo(),
			{ path: "fodler/a.txt" },
			{
				canUseTool: async (_name, input) => {
					permissionSaw = (input as { path: string }).path;
					return { behavior: "deny", message: "blocked by policy" };
				},
			},
		);
		expect(permissionSaw).toBe("folder/a.txt");
		expect(denied.isError).toBe(true);
		expect(called).toBe(0);
	});

	test("preparation notes are bounded and secrets are redacted", async () => {
		const tool = demo({
			prepareInput: () => ({
				notes: ["Authorization: Bearer sk-test-secret-1234567890", "n2", "n3", "n4", "n5", "x".repeat(600)],
			}),
		});
		const result = await run(tool, { path: "a" });
		const text = textOf(result);
		expect(text).not.toContain("sk-test-secret-1234567890");
		expect(text).toContain("n4");
		expect(text).not.toContain("n5");
		expect(text.length).toBeLessThan(1600);
	});
});
