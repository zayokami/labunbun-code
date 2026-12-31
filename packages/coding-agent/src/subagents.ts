/**
 * Subagents: agent definitions (frontmatter .md) + the tools that run nested
 * AgentSessions — Task spawns one, SendMessage continues or nudges one,
 * TaskStop cancels one. A subagent's conversation lives in this process only:
 * what reaches the parent's session file is a start/end entry around each run,
 * with the final report text. The conversation itself is not written down, so
 * a subagent cannot be revived after the process ends.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type AgentEndReason,
	AgentSession,
	type AnyTool,
	buildTool,
	collectReadOnlyToolNames,
	evaluatePermissions,
	type NetworkAxis,
	type PermissionMode,
	type PermissionRule,
	type SandboxMode,
	type SessionStore,
	type SpillWriter,
	type ToolResult,
} from "@labunbun/agent";
import type { Model, StreamFn, ThinkingLevel, ToolResultMessage, Usage } from "@labunbun/ai";
import { textContent } from "@labunbun/ai";
import { type PermissionReply, replyAllowed, replyDenyMessage } from "@labunbun/tui";
import { z } from "zod";
import { type CompactionTuning, createCompactionWiring } from "./compaction-wiring.ts";
import type { UsageSeat } from "./cost-tracker.ts";
import { wrapIntentTools } from "./dev-intent.ts";
import { buildDevPlaybookPlan, devLearningRoot, recordDevRun } from "./dev-learning.ts";
import { devSeatDefinitions } from "./dev-seats.ts";
import type { RoleName } from "./model-roles.ts";
import { supportsOutputSchema } from "./output-schema.ts";
import { isProjectTierTrusted } from "./project-trust.ts";
import type { PathRuleInjector } from "./rule-paths.ts";
import { subagentSourceLabel } from "./subagent-commands.ts";
import { SUBAGENT_END_KIND, SUBAGENT_START_KIND } from "./subagent-ledger.ts";
import { MAX_RETAINED_SUBAGENTS, type SubagentHandle, SubagentRegistry } from "./subagent-registry.ts";
import { writeToolOutput } from "./tool-output.ts";
import { parseJsonCandidates, structuredAnswerInstruction, validateWorkflowSchema } from "./workflow-schema.ts";
import {
	createWorkflowWorktree,
	removeWorkflowWorktreeIfUnchanged,
	type WorkflowWorktree,
} from "./workflow-worktree.ts";

export interface AgentDefinition {
	agentType: string;
	whenToUse: string;
	/** Tool names the agent may use; undefined = inherit all. */
	tools?: string[];
	model?: string;
	maxTurns?: number;
	source: "builtin" | "user" | "project" | "hidden";
	home?: string;
	/**
	 * Markdown body after the frontmatter — the subagent's system prompt. This
	 * is where a hand-written agent says what it is actually for, so dropping it
	 * silently turned every custom agent into its own one-line description.
	 */
	body?: string;
}

/**
 * System prompt for a subagent: the definition's body when it has one, and the
 * generic fallback otherwise. Exported so the fallback wording is pinned by a
 * test rather than re-derived at each call site.
 */
export function agentSystemPrompt(definition: AgentDefinition): string {
	return (
		definition.body ??
		`You are ${definition.agentType}, a focused subagent. ${definition.whenToUse}\nComplete the task and report results concisely.`
	);
}

/**
 * The rules every worker runs under, whichever definition it was spawned as.
 *
 * A subagent gets the definition's body and the shared environment, not the
 * parent's `# Autonomy` or `# Doing tasks` sections — a deliberate split, since
 * a worker's output is a report to the parent rather than a conversation with
 * the user. Without this block, the one thing its context never says is that no
 * user is reachable: a model with an `AskUserQuestion` habit would either stall
 * or hand the decision back in prose that nothing reads as a question.
 *
 * It also repeats the two claims the parent's prompt makes, because a worker
 * does not inherit them: the permission boundary is unchanged here, and a
 * report has to rest on evidence the parent can check. The last line is the
 * contract that makes the report usable — findings, verification, and decisions
 * the parent still owes.
 *
 * Appended by the spawner rather than folded into a host's prompt composition,
 * because this is a property of being a subagent and not of any one host: a
 * custom `systemPromptFor` still gets it.
 */
const SUBAGENT_WORKING_RULES = [
	"",
	"# Working as a subagent",
	"- No user is reachable from this context. Decide the reversible steps yourself and state each assumption in your report; if a decision is genuinely the user's, report it to the parent instead of asking.",
	"- Permission prompts, sandbox limits and deny rules apply here unchanged. A denial is a blocker to report, not a route to try another tool.",
	"- Stay inside the task and the files it names. Do not widen scope, edit a file another worker owns, or start work the task did not ask for.",
	"- If you changed code, run a real check and put its result in the report. A report without evidence is a claim, not a result.",
	"- Close with what you found or changed, how it was checked, and anything the parent must decide.",
].join("\n");

/** Split a frontmatter `.md` into its key/value header and its markdown body. */
export function parseFrontmatter(content: string): { data: Record<string, string>; body: string } {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	if (!match) return { data: {}, body: content };
	const data: Record<string, string> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx === -1) continue;
		data[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
	}
	return { data, body: content.slice(match[0].length) };
}

