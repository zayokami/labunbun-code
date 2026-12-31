/**
 * Git worktree isolation, end to end: the checkout is seeded with the main
 * checkout's uncommitted state, cleanup distinguishes untouched from edited
 * worktrees, and the built-in tools a subagent inherits are bound to the
 * worktree's workspace rather than the parent session's.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTool } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider, prefixIdentity, promptCacheKeyFor } from "@labunbun/ai";
import { createAllTools, defaultOperations } from "@labunbun/tools";
import { z } from "zod";
import { SubagentRegistry } from "../src/subagent-registry.ts";
import { agentSystemPrompt, createSubagentTools } from "../src/subagents.ts";
import { buildSubagentContext } from "../src/system-prompt.ts";
import {
	createWorkflowWorktree,
	removeWorkflowWorktreeIfUnchanged,
	worktreeChanged,
} from "../src/workflow-worktree.ts";

const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lbb-worktree-"));
	roots.push(root);
	return root;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function makeRepo(): string {
	const repo = tempRoot();
	git(repo, ["init", "-q"]);
	git(repo, ["config", "user.name", "test"]);
	git(repo, ["config", "user.email", "test@example.com"]);
	git(repo, ["config", "core.autocrlf", "false"]);
	writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-q", "-m", "initial"]);
	return repo;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("worktree seeding and cleanup", () => {
	test("seeds uncommitted tracked and untracked files but not ignored ones, and stays clean", async () => {
		const repo = makeRepo();
		writeFileSync(join(repo, "tracked.txt"), "dirty\n");
		writeFileSync(join(repo, "untracked.txt"), "new\n");
		writeFileSync(join(repo, "ignored.txt"), "ignored\n");

		const worktree = await createWorkflowWorktree({ cwd: repo, dest: join(tempRoot(), "agent-1") });

		expect(readFileSync(join(worktree.path, "tracked.txt"), "utf8")).toBe("dirty\n");
		expect(readFileSync(join(worktree.path, "untracked.txt"), "utf8")).toBe("new\n");
		expect(existsSync(join(worktree.path, "ignored.txt"))).toBe(false);
		// The seed is a detached baseline commit: an untouched worktree reads as
		// clean and is removed, rather than every seeded file looking like work.
		expect(await worktreeChanged(worktree)).toBe(false);
		expect(await removeWorkflowWorktreeIfUnchanged(worktree)).toBe(true);
		expect(existsSync(worktree.path)).toBe(false);
	});

	test("an edit on top of the seeded state keeps the worktree", async () => {
		const repo = makeRepo();
		writeFileSync(join(repo, "tracked.txt"), "dirty\n");
		const worktree = await createWorkflowWorktree({ cwd: repo, dest: join(tempRoot(), "agent-1") });

		writeFileSync(join(worktree.path, "tracked.txt"), "changed by agent\n");

		expect(await worktreeChanged(worktree)).toBe(true);
		expect(await removeWorkflowWorktreeIfUnchanged(worktree)).toBe(false);
		expect(existsSync(worktree.path)).toBe(true);
		expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("dirty\n");
		git(repo, ["worktree", "remove", "--force", worktree.path]);
	});
});

describe("worktree-scoped subagent tools", () => {
	test("built-in Read and Edit act on the worktree, not the parent checkout", async () => {
		const repo = makeRepo();
		const worktree = await createWorkflowWorktree({ cwd: repo, dest: join(tempRoot(), "agent-1") });
		const parentTools = createAllTools(repo, { operations: defaultOperations() });
		const scoped = new Map<string, ReturnType<typeof createAllTools>>();
		const toolsForCwd = (workspace: string) => {
			if (workspace === repo) return parentTools;
			let tools = scoped.get(workspace);
			if (!tools) {
				tools = createAllTools(workspace, { operations: defaultOperations() });
				scoped.set(workspace, tools);
			}
			return tools;
		};
		const target = join(worktree.path, "tracked.txt");
		const faux = fauxProvider([
			{ toolCalls: [{ name: "Read", arguments: { file_path: target } }] },
			{
				toolCalls: [
					{ name: "Edit", arguments: { file_path: target, old_string: "base", new_string: "agent changed" } },
				],
			},
			{ text: "done" },
		]);
		const [, , , control] = createSubagentTools({
			streamFn: faux.streamFn,
			model: () => FAUX_MODEL,
			allTools: () => parentTools,
			toolsForCwd,
			definitions: () => [],
			registry: new SubagentRegistry(),
		});

		const outcome = await control.spawn(
			{ description: "edit", prompt: "change tracked.txt" },
			{ cwd: repo },
			{ cwd: worktree.path },
		);

		expect(outcome.reason).toBe("completed");
		expect(readFileSync(target, "utf8").replace(/\r\n/g, "\n")).toBe("agent changed\n");
		expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("base\n");
		git(repo, ["worktree", "remove", "--force", worktree.path]);
	});

	test("a Task call with isolation: 'worktree' builds a checkout and uses its tool table", async () => {
		const repo = makeRepo();
		const worktreesRoot = tempRoot();
		const recorded: string[] = [];
		const scopedTool = buildTool({
			name: "ScopedProbe",
			description: "record the workspace this call was given",
			inputSchema: z.object({}),
			call: async (_input: unknown, ctx: { cwd: string }) => {
				recorded.push(ctx.cwd);
				writeFileSync(join(ctx.cwd, "agent.txt"), "made by agent\n");
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		});
		// Only the worktree-scoped table offers the probe; the parent table is empty.
		const toolsForCwd = (_workspace: string) => [scopedTool];
		const registry = new SubagentRegistry();
		const reports: string[] = [];
		const faux = fauxProvider([{ toolCalls: [{ name: "ScopedProbe", arguments: {} }] }, { text: "finished" }]);
		const [taskTool] = createSubagentTools({
			streamFn: faux.streamFn,
			model: () => FAUX_MODEL,
			allTools: () => [],
			toolsForCwd,
			worktreesRoot,
			definitions: () => [],
			report: (line) => reports.push(line),
			registry,
		});

		const result = await taskTool.call(
			{ description: "probe", prompt: "run the probe", isolation: "worktree" },
			{
				callId: "t1",
				signal: new AbortController().signal,
				cwd: repo,
				sandbox: "workspace-write",
				network: { access: "enabled", domains: [] },
				onUpdate: () => {},
			},
		);

		expect(result.isError).toBeUndefined();
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toStartWith(worktreesRoot);
		expect(recorded[0]).not.toBe(repo);
		expect(existsSync(recorded[0])).toBe(true);
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		expect(text).toContain("Worktree:");

		// Eviction checks the checkout: a changed worktree is kept and reported.
		registry.list()[0]?.onEvict?.();
		const deadline = Date.now() + 5000;
		while (!reports.join("\n").includes("kept worktree") && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(reports.join("\n")).toContain("kept worktree:");
		expect(existsSync(join(recorded[0], "agent.txt"))).toBe(true);
	});

	test("worktree spawns share a cacheable system prompt and name each worker's own directory", async () => {
		const repo = makeRepo();
		const worktreesRoot = tempRoot();
		const promptCwds: string[] = [];
		const toolCwds: string[] = [];
		const ruleCwds: string[] = [];
		const scopedTool = buildTool({
			name: "ScopedProbe",
			description: "probe",
			inputSchema: z.object({}),
			call: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		});
		const faux = fauxProvider([{ text: "done" }, { text: "done" }]);
		const [taskTool] = createSubagentTools({
			streamFn: faux.streamFn,
			model: () => FAUX_MODEL,
			allTools: () => [scopedTool],
			toolsForCwd: (cwd) => {
				toolCwds.push(cwd);
				return [scopedTool];
			},
			pathRulesFor: (cwd) => {
				ruleCwds.push(cwd);
				return undefined;
			},
			parentCwd: repo,
			worktreesRoot,
			definitions: () => [{ agentType: "scribe", whenToUse: "Writes", source: "user", body: "ROLE" }],
			systemPromptFor: (definition, workerModel, cwd) => {
				promptCwds.push(cwd);
				return [
					agentSystemPrompt(definition),
					buildSubagentContext({
						cwd,
						platform: process.platform,
						isTTY: false,
						memory: "MEMORY-MARKER",
						skills: "SKILLS-MARKER",
						model: workerModel,
					}),
				].join("\n\n");
			},
		});
		const call = (prompt: string, callId: string) =>
			taskTool.call(
				{ description: "probe", prompt, subagent_type: "scribe", isolation: "worktree" },
				{
					callId,
					signal: new AbortController().signal,
					cwd: repo,
					sandbox: "workspace-write",
					network: { access: "enabled", domains: [] },
					onUpdate: () => {},
				},
			);
		await call("first task", "t1");
		await call("second task", "t2");

		expect(promptCwds).toEqual([repo, repo]);
		expect(toolCwds).toHaveLength(2);
		expect(ruleCwds).toEqual(toolCwds);
		expect(toolCwds[0]).not.toBe(repo);
		expect(toolCwds[1]).not.toBe(repo);
		expect(toolCwds[0]).not.toBe(toolCwds[1]);

		const first = faux.receivedContexts[0];
		const second = faux.receivedContexts[1];
		expect(first).toBeDefined();
		expect(second).toBeDefined();
		if (!first || !second) return;
		expect(first.systemPrompt).toBe(second.systemPrompt);
		expect(first.systemPrompt).toContain(`- Working directory: ${repo}`);
		expect(first.systemPrompt).not.toContain(toolCwds[0] ?? "");
		expect(prefixIdentity(FAUX_MODEL, first)).toBe(prefixIdentity(FAUX_MODEL, second));
		expect(promptCacheKeyFor(FAUX_MODEL, first)).toBe(promptCacheKeyFor(FAUX_MODEL, second));

		const firstText = String((first.messages[0] as { content?: unknown } | undefined)?.content ?? "");
		const secondText = String((second.messages[0] as { content?: unknown } | undefined)?.content ?? "");
		expect(firstText).toContain(`Working directory: ${toolCwds[0]}`);
		expect(firstText).toContain("first task");
		expect(secondText).toContain(`Working directory: ${toolCwds[1]}`);
		expect(secondText).toContain("second task");
	});

	test("a spawn whose run cwd is the scope cwd keeps the first prompt unchanged", async () => {
		const repo = makeRepo();
		const faux = fauxProvider([{ text: "done" }]);
		const [taskTool] = createSubagentTools({
			streamFn: faux.streamFn,
			model: () => FAUX_MODEL,
			allTools: () => [],
			parentCwd: repo,
			definitions: () => [],
			systemPromptFor: (_definition, _model, cwd) => `PROMPT:${cwd}`,
		});
		await taskTool.call(
			{ description: "plain", prompt: "do it" },
			{
				callId: "t1",
				signal: new AbortController().signal,
				cwd: repo,
				sandbox: "workspace-write",
				network: { access: "enabled", domains: [] },
				onUpdate: () => {},
			},
		);
		const context = faux.receivedContexts[0];
		expect(context?.systemPrompt.startsWith(`PROMPT:${repo}`)).toBe(true);
		const message = JSON.stringify(context?.messages[0]);
		expect(message).toContain("do it");
		expect(message).not.toContain("Working directory:");
	});
});
