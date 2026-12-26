/**
 * Plan mode's allow-list, held against the tools' own `isReadOnly`.
 *
 * The engine in `@labunbun/agent` decides the mode by tool name — it is handed
 * names, never tool objects — while every tool answers the same question itself
 * through `Tool.isReadOnly`. For a while nothing read that declaration, and the
 * two drifted: AskUserQuestion declared itself read-only and was still refused
 * in plan mode, which a real session showed when the model, told to plan a task
 * whose goal had never been stated, tried to ask which task and had to plan a
 * guess instead. The app now derives a set from the live declarations
 * (`collectReadOnlyToolNames`) and hands it to the engine as
 * `readOnlyToolNames`, so the declarations are what the gate reads.
 *
 * The static list in `permissions.ts` remains the fallback for callers with no
 * tool objects (tests, embedders), and this file keeps the fallback in step
 * with the declarations it mirrors: it walks the tool set the app actually
 * builds and fails on any disagreement, in both directions — a read-only tool
 * the mode refuses, and a mutating one it permits. A tool that wants plan mode
 * to admit it has to say so in its own declaration, and the name list has to
 * agree with what the tools say. A third check walks the list itself, because
 * the rows here can only see names that answer to a tool: a name with nothing
 * behind it is a mode admitting a capability that does not exist. The last test
 * runs the wired path — the derived set handed to the engine — so the two
 * readings are asserted to agree, not assumed to.
 *
 * The subagent tools (Task, SendMessage, TaskStop) are deliberately not in the
 * set: they are built from a live session's context. None declares
 * `isReadOnly`, so they fail closed to "mutating" and the mode denies them —
 * which is what their own declarations say.
 */
import { describe, expect, test } from "bun:test";
import {
	type AnyTool,
	collectReadOnlyToolNames,
	evaluatePermissions,
	PLAN_MODE_READ_ONLY_TOOLS,
} from "@labunbun/agent";
import { createAllTools, defaultOperations, TaskStore } from "@labunbun/tools";
import { createAskUserQuestionTool } from "../src/ask-user.ts";
import { createPlanModeTools, type PlanModeCallbacks } from "../src/plan-mode.ts";
import { createSkillTool } from "../src/skill-tool.ts";
import { createSwarmMessageTool, createSwarmNoteTool } from "../src/swarm.ts";

const CWD = process.cwd();

/** The set the app offers: the sandbox tools, the plan and question tools, and the Skill tool. */
function appTools(): AnyTool[] {
	const callbacks: PlanModeCallbacks = {
		enterPlanMode: () => {},
		// Neither is ever invoked here — the tools are asked what they are, not run.
		requestPlanApproval: async () => ({ approved: false }),
	};
	return [
		...createAllTools(CWD, { taskStore: new TaskStore(), operations: defaultOperations() }),
		...createPlanModeTools(callbacks),
		createAskUserQuestionTool({ askUser: async () => null }),
		// Built by this package, not `createAllTools` — the skill directory is
		// coding-agent's to know — but the session it joins is the one this walk
		// is about, so it is built the same way the app builds it (no skills
		// load; the walk asks what the tool is, never runs it).
		createSkillTool([]),
		// Built only while a swarm is active, but they are the same tool objects
		// the swarm hands out then — and the mode's list admits them by name, so
		// the walk has to see them. Neither send/note callback is invoked here.
		createSwarmMessageTool(() => ({ ok: true, receipts: [] }), ["lead", "w1"], { maxChars: 4000 }),
		createSwarmNoteTool(() => ({ ok: true, message: "noted" }), ["lead", "w1"], 500),
	];
}

/** `[name, declared read-only]`, computed once for the table below. */
const TOOLS: Array<[string, boolean]> = appTools().map((tool) => [tool.name, tool.isReadOnly?.({}) ?? false]);

describe("plan mode's allow-list against the tools' declarations", () => {
	// Declared in a loop rather than through `test.each`: the failure has to name the
	// tool, and bun's each-templates print their placeholders literally.
	for (const [name, readOnly] of TOOLS) {
		test(`${name} (isReadOnly: ${readOnly})`, () => {
			const { behavior } = evaluatePermissions(
				name,
				{},
				{ mode: "plan", sandbox: "workspace-write", rules: [], cwd: CWD },
			);
			// Not "allow" but "not denied": a read-only tool still goes through the
			// user's own rules, and asks when none allows it. What the mode must not do
			// is refuse it outright — that is a decision taken out of the user's hands
			// on the strength of a list, and the list was wrong.
			expect(behavior === "deny").toBe(!readOnly);
		});
	}

	test("the sentence the model reads states the rule, not a stale tool list", async () => {
		const callbacks: PlanModeCallbacks = {
			enterPlanMode: () => {},
			requestPlanApproval: async () => ({ approved: false }),
		};
		const [enter] = createPlanModeTools(callbacks);
		// The call ignores both arguments: it switches a session's mode and describes
		// the mode back, and which session is not what this asks about.
		const result = await enter.call({}, {} as never);
		const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

		// The sentence states the rule the gate enforces — read-only tools only —
		// instead of enumerating the names that happened to answer "read-only" when
		// it was written. An enumerated list goes stale silently: the mode admits a
		// tool the sentence never named, and the model plans around a capability it
		// was not told it had (AskUserQuestion was the one that proved this). What
		// the model is owed is the rule plus the two tools it acts through.
		expect(text).toContain("read-only tools");
		expect(text).toContain("AskUserQuestion");
		expect(text).toContain("ExitPlanMode");
		for (const name of ["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch"]) {
			expect(text).not.toContain(name);
		}
	});

	test("every name the mode admits is a tool this build has", () => {
		const built = new Set(TOOLS.map(([name]) => name));
		// The rows above walk the tools; a name with no tool behind it is invisible
		// to them. `TodoWrite` sat in the list long after the last build that had
		// one, and a mode that admits a tool nothing offers reads as a capability
		// the user has and does not.
		expect(PLAN_MODE_READ_ONLY_TOOLS.filter((name) => !built.has(name))).toEqual([]);
	});

	test("covers the tools whose declarations the drift hit", () => {
		const names = TOOLS.map(([name]) => name);
		// The table is the test, so a row that quietly stopped being built would take
		// its own coverage with it.
		for (const name of ["AskUserQuestion", "WebFetch", "WebSearch", "BashOutput"]) {
			expect(names).toContain(name);
		}
	});

	// The wired path: the set the app computes from the live declarations, handed
	// to the engine the way `interactive.ts` and `headless.ts` hand it. The rows
	// above exercise only the fallback the engine keeps for callers with no tool
	// objects; this runs the form production uses, so a broken collector cannot
	// pass unnoticed (an empty set would deny every tool, a name mangled on the
	// way would deny that one).
	test("the set the app derives from the live tools keeps every row's answer", () => {
		const declared = collectReadOnlyToolNames(appTools());
		expect(declared.size).toBeGreaterThan(0);
		for (const [name, readOnly] of TOOLS) {
			const { behavior } = evaluatePermissions(
				name,
				{},
				{ mode: "plan", sandbox: "workspace-write", rules: [], cwd: CWD, readOnlyToolNames: declared },
			);
			expect(behavior === "deny").toBe(!readOnly);
		}
	});
});
