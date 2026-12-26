/**
 * Path-scoped rules apply inside a subagent too.
 *
 * The parent's injector belongs to the parent transcript; each subagent gets
 * its own attached set over the same loaded rules, resolved against the
 * workspace the run uses. A rule must still arrive on the first matching
 * Read/Edit/Write result and be visible to the next model request.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnyTool, buildTool } from "@labunbun/agent";
import { FAUX_MODEL, MessageBuilder, type StreamFn } from "@labunbun/ai";
import { z } from "zod";
import { loadPathRules } from "../src/memory.ts";
import { approveProjectDefinitions } from "../src/project-trust.ts";
import { createPathRuleInjector } from "../src/rule-paths.ts";
import { createSubagentTools } from "../src/subagents.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

const MARKER = "SCOPED SUBAGENT RULE: every handler answers with the envelope";

describe("path rules in subagents", () => {
	test("a subagent receives the scoped rule after reading a matching file", async () => {
		const cwd = tempDir("lbb-subrule-cwd-");
		const home = tempDir("lbb-subrule-home-");
		mkdirSync(join(cwd, "src", "api"), { recursive: true });
		mkdirSync(join(cwd, ".labunbun", "rules"), { recursive: true });
		writeFileSync(join(cwd, "src", "api", "handler.ts"), "export const handler = 1;\n", "utf8");
		writeFileSync(join(cwd, ".labunbun", "rules", "api.md"), `---\npaths:\n  - src/api/**\n---\n${MARKER}\n`, "utf8");
		approveProjectDefinitions(cwd, ["memory"], home);
		const rules = loadPathRules(cwd, home);

		const received: unknown[] = [];
		const streamFn: StreamFn = async function* (model, context) {
			received.push(structuredClone(context.messages));
			const builder = new MessageBuilder(model.provider, model.id);
			yield builder.start();
			if (received.length === 1) {
				yield builder.toolCallStart(0, "call-1", "Read");
				yield builder.toolCallDelta(0, JSON.stringify({ file_path: "src/api/handler.ts" }));
				yield builder.toolCallEnd(0);
				yield builder.done("toolUse");
				return;
			}
			yield builder.textStart(0);
			yield builder.textDelta(0, "DONE");
			yield builder.textEnd(0);
			yield builder.done("stop");
		};
		const readTool: AnyTool = buildTool({
			name: "Read",
			description: "Read a file",
			inputSchema: z.object({ file_path: z.string() }),
			call: async () => ({ content: [{ type: "text", text: "file contents" }] }),
		});
		const [task] = createSubagentTools({
			streamFn,
			model: () => FAUX_MODEL,
			allTools: () => [readTool],
			definitions: () => [],
			pathRulesFor: (workspace) => createPathRuleInjector({ cwd: workspace, home, rules }),
		});

		const result = await task.call(
			{ description: "inspect handler", prompt: "read the handler" },
			{
				callId: "t1",
				signal: new AbortController().signal,
				cwd,
				sandbox: "workspace-write",
				network: { access: "enabled", domains: [] },
				onUpdate: () => {},
			},
		);

		const first = JSON.stringify(received[0]);
		const second = JSON.stringify(received[1]);
		expect(first).not.toContain(MARKER);
		expect(second).toContain(MARKER);
		expect(JSON.stringify(result.content)).toContain("DONE");
	});
});