function loadDefinitionsFromDir(dir: string, source: "user" | "project"): AgentDefinition[] {
	const out: AgentDefinition[] = [];
	if (!existsSync(dir)) return out;
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const name = entry.name;
			// A symlinked definition is not a definition: following it could pull
			// an arbitrary outside file into a system prompt.
			if (!entry.isFile() || !name.endsWith(".md")) continue;
			try {
				const { data, body } = parseFrontmatter(readFileSync(join(dir, name), "utf8"));
				const agentType = data.name ?? data.agent ?? name.replace(/\.md$/, "");
				if (!agentType) continue;
				out.push({
					agentType,
					whenToUse: data.description ?? data.whenToUse ?? "",
					tools: data.tools ? data.tools.split(",").map((t) => t.trim()) : undefined,
					model: data.model || undefined,
					maxTurns: data.maxTurns ? Number(data.maxTurns) : undefined,
					source,
					body: body.trim() || undefined,
				});
			} catch (error) {
				// One unreadable file used to vanish from the list with nothing said,
				// which reads as "no such agent" at the one moment the user is
				// wondering where their definition went.
				console.error(
					`Warning: could not read agent definition ${join(dir, name)}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	} catch (error) {
		console.error(
			`Warning: could not list agent definitions in ${dir}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return out;
	}
	return out;
}

function projectAgentDefinitions(cwd: string): AgentDefinition[] {
	return loadDefinitionsFromDir(join(cwd, ".labunbun", "agents"), "project");
}

/**
 * The user tier always, the project tier only once this directory is trusted.
 *
 * An agent definition becomes the system prompt of every subagent spawned from
 * it, so a repository that ships one is a repository that writes the agent's
 * instructions — see `project-trust.ts` for why that needs one approval, and for
 * why the ledger sits outside the working tree.
 */
export function loadAgentDefinitions(cwd: string, home = homedir()): AgentDefinition[] {
	const project = isProjectTierTrusted(cwd, "agents", home) ? projectAgentDefinitions(cwd) : [];
	return [
		...devSeatDefinitions(home),
		...loadDefinitionsFromDir(join(home, ".labunbun", "agents"), "user"),
		...project,
	];
}

/**
 * The project definitions the trust gate is holding back, for a dialog to offer.
 *
 * Read through the same reader as the loader, so a listing and the thing a user
 * then approves cannot disagree about what is there.
 */
export function withheldProjectAgents(cwd: string, home = homedir()): AgentDefinition[] {
	if (isProjectTierTrusted(cwd, "agents", home)) return [];
	return projectAgentDefinitions(cwd);
}

export interface TaskToolContext {
	streamFn: StreamFn;
	/**
	 * The parent session's model, read at the call.
	 *
	 * A reader rather than a value because `/model` swaps it mid-session: a
	 * subagent spawned afterwards has to run on the model the user chose. The
	 * staleness would not be cosmetic — the subagent's own compaction threshold
	 * is computed from this model's window, so a captured one compacts at the
	 * window the session left behind.
	 */
	model: () => Model;
	/**
	 * `settings.roles.light`, when the host has one: where subagents run unless
	 * their own definition names a model.
	 *
	 * The precedence runs definition first, then the role, then the parent's
	 * model: a definition's `model:` is one agent's deliberate choice, the role
	 * is the seat's default, and the parent is what a host with no light role
	 * has always done. Read at the call like `model` above, for the same reason.
	 */
	lightModel?: () => Model | undefined;
	/**
	 * Resolve an agent definition's `model:` frontmatter to a model, or undefined
	 * when the name means nothing — a definition left in a directory after its
	 * model was retired is a fallback, not a failed spawn.
	 */
	resolveModel?: (ref: string) => Model | undefined;
	/**
	 * Build a fresh path-rule injector for the directory a subagent runs in.
	 * Each run gets its own attached set so two workers do not consume each
	 * other's rules; the host supplies the loaded rules (already gated by its
	 * own cwd trust), and the injector resolves relative globs against the
	 * workspace the run actually uses.
	 */
	pathRulesFor?: (cwd: string) => PathRuleInjector | undefined;
	/**
	 * The worker tool table, read at the call like `model` above: a server that
	 * gains a tool mid-session, or a server approved after it, has to reach a
	 * subagent spawned afterwards. The host hands a getter over its live
	 * connections rather than the list it started with — a captured one would
	 * freeze the table at process start, and the tool would be one the subagent
	 * can never call.
	 */
	allTools: () => AnyTool[];
	/**
	 * The worker tool table bound to a specific workspace, for a spawn whose
	 * cwd differs from the parent's (a worktree-isolated Workflow or Task call).
	 * Hosts rebuild the cwd-bound built-ins for that workspace and keep the
	 * parent's table otherwise. Absent: the parent's tools are used as they are.
	 */
	toolsForCwd?: (cwd: string) => AnyTool[];
	/** Root under which Task worktree-isolated spawns create their checkouts. */
	worktreesRoot?: string;
	/**
	 * The parent session's own cwd. Workflow spawns pass the worktree as their
	 * scope, so spill files and the base table still key off the parent the
	 * tools were built around unless the host says otherwise.
	 */
	parentCwd?: string;
	/** Read at the call: a definition approved mid-session joins the list. */
	definitions: () => AgentDefinition[];
	home?: string;
	/** Read at the call: `/resume` swaps the session a sidechain is written into. */
	store?: () => SessionStore | undefined;
	systemPromptFor?: (agent: AgentDefinition, model: Model, cwd: string) => string;
	/** Read at the call: the parent's mode follows EnterPlanMode and `/resume`. */
	permissionMode?: () => PermissionMode | undefined;
	/**
	 * The other axis, read at the same moment. Inherited for the same reason the
	 * mode is: a subagent that ran confined while its parent ran unconfined would
	 * be the one place in the system where the sandbox is not what the user
	 * picked. `undefined` means the subagent's own default, which is confined.
	 */
	sandbox?: () => SandboxMode | undefined;
	/**
	 * The parent's YOLO flag, read at the same call.
	 *
	 * A live getter rather than a boolean copied at spawn: `/yolo off`, a mode
	 * change that clears it, or a worker spawned while it was on and evaluated
	 * after it was off would all be answered from a stale snapshot. Workers
	 * cannot enable it — they have no command and no phrase surface; they only
	 * inherit whether the session they belong to is in it.
	 */
	yolo?: () => boolean | undefined;
	/**
	 * The third axis, read at the same moment and for the same reason. A
	 * subagent that reached the network while its parent was `restricted` would
	 * make every allow-list entry in `settings.networkDomains` advisory, and the
	 * parent is the thing a user thinks of as the session — a subagent is an
	 * implementation detail of a tool call.
	 */
	network?: () => NetworkAxis | undefined;
	/**
	 * How hard the subagent should think, read at the same moment as the axes
	 * above and inherited for the same reason: a subagent is an implementation
	 * detail of a tool call, and a session the user set to `high` that quietly
	 * ran its research at the model's default would be deciding that per call
	 * rather than per user. `undefined` leaves it to the model, exactly as on
	 * the parent.
	 */
	thinkingLevel?: () => ThinkingLevel | undefined;
	/**
	 * Whether a subagent may use the provider's own web tools. Inherited from
	 * the parent like `thinkingLevel`, and read at the call for the same reason:
	 * a research subagent is where a search is most useful, and the setting the
	 * user turned on belongs to the session that spawned it.
	 */
	webTools?: () => boolean | undefined;
	/** Resolved fresh per call so session-scoped allow rules added mid-conversation apply to new subagents. */
	getPermissionRules?: () => PermissionRule[];
	/**
	 * Where a subagent's own context management is announced. A subagent that
	 * summarizes its conversation does so out of sight of both the user and the
	 * parent session — this is the only line that says it happened.
	 */
	report?: (text: string) => void;
	/** `settings.trimOldToolResults`, passed through to the subagent's own manager. */
	trimOldToolResults?: boolean;
	/**
	 * `settings.compaction`, passed through whole: a subagent manages its own
	 * context, and one compacting by different rules than the session that
	 * spawned it — a different summarizer, a different trigger line — would be a
	 * second policy nobody chose.
	 */
	compactionTuning?: CompactionTuning;
	/**
	 * Where a subagent's token usage goes — one call per completed turn, with
	 * the seat label it is booked under.
	 *
	 * A subagent's conversation never reaches the parent's transcript, so no
	 * message in it records what the run spent; without this hook that spend is
	 * booked nowhere. The label says what produced it: kind "subagent", and the
	 * role whose seat answered (`light`) when a seat did — a run on its
	 * definition's own model or on the parent's model has no role to name.
	 * Absent (an embedder, a test), nothing is booked, which is what every host
	 * did before the hook existed.
	 */
	onUsage?: (provider: string, modelId: string, usage: Usage, seat: UsageSeat) => void;
	/**
	 * Is the seat this run answers on already over its ceiling? A refusal
	 * sentence when it is, `null` when the run may spend.
	 *
	 * The host answers from its own accounting, because only it has it: a
	 * subagent books its turns through `onUsage` and nothing ever hands the
	 * total back, the way the session loop's own `AgentDeps.checkBudget` reads
	 * the host's ledger before every request of its own. Asked at all three
	 * doors into a subagent run: a fresh spawn (before a request can be paid
	 * for), a finished handle continued by SendMessage, and — after the
	 * booking of a live run's turn — the crossing that happened mid-run, which
	 * aborts that subagent and nothing else. Read at the call, like every
	 * other reader here: the number moves between one door and the next.
	 * Absent (an embedder, a test), no door is gated, which is what every host
	 * did before the hook existed.
	 */
	budgetGate?: (role: RoleName) => string | null;
	/**
	 * Where the host wants lifecycles recorded, when it wants to see them.
	 *
	 * Injected rather than returned so a caller with nothing to observe — a
	 * test, an embedder — keeps the exact call it had: no registry named means
	 * a private one, and the tools behave identically either way.
	 */
	registry?: SubagentRegistry;
	/**
	 * Where a subagent's "ask" goes when the session has a permission queue:
	 * the ask joins the session's own dialog, labeled with the subagent that
	 * raised it, and the boolean answer comes back as the verdict. Absent — a
	 * `-p` run, a test — an ask fails closed, which is what every subagent did
	 * before this funnel existed. `signal` is the subagent run's own: the queue
	 * may use it to withdraw the ask the moment the run is stopped.
	 */
	requestPermission?: (
		toolName: string,
		input: unknown,
		source: string,
		signal?: AbortSignal,
	) => Promise<PermissionReply>;
}

/** What a spawn reads from the call it runs under: where, and the cancel that ends it. */
export interface SubagentSpawnScope {
	/** The working directory the nested session runs in. */
	cwd: string;
	/**
	 * The caller's cancel, when there is one. Absent for a retry — a person's
	 * restart is not a tool call inside a turn — which is stopped through the
	 * handle instead (the same abort `/subagents stop` and TaskStop send).
	 */
	signal?: AbortSignal;
}

/**
 * Terms one caller wants for a single run that the model's Task call cannot
 * express: the workflow runner picks a model per call, runs in a worktree, and
 * asks for a JSON answer. Absent fields fall back to the usual precedence, so
 * a workflow call with no options is exactly a Task call.
 */
export interface SubagentRunOptions {
	/** A model chosen by the caller, ahead of the definition's model and the seats. */
	model?: Model;
	/** Where this run's session works; defaults to the scope's cwd. */
	cwd?: string;
	/** Appended after the definition's system prompt. */
	systemPromptSuffix?: string;
	/** A JSON Schema the final answer must match. */
	outputSchema?: Record<string, unknown>;
	/** A thinking level for this run, ahead of the session's reader. */
	thinkingLevel?: ThinkingLevel;
}

/** The parts of a Task call a programmatic spawn speaks in. */
export interface SubagentRunRequest {
	description: string;
	prompt: string;
	subagentType?: string;
	maxTurns?: number;
}

/**
 * One programmatic run's full outcome. `result` is what a Task call would have
 * returned; the rest is the material a workflow journal records — the report,
 * the parsed answer when a schema was requested, and why the run ended.
 */
export interface SubagentRunResult {
	result: ToolResult;
	/** The final assistant text, before any structured-output parsing. */
	report: string;
	/** The validated answer when a schema was requested and satisfied. */
	structured?: unknown;
	/** Why the answer did not satisfy the schema, after the one retry. */
	structuredError?: string;
	reason?: AgentEndReason;
	sidechainId?: string;
}

/**
 * What a person watching the fleet can do beyond reading the listing: end a
 * run, repeat one that ended badly, and run one the way a workflow needs.
 *
 * The mechanics are the tools' own — `stop` is the TaskStop halt, `retry` and
 * `spawn` are the Task spawn — because a control surface with its own copy of
 * either is a control surface that drifts from the thing it claims to do.
 */
export interface SubagentControl {
	/**
	 * End a subagent's run. A live run is aborted; a finished handle is only
	 * marked never-resumed. Returns whether the run was live when this landed.
	 */
	stop(handle: SubagentHandle): boolean;
	/**
	 * Run the handle's original task again as a fresh subagent: new id, new
	 * conversation, same prompt and same terms. `onSpawned` fires with the new
	 * handle once it is registered and before the first request goes out; the
	 * returned promise settles with the run's result when it ends.
	 */
	retry(
		handle: SubagentHandle,
		scope: SubagentSpawnScope,
		onSpawned?: (handle: SubagentHandle) => void,
	): Promise<ToolResult>;
	/**
	 * Run one subagent under caller-chosen terms and return the whole outcome,
	 * not only the text a tool result would carry. This is the workflow runner's
	 * way in: it needs the reason and the parsed answer for its journal.
	 */
	spawn(
		request: SubagentRunRequest,
		scope: SubagentSpawnScope,
		options?: SubagentRunOptions,
	): Promise<SubagentRunResult>;
}

export const GENERAL_PURPOSE: AgentDefinition = {
	agentType: "general-purpose",
	whenToUse: "General-purpose agent for researching questions and executing multi-step tasks",
	source: "builtin",
};

/**
 * The agent types there are, as the model reads them to pick one.
 *
 * `subagent_type` used to be a bare string with nothing, anywhere, naming the
 * types that exist: a definition's `whenToUse` was parsed, listed by `/agents`
 * and then never shown to the one caller that has to choose between them, so a
 * session shipping a `researcher` agent could only reach it by guessing the name
 * and reading the error the guess earned. Built once, when the tool is built,
 * because the wire tool list is frozen for the session to keep the prompt prefix
 * cacheable (`session.ts`): a definition approved mid-session is reachable by
 * name — the tool resolves it at the call — but is advertised from the next
 * start.
 */
export function agentCatalogue(definitions: AgentDefinition[]): string {
	return [GENERAL_PURPOSE, ...definitions]
		.map((definition) =>
			definition.whenToUse ? `- ${definition.agentType}: ${definition.whenToUse}` : `- ${definition.agentType}`,
		)
		.join("\n");
}

/**
 * The subagent tools, sharing one registry, in a fixed order: Task, then
 * SendMessage, then TaskStop — and the user-side `control` over the same fleet.
 *
 * They are created together because the id a Task call returns is the only way
 * back to the session behind it: an id nobody holds a map for is an id that
 * means nothing, so the tools and the controls must see the same map.
 */
export function createSubagentTools(ctx: TaskToolContext): [AnyTool, AnyTool, AnyTool, SubagentControl] {
	/**
	 * The shared table of handles, addressable until evicted: the host's own
	 * when it injected one to watch, a private one nobody reads otherwise.
	 */
	const registry = ctx.registry ?? new SubagentRegistry();

	/**
	 * The seat label per handle. `runPrompt` is shared by Task and SendMessage
	 * and sees only the handle, so the label computed at the spawn travels
	 * beside it rather than through the signature — and a continued subagent
	 * books under the seat it was spawned on, not the caller's.
	 */
	const seats = new WeakMap<SubagentHandle, UsageSeat>();

	/**
	 * Run one prompt on a handle, and mark where the run left it.
	 *
	 * Shared by Task and SendMessage so the mechanics cannot drift: in both
	 * cases the caller's cancel has to stop the nested session, or of the two
	 * things Esc means only the outer one happens — the reported bug was a
	 * subagent that kept streaming after the user cancelled, holding the
	 * parent's tool batch open.
	 *
	 * `events` is the caller's, not the run's: a throw out of prompt() leaves
	 * the caller holding what the subagent did before it died, and the ledger
	 * entry written on the way out needs those events whichever way the run
	 * ends.
	 */
	const runPrompt = async (
		handle: SubagentHandle,
		text: string,
		signal: AbortSignal,
		events: string[],
	): Promise<AgentEndReason> => {
		// A stopped handle is never run again. Its callers check this too, but a
		// stop can land between that check and this entry, and reviving the handle
		// here would undo the never-resume verdict the stop recorded.
		if (handle.state === "stopped") return "aborted";
		const unsubscribe = handle.session.on((event) => {
			if (event.type === "tool_execution_end") {
				events.push(`${event.toolName}: ${event.result.isError ? "error" : "ok"}`);
			}
			if (event.type === "turn_end") {
				// The run's own spend, booked where the host listens: the subagent's
				// transcript is not kept, so no later reader could cost it.
				const seat = seats.get(handle);
				if (seat) ctx.onUsage?.(event.message.provider, event.message.model, event.message.usage, seat);
				// The running gate, after the booking above, which is what makes it
				// see the crossing: the spend that just landed may be the one that
				// took the seat over its ceiling. The abort ends this subagent's run
				// — the handle's own session, what `/subagents stop` sends — not the
				// parent's, and the sentence is said out loud because the ending
				// that reaches the parent otherwise reads only "aborted".
				if (seat?.role) {
					const refusal = ctx.budgetGate?.(seat.role);
					if (refusal) {
						ctx.report?.(refusal);
						handle.session.abort();
					}
				}
			}
		});
		const onAbort = () => handle.session.abort();
		// A continuation or a schema retry re-enters this same handle. The last
		// run's verdict is not this run's: left in place, a stop that lands during
		// the new run reports the old "completed" through `subagentStatus`, and a
		// cancelled continuation reads as finished work.
		handle.state = "live";
		handle.endReason = undefined;
		handle.finishedAt = undefined;
		handle.endedAt = 0;
		signal.addEventListener("abort", onAbort, { once: true });
		// A throw out of prompt() is a failure ending too: the registry hears
		// about every end, not only the ones that come back politely.
		let outcome: AgentEndReason = "error";
		try {
			const promptPromise = handle.session.prompt(text);
			// The cancel can land before prompt() created its controller, where
			// abort() is a no-op on a null controller; re-check now that one exists.
			if (signal.aborted) handle.session.abort();
			outcome = await promptPromise;
			return outcome;
		} finally {
			signal.removeEventListener("abort", onAbort);
			unsubscribe();
			// A TaskStop during the run has already moved the state, and its
			// verdict — never resumed — outranks the run simply ending. That
			// precedence lives in the registry, where both endings arrive.
			registry.finish(handle, outcome);
		}
	};

	/** The subagent's last piece of prose: what the parent reads as the result. */
	const finalReport = (session: AgentSession): string => {
		const finalAssistant = [...session.messages].reverse().find((m) => m.role === "assistant");
		return finalAssistant && finalAssistant.role === "assistant"
			? finalAssistant.content
					.filter((b) => b.type === "text")
					.map((b) => b.text)
					.join("\n")
			: "(no response)";
	};

	/**
	 * Read a structured answer out of the final prose: parse every candidate,
	 * then check. Both failures mean the same thing to the caller — the run
	 * produced no usable object — and the message is worded for the retry that
	 * follows it. A prose example and the real answer can both be valid JSON, so
	 * the schema is what chooses: exactly one candidate that validates is the
	 * answer, and two are reported as ambiguous rather than silently taking the
	 * example that came first.
	 */
	const readStructured = (schema: Record<string, unknown>, text: string): { value?: unknown; error?: string } => {
		const parsed = parseJsonCandidates(text);
		if ("error" in parsed) return { error: parsed.error };
		const matches = parsed.values.filter((value) => validateWorkflowSchema(schema, value).length === 0);
		if (matches.length === 1) return { value: matches[0] };
		if (matches.length > 1) {
			return {
				error:
					"the answer contained more than one JSON value that matches the schema, so which one was meant " +
					"is ambiguous; reply with only the JSON value",
			};
		}
		// Nothing satisfied the schema: the first candidate's problems are the
		// concrete complaint the retry needs.
		const problems = validateWorkflowSchema(schema, parsed.values[0]);
		return { error: problems.slice(0, 8).join("; ") };
	};

	/**
	 * The line that makes a result addressable. A tool result is the only
	 * channel the parent model reads — an id kept anywhere else would be an id
	 * the model has never seen — so every result that ran or ended a subagent
	 * carries it, and SendMessage and TaskStop take it as their argument.
	 */
	const idLine = (sidechainId: string): string => `[subagent id: ${sidechainId}]`;

	const unknownHandle = (sidechainId: string): ToolResult => ({
		content: [
			textContent(
				`Unknown or expired subagent: ${sidechainId}. Only the last ${MAX_RETAINED_SUBAGENTS} finished ` +
					"subagents stay addressable, and their conversations are not written down — a subagent " +
					"cannot be revived; start a new Task instead.",
			),
		],
		isError: true,
	});

	/**
	 * The Task call's input. One schema for both callers — the tool the model
	 * invokes and a retry of a call that already happened — so the two cannot
	 * disagree about what a Task call is.
	 */
	const taskInputSchema = z.object({
		description: z.string().describe("A short (3-5 word) description of the task"),
		prompt: z.string().describe("The complete task for the agent to perform"),
		subagent_type: z.string().optional().describe('One of the agent types listed above (default "general-purpose")'),
		max_turns: z.number().int().positive().optional(),
		isolation: z
			.enum(["worktree"])
			.optional()
			.describe("Run in a detached git worktree at HEAD; changed worktrees are kept and reported"),
	});

	/**
	 * Spawn: a nested AgentSession per invocation, addressable by its id line.
	 *
	 * The body behind both ways in — the model's Task call and a person's
	 * `/subagents retry` — so the two cannot drift about what a spawn is.
	 * `onSpawned` fires with the handle once it is registered and before the
	 * first request goes out: the tool result only exists when the run ends,
	 * and a retry wants to print the new id while the run is still going.
	 *
	 * What a spawn reads from its call is where it runs (`cwd`) and the cancel
	 * that ends it (`signal`); a spawn with no signal — a retry — is ended
	 * through the handle instead, which sends the same abort TaskStop sends.
	 */
	const spawnSubagent = async (
		input: z.infer<typeof taskInputSchema>,
		scope: SubagentSpawnScope,
		onSpawned?: (handle: SubagentHandle) => void,
		run?: SubagentRunOptions,
	): Promise<SubagentRunResult> => {
		/** A spawn that never became a handle: the caller gets the refusal, not a run. */
		const refused = (message: string): SubagentRunResult => ({
			result: { content: [textContent(message)], isError: true },
			report: "",
		});
		const definitions = [GENERAL_PURPOSE, ...ctx.definitions()];
		const requested = input.subagent_type ?? "general-purpose";
		const definition = definitions.find((d) => d.agentType === requested);
		if (!definition) {
			const available = definitions.map((d) => d.agentType).join(", ");
			return refused(`Unknown agent type: ${requested}. Available: ${available}`);
		}

		// A spawn always has a cancel to hand the nested run. A retry has no
		// caller tool call holding one, so it gets a signal that never fires:
		// the way to end a retried run is `/subagents stop` (or TaskStop),
		// which aborts the session through the handle.
		const signal = scope.signal ?? new AbortController().signal;
		// Sidechain persistence: record start + final transcript in the parent tree.
		const sidechainId = `sidechain-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

		// A definition may name its own model. One that no longer resolves falls
		// back to the session's — said out loud, because a subagent quietly
		// running on a different model than its definition asks for is the kind
		// of thing that gets diagnosed as the model having a bad day.
		const named = definition.model;
		const resolved = named ? ctx.resolveModel?.(named) : undefined;
		if (named && !resolved) {
			ctx.report?.(`[${definition.agentType}] Unknown model "${named}" — running on the session model instead.`);
		}
		// The seat, in precedence order: the definition's own model, then the
		// light role's, then the parent's. The role cannot fail here the way the
		// definition can — `resolveRoles` already dropped a light model that did
		// not resolve or had no key — so a misconfigured light seat is a warning
		// at startup, not a line per spawn.
		const light = ctx.lightModel?.();
		// A workflow's per-call model outranks every default: it was chosen for
		// this call, and silently running something else would make the script's
		// `model` option a suggestion.
		const model = run?.model ?? resolved ?? light ?? ctx.model();
		// The label this run's usage is booked under: the kind says a subagent
		// spent it, and the role names the seat only when the seat answered — a
		// definition's own model, a caller's choice and the parent's are not role
		// seats.
		const seat: UsageSeat = {
			kind: "subagent",
			role: !run?.model && !resolved && light ? "light" : undefined,
		};
		// The spending gate, before the run exists: a seat already over its
		// ceiling must not send anything, and the refusal is a tool result
		// because the model that ordered the work is the reader who has to do
		// something else (a smaller task, or a budget it asks the user to raise).
		if (seat.role) {
			const refusal = ctx.budgetGate?.(seat.role);
			if (refusal) return refused(`${refusal}\n\nNo subagent was started.`);
		}
		let runCwd = run?.cwd ?? scope.cwd;
		// A Task-level worktree isolation creates its checkout before the nested
		// session exists (the session's cwd is fixed at construction). Workflow's
		// run.cwd path already points at a worktree created by the workflow runner.
		let taskWorktree: WorkflowWorktree | undefined;
		if (input.isolation === "worktree" && !run?.cwd) {
			const worktreesRoot = ctx.worktreesRoot ?? join(homedir(), ".labunbun", "worktrees");
			try {
				taskWorktree = await createWorkflowWorktree({
					cwd: scope.cwd,
					dest: join(worktreesRoot, `task-${sidechainId}`),
				});
				runCwd = taskWorktree.path;
				for (const warning of taskWorktree.warnings ?? []) ctx.report?.(`[${definition.agentType}] ${warning}`);
			} catch (error) {
				return refused(error instanceof Error ? error.message : String(error));
			}
		}
		const promptCwd = ctx.parentCwd ?? scope.cwd;
		const firstPrompt = runCwd !== promptCwd ? `Working directory: ${runCwd}\n\n${input.prompt}` : input.prompt;
		const subagentPathRules = ctx.pathRulesFor?.(runCwd);
		const allTools = ctx.toolsForCwd ? ctx.toolsForCwd(runCwd) : ctx.allTools();
		const selectedTools = definition.tools ? allTools.filter((t) => definition.tools?.includes(t.name)) : allTools;
		const devHome = ctx.home ?? definition.home;
		const tools =
			definition.source === "hidden"
				? wrapIntentTools(selectedTools, {
						cwd: runCwd,
						root: devHome ? devLearningRoot(devHome) : undefined,
						agent: definition.agentType,
						allowWrite: (path) => {
							const mode = ctx.permissionMode?.();
							if (!mode) return false;
							const decision = evaluatePermissions(
								"Edit",
								{ file_path: path, old_string: "", new_string: "" },
								{
									mode,
									sandbox: ctx.sandbox?.() ?? "workspace-write",
									rules: ctx.getPermissionRules?.() ?? [],
									cwd: runCwd,
									yolo: ctx.yolo?.() ?? false,
								},
							);
							return decision.behavior === "allow";
						},
					})
				: selectedTools;
		// The subagent's plan gate reads the same declaration the parent's does.
		// Computed from this definition's tool list, not the parent's: a plan-mode
		// subagent restricted to read tools should not inherit an answer about
		// tools it does not have.
		const readOnlyToolNames = collectReadOnlyToolNames(tools);
		const store = ctx.store?.();
		const permissionMode = ctx.permissionMode?.();
		const sandbox = ctx.sandbox?.();
		const network = ctx.network?.();

		/** What the subagent did to its own context; lives on its handle so
		 *  continuations can record what each run added. */
		const notes: string[] = [];
		// A subagent has a context window of its own and can fill it: a research
		// task that reads a repository is exactly the shape that does. It has no
		// store — a subagent's transcript is kept as start/end entries, not as a
		// conversation to resume — so its compactions are recorded nowhere and
		// reported here instead.
		//
		// The spill root follows the parent cwd the inherited tools were built
		// around, not `runCwd`: a workflow's runCwd can be a worktree, whose
		// tool-output root the parent's Read does not allow. A preview the
		// subagent reads is a path its own inherited Read must be able to open,
		// and that is the root the tools were given. No session id exists here,
		// so the files land under `unassigned` and age out with the rest.
		const spillCwd = ctx.parentCwd ?? scope.cwd;
		const spillOutput: SpillWriter = (request) => writeToolOutput(request, { cwd: spillCwd, sessionId: undefined });
		const subagentWiring = createCompactionWiring({
			model,
			store: undefined,
			streamFn: ctx.streamFn,
			trimOldToolResults: ctx.trimOldToolResults,
			tuning: ctx.compactionTuning,
			spillOutput,
			// The summary call is part of this run's spend even though its message
			// never enters the subagent's transcript — the same reason every turn
			// is booked at `turn_end`, one request further out. The seat is the
			// one this run answers on, which is where the host's light ceiling
			// has to see the compaction too.
			onSummaryUsage: (provider, modelId, usage) => ctx.onUsage?.(provider, modelId, usage, seat),
			report: (text) => {
				notes.push(text);
				ctx.report?.(`[${definition.agentType}] ${text}`);
			},
			onContextReduced: () => subagentPathRules?.reset(),
			onCompactionDone: () => subagentPathRules?.reset(),
		});

		const devPlaybook =
			definition.source === "hidden"
				? buildDevPlaybookPlan(definition.agentType, input.prompt, { home: ctx.home ?? definition.home })
				: undefined;
		const systemPrompt = [
			ctx.systemPromptFor?.(definition, model, promptCwd) ?? agentSystemPrompt(definition),
			devPlaybook?.text,
			// Every spawn, including one whose caller supplied a whole prompt: the
			// contract is about being a worker, and a caller that replaces the role
			// does not make a user reachable.
			SUBAGENT_WORKING_RULES,
			run?.systemPromptSuffix,
			// Appended even when the wire carries the schema natively: the request
			// field says what the shape must be, and this says that the answer is
			// data rather than a note to a person.
			run?.outputSchema ? structuredAnswerInstruction(run.outputSchema) : undefined,
		]
			.filter((part): part is string => typeof part === "string" && part !== "")
			.join("\n");
		const subSession = new AgentSession({
			model,
			systemPrompt,
			tools,
			maxTurns: input.max_turns ?? definition.maxTurns,
			cwd: runCwd,
			permissionMode,
			sandbox,
			network,
			// The wire either has the field or it does not; a wire without it still
			// gets the instruction above and the parse after the run.
			outputSchema: run?.outputSchema && supportsOutputSchema(model.api) ? run.outputSchema : undefined,
			deps: {
				streamFn: ctx.streamFn,
				...(subagentPathRules
					? {
							hooks: {
								afterToolCall: async (toolName: string, input: unknown, result: ToolResultMessage) =>
									subagentPathRules.apply(toolName, input, result),
							},
						}
					: {}),
				// The tool pipeline's own cuts spill too, under the same root: a
				// result the tool's limit or the round budget truncates is still
				// recoverable from the preview it shows.
				spillOutput,
				// The parent's reader, not its current answer: a `/think` that lands
				// while the subagent runs is seen by the subagent's next request,
				// which is the same call-time shape the axes above travel by. A
				// caller that named a level owns it for this run only.
				thinkingLevel: run?.thinkingLevel ? () => run.thinkingLevel : ctx.thinkingLevel,
				// The parent's opt-in, read per request; a subagent is the caller
				// most likely to need the web, and it is still the same user's switch.
				webTools: ctx.webTools,
				checkCompaction: subagentWiring.checkCompaction,
				// Subagents inherit the parent's rules; an "ask" goes up to the
				// session's own queue when the host wired the funnel, labeled with
				// this subagent so the person answering knows who is asking. A host
				// without a dialog — a `-p` run, a test — gets no funnel, and there
				// an ask fails closed rather than hanging or auto-allowing.
				canUseTool: permissionMode
					? async (toolName, permInput, permCtx) => {
							const decision = evaluatePermissions(toolName, permInput, {
								mode: permCtx.mode,
								sandbox: permCtx.sandbox,
								rules: ctx.getPermissionRules?.() ?? [],
								cwd: runCwd,
								readOnlyToolNames,
								yolo: ctx.yolo?.() ?? false,
							});
							if (decision.behavior !== "ask") return decision;
							const ask = ctx.requestPermission;
							if (!ask) {
								return {
									behavior: "deny",
									message:
										decision.message ?? `Permission required for ${toolName} (subagents cannot prompt interactively)`,
								};
							}
							// The record says `waiting` for exactly as long as the ask is
							// up: the run is alive but not progressing, and that is the
							// one thing a person watching the listing needs to see. The
							// signal travels along so the queue can withdraw the ask the
							// moment the run is stopped, abort included.
							registry.askStarted(handle);
							try {
								const reply = await ask(toolName, permInput, subagentSourceLabel(handle), permCtx.signal);
								if (replyAllowed(reply)) return { behavior: "allow" };
								// The session's own words for this, so a denial reads the
								// same wherever it was decided — including the sentence the
								// user typed into the fourth option.
								return { behavior: "deny", message: replyDenyMessage(reply) };
							} finally {
								registry.askEnded(handle);
							}
						}
					: undefined,
			},
		});

		const handle: SubagentHandle = {
			sidechainId,
			agentType: definition.agentType,
			// The description the tool has always asked for, finally used for
			// what it was always good for: a one-line label for the listing.
			// Folded and trimmed so a listing stays one line per row.
			title: input.description.replace(/\s+/g, " ").trim() || "(no description)",
			// Kept whole, so a retry re-asks the same question on the same
			// terms: the prompt, and the cap the call set if it set one.
			prompt: input.prompt,
			maxTurns: input.max_turns,
			startedAt: Date.now(),
			session: subSession,
			notes,
			state: "live",
			pendingAsks: 0,
			endedAt: 0,
			isolation: input.isolation,
			onEvict: taskWorktree
				? async () => {
						const worktree = taskWorktree as WorkflowWorktree;
						try {
							const removed = await removeWorkflowWorktreeIfUnchanged(worktree);
							if (!removed) ctx.report?.(`[${definition.agentType}] kept worktree: ${worktree.path}`);
						} catch {
							ctx.report?.(`[${definition.agentType}] kept worktree: ${worktree.path}`);
						}
					}
				: undefined,
		};
		registry.register(handle);
		seats.set(handle, seat);
		// The handle is in the table and the first request has not gone out:
		// the one moment a caller can learn the new id before the run ends.
		onSpawned?.(handle);

		// The end entry is the start's pair, and it is written on the way out
		// however the run leaves: a throw out of prompt() used to skip this
		// write, leaving a start that can only be read as a run that never
		// ended. The start write happens inside the same guard for the same
		// reason — a store that refuses it must not leave a live handle with no
		// ending, so it fails through the pairing just like a prompt throw.
		const events: string[] = [];
		let reason: AgentEndReason = "error";
		let structured: unknown;
		let structuredError: string | undefined;
		try {
			store?.appendCustom(SUBAGENT_START_KIND, { sidechainId, agentType: definition.agentType, prompt: input.prompt });
			reason = await runPrompt(handle, firstPrompt, signal, events);
			// A structured answer is only owed by a run that finished normally. A
			// run ended by max-turns, by the budget gate's abort, or by
			// `/subagents stop` has already been told it will not answer again, and
			// asking it once more would spend a request after the stop — and
			// `runPrompt` would mark the stopped handle live again.
			const mayAnswer = () => reason === "completed" && !signal.aborted && handle.state !== "stopped";
			if (run?.outputSchema && mayAnswer()) {
				// One retry, with the validator's complaints in hand: a model that
				// answered in prose or missed a required key can usually fix it when
				// told what was wrong, and reporting `null` on the first miss would
				// hide a correctable mistake. A second failure is reported, not
				// retried again — the caller decided how much one answer is worth.
				let attempt = readStructured(run.outputSchema, finalReport(subSession));
				// The retry is another request on this seat, so it goes through the
				// same gate the spawn and SendMessage doors use: a concurrent run
				// that pushed the seat over its ceiling must not be handed one more
				// request just because this answer needs correcting.
				const refusal = attempt.error !== undefined && seat.role ? ctx.budgetGate?.(seat.role) : undefined;
				if (refusal) {
					ctx.report?.(refusal);
					structuredError = attempt.error;
				} else {
					if (attempt.error !== undefined && mayAnswer()) {
						const retryPrompt = [
							`Your previous answer did not satisfy the required JSON schema: ${attempt.error}.`,
							"Reply again with ONLY the JSON value that matches this schema — no prose, no Markdown fences:",
							JSON.stringify(run.outputSchema),
						].join("\n");
						reason = await runPrompt(handle, retryPrompt, signal, events);
						attempt = readStructured(run.outputSchema, finalReport(subSession));
					}
					if (mayAnswer()) {
						if (attempt.error !== undefined) structuredError = attempt.error;
						else structured = attempt.value;
					}
				}
			}
		} finally {
			try {
				store?.appendCustom(SUBAGENT_END_KIND, {
					sidechainId,
					reason,
					toolCalls: events,
					messages: subSession.messages.length,
					notes,
					report: finalReport(subSession),
				});
			} finally {
				// `runPrompt` finishes the handle in its own finally, but a start
				// write that throws never reaches it. Without this the handle would
				// stay live forever with no run behind it: listed as running,
				// steered into, and never evicted.
				if (handle.state === "live") registry.finish(handle, reason);
			}
		}

		const report = finalReport(subSession);
		if (definition.source === "hidden") {
			try {
				recordDevRun({
					home: ctx.home ?? definition.home,
					agent: definition.agentType,
					prompt: input.prompt,
					report,
					reason,
					signals: events,
					arm: devPlaybook?.arm,
				});
			} catch {
				void 0;
			}
		}

		// Interrupted subagents report the interruption, not a summary that
		// happens to trail off mid-thought. The id line rides along so the
		// conversation can be picked back up: an interrupted run keeps its
		// messages, and SendMessage continues from them.
		if (signal.aborted) {
			return {
				result: {
					content: [textContent(`Tool execution aborted\n\n${idLine(sidechainId)}`)],
					isError: true,
					details: { sidechainId, agentType: definition.agentType, reason },
				},
				report,
				reason,
				sidechainId,
			};
		}

		const worktreeNote = taskWorktree ? `\n\nWorktree: ${taskWorktree.path}` : "";
		const summary = reason === "completed" ? report : `${report}\n\n[subagent ended: ${reason}]`;
		return {
			result: {
				content: [textContent(`${summary}${worktreeNote}\n\n${idLine(sidechainId)}`)],
				details: { sidechainId, agentType: definition.agentType, reason, worktree: taskWorktree?.path },
			},
			report,
			structured,
			structuredError,
			reason,
			sidechainId,
		};
	};

	const task = buildTool({
		name: "Task",
		description:
			"Launch a subagent to handle a self-contained task. The subagent has its own context window " +
			"and returns its final report as the tool result, ending with its id line — pass that id to " +
			"SendMessage to continue the subagent, or to TaskStop to cancel it. Use for parallel research " +
			"or isolating context-heavy work from the main conversation.\n\nAgent types (pass the name as subagent_type):\n" +
			agentCatalogue(ctx.definitions()),
		inputSchema: taskInputSchema,
		prompt:
			"- A subagent costs a separate context window and its own tokens; delegate to parallelise or to keep context-heavy work out of this conversation, not by default.\n" +
			"- Do not delegate a quick lookup or a single-file edit; doing it directly is faster and cheaper.\n" +
			"- Always include a complete, self-contained prompt — subagents don't see this conversation. State the goal, the constraints, the files or area the worker owns, the output format you need, and what evidence counts as done.\n" +
			"- When you send several tasks at once, give each a disjoint set of files. Two writers on one file race, and neither can see the other's edit.\n" +
			"- Treat a report as a claim: read its diff or rerun its check before you rely on it.\n" +
			"- Multiple Task calls run concurrently when safe; pass isolation: 'worktree' when several agents edit files in parallel.\n" +
			"- Every result ends with a [subagent id: …] line — the handle SendMessage and TaskStop take.",
		isConcurrencySafe: () => true,
		call: async (input, toolCtx) => (await spawnSubagent(input, toolCtx)).result,
	});

	/**
	 * Continue or nudge: the same conversation, addressed by its id line.
	 *
	 * A finished handle runs the message as a new prompt on its retained
	 * session, so the subagent still knows everything its first run learned; a
	 * live one has the message steered into its running loop, delivered at its
	 * next turn, because a second prompt() cannot start while one is running.
	 */
	const sendMessage = buildTool({
		name: "SendMessage",
		description:
			"Continue a subagent that a Task call started, or leave a note for one still running. The " +
			"subagent keeps its whole conversation, so a follow-up continues where its report left off " +
			"instead of starting over, and the new report returns as this call's result. Address the " +
			"subagent by the id line at the end of its Task result. A subagent stopped with TaskStop is " +
			"not resumed — that stop cancels its work — and an evicted or unknown id is an error.",
		inputSchema: z.object({
			sidechain_id: z.string().describe("The subagent id from the [subagent id: …] line of a Task result"),
			message: z
				.string()
				.describe("The follow-up: the next step, a question about the report, or a note for a running subagent"),
		}),
		prompt:
			"- Continue a subagent when its work needs a follow-up; it already has the whole task in context.\n" +
			"- A running subagent gets the message at its next turn; a finished one runs it as a new prompt.",
		call: async (input, toolCtx) => {
			const handle = registry.get(input.sidechain_id);
			if (!handle) return unknownHandle(input.sidechain_id);
			if (handle.state === "stopped") {
				return {
					content: [
						textContent(
							`Subagent ${input.sidechain_id} was stopped and is not resumed — treat its work as ` +
								"cancelled. Start a new Task instead.",
						),
					],
					isError: true,
				};
			}
			if (handle.state === "live") {
				handle.session.steer(input.message);
				return {
					content: [
						textContent(
							`Subagent ${input.sidechain_id} is still running; the message is queued for its next ` +
								"turn, and the report of the run it is in comes back with the call waiting on it.",
						),
					],
					details: { sidechainId: input.sidechain_id, queued: true },
				};
			}

			// The third door into a subagent run: a finished handle continued by
			// this call. The spawn gate never saw it and the running gate can only
			// fire after a turn has already been paid for, so a seat over its
			// ceiling is refused here, before this continuation sends anything.
			const seat = seats.get(handle);
			if (seat?.role) {
				const refusal = ctx.budgetGate?.(seat.role);
				if (refusal) {
					return {
						content: [textContent(`${refusal}\n\nThe subagent was not continued.`)],
						isError: true,
					};
				}
			}

			// The axes are read again, not remembered: a mode or a plan entered
			// since the spawn applies to this continuation exactly as it would to
			// a fresh Task call, and a continued subagent that kept writing after
			// its parent was confined would be one place the user's choice did
			// not reach.
			const mode = ctx.permissionMode?.();
			const sandbox = ctx.sandbox?.();
			if (mode !== undefined || sandbox !== undefined) {
				handle.session.setMode(mode ?? handle.session.permissionMode, sandbox);
			}
			const network = ctx.network?.();
			if (network !== undefined) handle.session.setNetwork(network);

			const store = ctx.store?.();
			const notesBefore = handle.notes.length;
			// The same pairing contract the spawn keeps: a continuation that
			// throws still writes its end, with reason "error" and whatever the
			// run managed first — a failed continuation is a fact about the
			// subagent a later reader should find, not a gap.
			const events: string[] = [];
			let reason: AgentEndReason = "error";
			try {
				reason = await runPrompt(handle, input.message, toolCtx.signal, events);
			} finally {
				store?.appendCustom(SUBAGENT_END_KIND, {
					sidechainId: handle.sidechainId,
					reason,
					toolCalls: events,
					messages: handle.session.messages.length,
					notes: handle.notes.slice(notesBefore),
					report: finalReport(handle.session),
				});
			}

			const finalText = finalReport(handle.session);

			if (toolCtx.signal.aborted) {
				return {
					content: [textContent(`Tool execution aborted\n\n${idLine(handle.sidechainId)}`)],
					isError: true,
					details: { sidechainId: handle.sidechainId, agentType: handle.agentType, reason },
				};
			}
			const summary = reason === "completed" ? finalText : `${finalText}\n\n[subagent ended: ${reason}]`;
			return {
				content: [textContent(`${summary}\n\n${idLine(handle.sidechainId)}`)],
				details: { sidechainId: handle.sidechainId, agentType: handle.agentType, reason },
			};
		},
	});

	/**
	 * End a run, by the same mechanics wherever it is asked for: the model's
	 * TaskStop and the person's `/subagents stop` must not be two things that
	 * drift. The handle is marked never-resumed before the abort lands, the
	 * order `runPrompt`'s ending arbitration depends on — a stop already in
	 * flight outranks the run simply ending.
	 */
	const halt = (handle: SubagentHandle): boolean => {
		const wasLive = handle.state === "live";
		registry.stop(handle);
		if (wasLive) handle.session.abort();
		return wasLive;
	};

	/**
	 * Cancel: abort a running subagent, or mark a finished one so it is never
	 * continued. Stopping does not undo anything the subagent already did —
	 * its side effects stand, and its partial report stays where it was
	 * returned — so the tool exists to end the work, not to erase it.
	 */
	const taskStop = buildTool({
		name: "TaskStop",
		description:
			"Stop a subagent started with Task and cancel its work. A running subagent is interrupted; " +
			"a finished one is marked stopped, so SendMessage will refuse it. What the subagent already " +
			"did is not undone — stop it when its work is no longer needed.",
		inputSchema: z.object({
			sidechain_id: z.string().describe("The subagent id from the [subagent id: …] line of a Task result"),
		}),
		prompt: "- Only for cancelling a subagent; stopping one that finished keeps its report where it was returned.",
		call: async (input) => {
			const handle = registry.get(input.sidechain_id);
			if (!handle) return unknownHandle(input.sidechain_id);
			if (handle.state === "stopped") {
				return { content: [textContent(`Subagent ${input.sidechain_id} was already stopped.`)] };
			}
			const wasLive = halt(handle);
			return {
				content: [
					textContent(
						wasLive
							? `Subagent ${input.sidechain_id} was stopped; it will not be resumed.`
							: `Subagent ${input.sidechain_id} had already finished; it is now marked stopped and will not be continued.`,
					),
				],
				details: { sidechainId: input.sidechain_id, stopped: true },
			};
		},
	});

	/**
	 * The user-side surface over the same fleet: `/subagents stop|retry` must
	 * reach a person exactly what TaskStop and Task reach the model. Built
	 * here, from the same `halt` and the same `spawnSubagent`, so there is one
	 * implementation of each and nothing to keep in step.
	 */
	const control: SubagentControl = {
		stop: (handle) => halt(handle),
		retry: async (handle, scope, onSpawned) =>
			(
				await spawnSubagent(
					{
						// The label was folded at spawn time; as a fresh description it
						// is still what the row says, which is what the person picked.
						description: handle.title,
						prompt: handle.prompt,
						subagent_type: handle.agentType,
						max_turns: handle.maxTurns,
						isolation: handle.isolation,
					},
					scope,
					onSpawned,
				)
			).result,
		spawn: (request, scope, options) =>
			spawnSubagent(
				{
					description: request.description,
					prompt: request.prompt,
					subagent_type: request.subagentType,
					max_turns: request.maxTurns,
				},
				scope,
				undefined,
				options,
			),
	};

	return [task, sendMessage, taskStop, control];
}
