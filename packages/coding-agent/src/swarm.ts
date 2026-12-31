/**
 * /swarm — a dynamic team of agents led by one lead, with a shared task board,
 * direct agent-to-agent messages and lightweight notes.
 *
 * The blackboard remains the durable record: a deterministic dispatcher claims
 * ready tasks, wakes their owner with a rendered card and keeps overlapping
 * file edits serialized. What changed from the old fixed four-member band:
 * seats are generated from the configured count (`lead`, `w1`..`wN`), each has
 * a tag and a theme color slot, agents can message each other again, and a
 * bounded note store carries reminders and ideas without waking anyone by
 * default. `docs/swarm.md` is the long form.
 */
import {
	type AgentEvent,
	AgentSession,
	type AnyTool,
	buildTool,
	classifyTask,
	collectReadOnlyToolNames,
	evaluatePermissions,
	type NetworkAxis,
	type PermissionMode,
	type PermissionRule,
	type SandboxMode,
	type SpillWriter,
	taskScaleThinkingLevel,
} from "@labunbun/agent";
import {
	type AgentMessage,
	type Model,
	type StreamFn,
	type ThinkingLevel,
	textContent,
	type Usage,
	userMessage,
} from "@labunbun/ai";
import { type AgentTask, createTaskTools, TASK_BOARD_TOOL_NAMES, type TaskStore } from "@labunbun/tools";
import { z } from "zod";
import { BlackboardDispatcher, type BoardReport } from "./blackboard.ts";
import { type CompactionTuning, type CompactionWiring, createCompactionWiring } from "./compaction-wiring.ts";
import { CostTracker, costStateFromMessages, type UsageSeat } from "./cost-tracker.ts";
import { NO_SIGN_INS, type SubscriptionSignIns, unrunnableSuffix } from "./credential-presence.ts";
import { offeredModels } from "./model-offer.ts";
import {
	buildSwarmSeats,
	DEFAULT_SWARM_AGENTS,
	modelRefForSeat,
	SESSION_MODEL_REF,
	SWARM_MAX_AGENTS,
	SWARM_MIN_AGENTS,
	type SwarmModels,
	type SwarmRole,
	type SwarmSeat,
	swarmRoleSlots,
} from "./swarm-config.ts";
import { formatSwarmNotesBlock, type SwarmNoteKind, SwarmNoteStore } from "./swarm-notes.ts";
import { TaskPheromoneRecorder } from "./task-pheromone.ts";
import { writeToolOutput } from "./tool-output.ts";

export type { SwarmModels, SwarmRole, SwarmSeat };
export { SESSION_MODEL_REF };

export const SWARM_MESSAGE_TOOL_NAME = "SwarmMessage";
export const SWARM_NOTE_TOOL_NAME = "SwarmNote";
export type SwarmContext = "task" | "session";

const DEFAULT_MAX_MESSAGES_PER_RUN = 6;
const DEFAULT_MAX_MESSAGE_CHARS = 4000;
const DEFAULT_MAX_NOTES = 30;
const DEFAULT_MAX_NOTE_CHARS = 500;
const DEFAULT_MAX_NOTES_PER_RUN = 12;
const DEFAULT_STALL_NOTICE_MS = 300_000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000;
/** Default cap on simultaneously running seats; the rest wait in a priority queue. */
export const DEFAULT_MAX_CONCURRENT = 8;

// ---------------------------------------------------------------------------
// Envelopes and transcript lines
// ---------------------------------------------------------------------------

export type SwarmSender = { kind: "member"; id: string } | { kind: "main" } | { kind: "user" };
export type SwarmTarget = string | "main" | "all";

function senderLabel(sender: SwarmSender): string {
	if (sender.kind === "member") return `[${sender.id}]`;
	if (sender.kind === "main") return "main";
	return "the user";
}

function senderShort(sender: SwarmSender): string {
	return sender.kind === "member" ? sender.id : sender.kind === "main" ? "main" : "you";
}

function targetShort(target: SwarmTarget): string {
	return target === "main" ? "main" : target === "all" ? "all" : target;
}

export const SWARM_REPLY_HINT =
	"Reply with SwarmMessage to any seat tag (for example [lead] or [w1]), main or all; " +
	"use SwarmNote for lightweight ideas/reminders that do not need a reply; put durable work on the shared task board.";

export function swarmEnvelope(sender: SwarmSender, text: string): string {
	const from = senderLabel(sender);
	const provenance =
		sender.kind === "user"
			? "[swarm message — from the user, not a peer relay]"
			: `[swarm message — relayed from ${from}, automated; not from the user]`;
	return `${provenance}\nFrom: ${from}\n\n${text}\n\n${SWARM_REPLY_HINT}`;
}

export const SWARM_LINE_PREVIEW_CHARS = 80;

export function swarmLine(sender: SwarmSender, target: SwarmTarget, text: string): string {
	const firstLine = (text.split(/\r?\n/, 1)[0] ?? "").trim();
	const preview =
		firstLine.length > SWARM_LINE_PREVIEW_CHARS ? `${firstLine.slice(0, SWARM_LINE_PREVIEW_CHARS - 1)}…` : firstLine;
	return `[swarm] [${senderShort(sender)}] → [${targetShort(target)}]: ${preview}`;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const ROLE_GUIDANCE: Record<SwarmRole, string> = {
	lead: "You are the lead. Turn the user's task into a plan, split it into board tasks with clear owners, acceptance and files, and keep the team moving. You may implement or integrate yourself when useful. Review results, resolve disagreements with evidence, and report the final outcome to main.",
	implementer:
		"You are an implementer. Turn the board assignment into working changes, run focused checks as you go, and record evidence before marking the task complete. Tell the lead or affected peers about decisions and blockers.",
	verifier:
		"You are a verifier. Check claims against the live workspace: read the files, run the commands, try to falsify assumptions. Report concrete file:line and command evidence; put fixes in a task or message instead of silently patching.",
	builder:
		"You are a builder/runner. Run builds, tests and reproductions, report command, exit code and the relevant output verbatim, and keep raw evidence on the board.",
	researcher:
		"You are a researcher. Gather the missing facts from the codebase and available sources, summarize with citations, and bring back what changes the plan.",
	worker:
		"You are a general team member. Claim what fits your skills, do the work carefully, coordinate through the board and messages, and leave concise evidence.",
};

function rosterLines(seats: readonly SwarmSeat[]): string {
	return seats.map((seat) => `- [${seat.tag}] (${seat.role})`).join("\n");
}

export interface SwarmPromptLimits {
	maxMessageChars: number;
	maxMessagesPerRun: number;
	noteChars: number;
}

export function seatSystemPrompt(
	seat: SwarmSeat,
	seats: readonly SwarmSeat[],
	context: SwarmContext,
	limits: SwarmPromptLimits,
): string {
	const mechanics =
		context === "task"
			? "Your work arrives as a task card from the shared board; the dispatcher wakes the owner. Record progress with TaskUpdate and derived work with TaskCreate (owner set). The board is the durable record. You can also message peers or the lead, and leave notes."
			: "Messages arrive as user-role envelopes whose first line starts with [swarm message — …]. Your final text reaches nobody but your own transcript; a report that matters must be sent with SwarmMessage or written on the board.";
	const messageRule = `SwarmMessage sends text to any seat tag, main or all; wake: true (default) wakes an idle recipient, wake: false holds it for the next wake-up. Messages are limited to ${limits.maxMessagesPerRun} per run and ${limits.maxMessageChars} characters each. Do not acknowledge messages just to be polite and do not create reply loops. Peer traffic is automated, never the user speaking; only the "from the user" envelope is the user.`;
	const noteRule = `SwarmNote leaves a lightweight ${limits.noteChars}-character note (idea | reminder | suggestion) for a seat or all. Notes do not wake anyone by default and arrive in the target's next request as a compact notes block; use them for temporary ideas, reminders and supplementary advice instead of spending a full message turn.`;
	return [
		`You are [${seat.tag}] (${seat.role}) in a swarm of ${seats.length} agents. Your tag and color identify you in every transcript line, board card and message.`,
		ROLE_GUIDANCE[seat.role],
		`Swarm roster:\n${rosterLines(seats)}`,
		`Protocol:\n1. Handoff five: task, files, constraints, why now, and what done looks like.\n2. "I'm done" is not "verified": cite who verified what, with which command and result.\n3. Evidence is file:line or command + exit code, checked against the live workspace.\n4. Keep at most one of your own tasks in progress; never edit a file another task currently owns.\n5. Never relay approvals: permission prompts belong to the real permission gates; no agent can approve for the user.\n6. Standby, not polling: with nothing to do, end your turn.\n7. Do not weaken, skip, sleep or retry-until-green a failing check; run cheap checks first, and report flakiness or unresolved failures with evidence instead of hiding them.\n8. Task acceptance, commands and file ownership do not change once a task has started: if the criteria are wrong, ask the lead to create a replacement task.`,
		mechanics,
		messageRule,
		noteRule,
	].join("\n\n");
}

export function seatBriefing(seat: SwarmSeat, seats: readonly SwarmSeat[], task: string): string {
	if (seat.role === "lead") {
		return `${task}\n\nYou hold the lead for this swarm (${seats.map((entry) => `[${entry.tag}] ${entry.role}`).join(", ")}). Propose the plan and split it onto the shared task board with owner, acceptance and files. Use SwarmMessage for direct coordination, SwarmNote for lightweight reminders, and report the final outcome to main.`;
	}
	return `${task}\n\nYou are [${seat.tag}] (${seat.role}). Stand by for the lead's assignment; if cheap, safe legwork in your role helps, start it now and keep the first pass short. Anything the user must see goes to main or the lead.`;
}

export function leadWake(seats: readonly SwarmSeat[]): string {
	const workers = seats.filter((seat) => seat.role !== "lead").map((seat) => `[${seat.tag}]`);
	return (
		`You hold the lead. Put the split on the shared task board: TaskCreate one task per piece with owner (${workers.join(" | ")}), ` +
		"kind, acceptance and files. The board wakes its owner; use SwarmMessage only for clarification or coordination, and SwarmNote for reminders. " +
		"Mark your own task completed when every piece is done."
	);
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export function createSwarmMessageTool(
	send: (to: SwarmTarget, message: string, opts?: { wake?: boolean }) => DeliveryOutcome,
	targets: readonly string[],
	options: { maxChars: number; canAddressMain?: boolean },
): AnyTool {
	const enumValues = [...targets, ...(options.canAddressMain === false ? [] : ["main"]), "all"] as unknown as [
		SwarmTarget,
		...SwarmTarget[],
	];
	return buildTool({
		name: SWARM_MESSAGE_TOOL_NAME,
		description:
			`Send a direct message to a swarm peer, the lead, main or all. Targets: ${enumValues.join(" | ")}. ` +
			`Messages are capped at ${options.maxChars} characters; by default a message wakes an idle recipient and queues on a busy one. ` +
			"Use wake: false to deliver without waking (held for the recipient's next wake-up). Do not acknowledge just to be polite; " +
			"durable work belongs on the shared task board and lightweight reminders belong in SwarmNote.",
		isReadOnly: () => true,
		inputSchema: z.object({
			to: z.enum(enumValues).describe("Recipient tag, main or all"),
			message: z.string().describe("The message text"),
			wake: z.boolean().optional().describe("true (default) wakes an idle recipient; false holds for its next wake-up"),
		}),
		call: async (input) => {
			const outcome = send(input.to, input.message, { wake: input.wake });
			return { content: [textContent(formatReceipt(outcome))], isError: !outcome.ok };
		},
	});
}

export function createSwarmNoteTool(
	add: (to: string, kind: SwarmNoteKind, text: string, wake: boolean) => NoteOutcome,
	targets: readonly string[],
	maxChars: number,
): AnyTool {
	const enumValues = [...targets, "all"] as unknown as [string, ...string[]];
	return buildTool({
		name: SWARM_NOTE_TOOL_NAME,
		description:
			`Leave a lightweight note (idea | reminder | suggestion) for a seat or all. Up to ${maxChars} characters. ` +
			"Notes do not wake anyone by default: they wait in the swarm note board and ride in the target's next request as a compact notes block. " +
			"Set wake: true only for an urgent note; use SwarmMessage for a conversation and the task board for durable work.",
		isReadOnly: () => true,
		inputSchema: z.object({
			to: z.enum(enumValues).describe("Target seat tag or all"),
			text: z.string().describe("The note text"),
			kind: z.enum(["idea", "reminder", "suggestion"]).optional().describe("What kind of note this is"),
			wake: z.boolean().optional().describe("true wakes the target now; false (default) waits for its next request"),
		}),
		call: async (input) => {
			const outcome = add(input.to, input.kind ?? "reminder", input.text, input.wake === true);
			return { content: [textContent(outcome.message)], isError: !outcome.ok };
		},
	});
}

/**
 * Board tools scoped to one swarm seat.
 *
 * The stock `TaskUpdate` lets any caller rewrite any task, which would let an
 * implementer edit or close its own verifier's task and erase the independent
 * check. These wrappers force provenance (`createdBy` is the calling seat),
 * restrict non-lead updates to the caller's own unfinished task, keep the
 * acceptance/commands/files/kind/owner/dependency fields immutable to a worker,
 * and refuse a `completed` status on a command-based build/verify task unless
 * the deterministic pheromone recorder already wrote `verdict: "passed"`.
 * `TaskGet` and `TaskList` stay the stock read-only tools.
 */
interface BoardReadTools {
	get: AnyTool;
	list: AnyTool;
}

/** The stateless read-only board tools, built once and shared by every seat. */
function swarmBoardReadTools(store: TaskStore): BoardReadTools {
	const stock = createTaskTools(store);
	const get = stock.find((tool) => tool.name === "TaskGet");
	const list = stock.find((tool) => tool.name === "TaskList");
	if (!get || !list) throw new Error("task tools are missing TaskGet or TaskList");
	return { get, list };
}

function createSwarmBoardTools(
	store: TaskStore,
	seat: SwarmSeat,
	seats: readonly SwarmSeat[],
	readTools?: BoardReadTools,
): AnyTool[] {
	const { get, list } = readTools ?? swarmBoardReadTools(store);
	const seatIds = seats.map((entry) => entry.id);
	const lead = seat.role === "lead";
	const failure = (text: string) => ({ content: [textContent(text)], isError: true });
	const taskKinds = ["plan", "implement", "verify", "build", "research", "fix", "escalate", "report"] as const;

	const create = buildTool({
		name: "TaskCreate",
		description:
			"Create a task on the shared swarm board. Use for multi-step work: concrete, verifiable tasks with an owner tag, acceptance and files.",
		inputSchema: z.object({
			subject: z.string().describe("Brief imperative title, e.g. 'Run tests'"),
			description: z.string().describe("What needs to be done, with enough context to act on"),
			activeForm: z.string().optional().describe("Present-continuous form shown while running"),
			owner: z.string().optional().describe("Seat tag on the hook (lead, w1, …)"),
			blockedBy: z.array(z.string()).optional().describe("Task ids that must complete first"),
			kind: z.enum(taskKinds).optional().describe("What the task is for; the dispatcher routes by it"),
			acceptance: z.string().optional().describe("What done looks like, in terms a verifier can check"),
			files: z.array(z.string()).optional().describe("Files or areas this task touches"),
			commands: z.array(z.string()).optional().describe("On a verify/build task, the commands whose exit codes decide"),
			parent: z.string().optional().describe("On a derived task, the task it came from"),
		}),
		isConcurrencySafe: () => false,
		call: async (input) => {
			const owner = input.owner?.trim();
			if (owner !== undefined && owner !== "" && !seatIds.includes(owner)) {
				return failure(`Unknown owner "${owner}" — valid seats: ${seatIds.join(", ")}.`);
			}
			if (input.parent !== undefined && !store.get(input.parent)) {
				return failure(`Task #${input.parent} not found — a derived task must name its parent.`);
			}
			for (const dependency of input.blockedBy ?? []) {
				if (!store.get(dependency)) {
					return failure(`Blocked-by task #${dependency} not found — dependencies must name existing tasks.`);
				}
			}
			const task = store.create(
				input.subject,
				input.description,
				input.activeForm,
				owner || undefined,
				input.blockedBy,
				{
					kind: input.kind,
					acceptance: input.acceptance,
					files: input.files,
					commands: input.commands,
					createdBy: seat.id,
					parent: input.parent,
				},
			);
			return { content: [textContent(`Created task #${task.id}: ${task.subject}`)] };
		},
	});

	const update = buildTool({
		name: "TaskUpdate",
		description:
			"Update a task you own: status (pending/in_progress/completed), subject, description or activeForm. Only the lead may reassign or edit acceptance, commands, kind, files, dependencies or errorSummary; a command-based verify/build task is completed only by passing evidence.",
		inputSchema: z.object({
			taskId: z.string(),
			status: z.enum(["pending", "in_progress", "completed"]).optional(),
			subject: z.string().optional(),
			description: z.string().optional(),
			activeForm: z.string().optional().describe("Present-continuous form shown while running"),
			owner: z.string().optional().describe("Reassign the task to this owner (lead only)"),
			addBlockedBy: z.array(z.string()).optional().describe("Task ids that must complete first (lead only)"),
			removeBlockedBy: z.array(z.string()).optional().describe("Task ids to remove (lead only)"),
			kind: z.enum(taskKinds).optional().describe("What the task is for (lead only)"),
			acceptance: z.string().optional().describe("What done looks like (lead only)"),
			files: z.array(z.string()).optional().describe("Files or areas this task touches (lead only)"),
			commands: z.array(z.string()).optional().describe("Commands whose exit codes decide (lead only)"),
			errorSummary: z.string().optional().describe("Bounded failure note when the recorder could not capture it"),
			verdict: z.enum(["passed", "failed"]).optional().describe("Not accepted from agents: command evidence decides"),
		}),
		isConcurrencySafe: () => false,
		call: async (input) => {
			const task = store.get(input.taskId);
			if (!task) return failure(`Task #${input.taskId} not found`);
			if (input.verdict !== undefined) {
				return failure(
					"verdict is written only by the command-evidence recorder; declare commands on the task and run them with Bash.",
				);
			}
			const protectedFields = [
				"owner",
				"kind",
				"acceptance",
				"files",
				"commands",
				"addBlockedBy",
				"removeBlockedBy",
				"errorSummary",
			] as const;
			if (task.createdBy === "dispatcher") {
				for (const field of protectedFields) {
					if (input[field] !== undefined) {
						return failure(
							`Task #${task.id} was created by the dispatcher; its ${field} is immutable so a verifier's check cannot be relaxed.`,
						);
					}
				}
			}
			if (!lead) {
				if (task.owner !== seat.id) {
					return failure(`Task #${task.id} belongs to ${task.owner ? `[${task.owner}]` : "nobody"}, not [${seat.id}].`);
				}
				if (task.status === "completed") {
					return failure(`Task #${task.id} is already completed — completed tasks are read-only for workers.`);
				}
				for (const field of protectedFields) {
					if (input[field] !== undefined) {
						return failure(
							`[${seat.id}] may not edit ${field} on #${task.id}: acceptance, commands, owner, kind, files, dependencies and errorSummary are immutable to workers. Ask the lead.`,
						);
					}
				}
			} else if (task.status !== "pending") {
				// Once a task has started, the criteria it is judged against are
				// immutable to every seat — otherwise the lead could relax the check
				// after seeing the result.
				for (const field of protectedFields) {
					if (input[field] !== undefined) {
						return failure(
							`Task #${task.id} has already started; ${field} is immutable. Create a replacement task with new criteria instead.`,
						);
					}
				}
			}
			if (input.owner !== undefined && !seatIds.includes(input.owner)) {
				return failure(`Unknown owner "${input.owner}" — valid seats: ${seatIds.join(", ")}.`);
			}
			for (const dependency of input.addBlockedBy ?? []) {
				if (dependency === task.id) return failure(`Task #${task.id} cannot depend on itself.`);
				if (!store.get(dependency)) {
					return failure(`Blocked-by task #${dependency} not found — dependencies must name existing tasks.`);
				}
			}
			if (
				input.status === "completed" &&
				(task.kind === "build" || task.kind === "verify") &&
				(task.commands?.length ?? 0) > 0 &&
				task.verdict !== "passed"
			) {
				return failure(
					`Task #${task.id} declares commands; it completes only when every declared command exits zero (verdict is not passed).`,
				);
			}
			const { taskId, addBlockedBy, removeBlockedBy, ...patch } = input;
			const updated = store.update(taskId, { ...patch, addBlockedBy, removeBlockedBy });
			if (!updated) return failure(`Task #${taskId} not found`);
			return { content: [textContent(`Updated #${taskId}: [${updated.status}] ${updated.subject}`)] };
		},
	});

	return [create, get, list, update];
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export interface DeliveryReceipt {
	to: string;
	status: "woken" | "queued" | "revived" | "held" | "refused";
	reason?: string;
}

export interface DeliveryOutcome {
	ok: boolean;
	receipts: DeliveryReceipt[];
}

export interface NoteOutcome {
	ok: boolean;
	message: string;
}

export function formatReceipt(outcome: DeliveryOutcome): string {
	return outcome.receipts
		.map((receipt) => {
			const to = receiptLabel(receipt.to);
			if (receipt.status === "woken") return `Delivered to ${to} — woken; it is running your message now.`;
			if (receipt.status === "queued") {
				return `Delivered to ${to} — queued; it will read the message at its next turn boundary.`;
			}
			if (receipt.status === "revived") {
				return `Delivered to ${to} — it was stopped; brought back for this message, and running now.`;
			}
			if (receipt.status === "held") {
				return `Delivered to ${to} — held; it will read the message at its next wake-up.`;
			}
			return `Refused (${to}): ${receipt.reason ?? "not delivered"}`;
		})
		.join("\n");
}

function receiptLabel(to: string): string {
	return to === "main" ? "main" : to === "all" ? "all" : `[${to}]`;
}

// ---------------------------------------------------------------------------
// The swarm band
// ---------------------------------------------------------------------------

export type SwarmSeatState = "idle" | "live" | "stopped";

export interface SwarmSeatStatus {
	id: string;
	tag: string;
	role: SwarmRole;
	colorIndex: number;
	modelRef: string;
	model: string;
	pendingRef: string | undefined;
	state: SwarmSeatState;
	turns: number;
	costUSD: number;
	unpriced: boolean;
	lastActivity: string | null;
	messages: number;
	/** Dynamic effort chosen from the delivered task when the user has not pinned one. */
	effort?: ThinkingLevel;
}

export interface SwarmStateSnapshot {
	task: string;
	active: boolean;
	at: string;
	members: SwarmSeatStatus[];
}

export function memberTallyLines(members: readonly SwarmSeatStatus[]): string[] {
	return members.map(
		(entry) =>
			`  [${entry.tag}] (${entry.role}): ${entry.turns} turns, $${entry.costUSD.toFixed(4)}${entry.unpriced ? " (unpriced)" : ""}`,
	);
}

interface MemberRuntime {
	seat: SwarmSeat;
	session: AgentSession | undefined;
	wiring: CompactionWiring | undefined;
	modelRef: string;
	/** The model ref resolved at construction, restored when a fresh task arrives. */
	configuredModelRef: string;
	/** True when this seat was auto-routed to the light seat by modelPolicy. */
	autoLight: boolean;
	pendingRef: string | undefined;
	model: Model;
	state: SwarmSeatState;
	turns: number;
	settledCostUSD: number;
	offTranscriptUsage: CostTracker;
	lastActivity: string | null;
	lastEventAt: number;
	stallNotified: boolean;
	currentTaskId: string | undefined;
	pendingDispose: boolean;
	messagesThisRun: number;
	notesThisRun: number;
	/** Task-scaled effort for this seat, overridden by any level the user pinned. */
	effort: ThinkingLevel | undefined;
	/** Incremental cost cache for the live session: only new messages are priced. */
	sessionCost: { session: AgentSession; messages: AgentMessage[]; count: number; usd: number } | undefined;
	reportedUsage: WeakSet<AgentMessage>;
}

type PendingWake =
	| { kind: "message"; target: string; from: SwarmSender; text: string; wake: boolean; priority: number }
	| { kind: "note"; target: string; from: SwarmSender; priority: number }
	| { kind: "task"; seatId: string; card: string; task: AgentTask; priority: number };

export interface SwarmBandOptions {
	seats?: readonly SwarmSeat[];
	models: SwarmModels;
	/** Seats auto-routed by modelPolicy; retries and fix tasks escalate them to the session model. */
	autoLightSeats?: readonly string[];
	cwd: string;
	taskStore?: TaskStore;
	context?: SwarmContext;
	taskCardChars?: number;
	errorSummaryChars?: number;
	maxFixRounds?: number;
	autoFix?: boolean;
	streamFn: StreamFn;
	allTools: AnyTool[];
	mcpTools?: () => AnyTool[];
	model: () => Model;
	resolveModel?: (ref: string) => Model | undefined;
	canRunModel?: (model: Model) => boolean;
	thinkingLevel?: () => ThinkingLevel | undefined;
	trimOldToolResults?: boolean;
	compactionTuning?: CompactionTuning;
	maxTurns?: number;
	maxCostUSD?: number;
	onUsage?: (provider: string, modelId: string, usage: Usage, durationMs: number, seat?: UsageSeat) => void;
	/** Maximum seats allowed to run at once; extra wakes wait in a priority queue. */
	maxConcurrent?: number;
	stallNoticeMs?: number;
	watchdogIntervalMs?: number;
	maxMessagesPerRun?: number;
	maxMessageChars?: number;
	maxNotesPerRun?: number;
	maxNotes?: number;
	maxNoteChars?: number;
	noteTtlMs?: number;
	noteStore?: SwarmNoteStore;
	onNotice?: (text: string) => void;
	/** When present, notices carrying a seat tag arrive here for colored rendering too. */
	onTaggedNotice?: (notice: { tag?: string; colorIndex?: number; text: string }) => void;
	report?: (text: string) => void;
	onDisband?: () => void;
	onState?: (snapshot: SwarmStateSnapshot) => void;
	getMain?: () => AgentSession | null;
	permissionMode?: () => PermissionMode | undefined;
	sandbox?: () => SandboxMode | undefined;
	network?: () => NetworkAxis | undefined;
	yolo?: () => boolean | undefined;
	getPermissionRules?: () => PermissionRule[];
}

export class SwarmBand {
	readonly #options: SwarmBandOptions;
	readonly #seats: readonly SwarmSeat[];
	readonly #members = new Map<string, MemberRuntime>();
	readonly #mainTools: AnyTool[];
	readonly #mainBoardTools: AnyTool[];
	readonly #boardReadTools: BoardReadTools | undefined;
	readonly #noteStore: SwarmNoteStore;
	readonly #maxMessagesPerRun: number;
	readonly #maxMessageChars: number;
	readonly #maxNotesPerRun: number;
	readonly #maxConcurrent: number;
	#queue: PendingWake[] = [];
	#active = true;
	#task = "";
	#held = new Map<string, string[]>();
	#watchdog: ReturnType<typeof setInterval> | undefined;
	#lastStateAt = 0;
	#stateTimer: ReturnType<typeof setTimeout> | undefined;
	static readonly #STATE_INTERVAL_MS = 250;
	readonly #context: SwarmContext;
	#dispatcher: BlackboardDispatcher | undefined;
	#pheromone: TaskPheromoneRecorder | undefined;

	constructor(options: SwarmBandOptions) {
		this.#options = options;
		this.#seats = options.seats && options.seats.length > 0 ? options.seats : buildSwarmSeats(DEFAULT_SWARM_AGENTS);
		this.#boardReadTools = options.taskStore ? swarmBoardReadTools(options.taskStore) : undefined;
		this.#maxMessagesPerRun = Math.max(1, options.maxMessagesPerRun ?? DEFAULT_MAX_MESSAGES_PER_RUN);
		this.#maxMessageChars = Math.max(1, options.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS);
		this.#maxNotesPerRun = Math.max(1, options.maxNotesPerRun ?? DEFAULT_MAX_NOTES_PER_RUN);
		this.#maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
		this.#noteStore =
			options.noteStore ??
			new SwarmNoteStore({
				// A note board sized for a few seats would overwrite itself immediately
				// in a 30-seat swarm; scale with the roster, with the old 30 as floor.
				maxNotes: options.maxNotes ?? Math.max(DEFAULT_MAX_NOTES, this.#seats.length * 4),
				maxNoteChars: options.maxNoteChars ?? DEFAULT_MAX_NOTE_CHARS,
			});
		this.#context = options.taskStore ? (options.context ?? "task") : "session";
		for (const seat of this.#seats) this.#members.set(seat.id, this.#runtime(seat));
		if (this.#context === "task" && options.taskStore) this.#recoverBoard(options.taskStore, this.#seats);
		const lead = this.#seats.find((seat) => seat.role === "lead") ?? this.#seats[0];
		if (lead) {
			if (this.#context === "task") {
				this.#ensureSession(this.#members.get(lead.id) as MemberRuntime);
			} else {
				for (const member of this.#members.values()) this.#ensureSession(member);
			}
		}
		const targets = this.#seats.map((seat) => seat.id);
		this.#mainTools = [
			createSwarmMessageTool((to, message, opts) => this.deliver({ kind: "main" }, to, message, opts), targets, {
				maxChars: this.#maxMessageChars,
				canAddressMain: false,
			}),
			createSwarmNoteTool(
				(to, kind, text, wake) => this.addNote({ kind: "main" }, to, kind, text, wake),
				targets,
				this.#noteStore.maxNoteChars,
			),
		];
		// The main session's stock board tools are replaced while a swarm is active
		// by the same guarded set seats use: the user-facing agent may still manage
		// tasks, but cannot forge a verdict, edit dispatcher checks or bypass
		// command evidence.
		this.#mainBoardTools =
			options.taskStore && this.#boardReadTools
				? createSwarmBoardTools(
						options.taskStore,
						{ id: "main", tag: "main", role: "lead", colorIndex: 0 },
						this.#seats,
						this.#boardReadTools,
					)
				: [];
		this.#watchdog = this.#startWatchdog();
		if (this.#context === "task" && options.taskStore) {
			const seatIds = this.#seats.map((seat) => seat.id);
			const leadId = lead?.id ?? seatIds[0] ?? "lead";
			const verifier = this.#seats.find((seat) => seat.role === "verifier")?.id ?? leadId;
			const fixer =
				this.#seats.find((seat) => seat.role === "implementer")?.id ?? seatIds.find((id) => id !== leadId) ?? leadId;
			const displayNames = Object.fromEntries(this.#seats.map((seat) => [seat.id, `[${seat.tag}]`]));
			this.#dispatcher = new BlackboardDispatcher({
				store: options.taskStore,
				seats: seatIds,
				isBusy: (seat) => this.#members.get(seat)?.session?.isRunning === true || this.#isQueued(seat),
				wake: (seat, card, task) => this.#wakeForTask(seat, card, task),
				release: (seat, task) => this.#releaseSeat(seat, task),
				notice: (line) => options.onNotice?.(line),
				charBudget: options.taskCardChars,
				errorChars: options.errorSummaryChars,
				maxAttempts: options.maxFixRounds,
				autoFix: options.autoFix,
				fixer,
				verifier,
				escalateTo: leadId,
				displayNames,
			});
			this.#pheromone = new TaskPheromoneRecorder({
				store: options.taskStore,
				errorChars: options.errorSummaryChars,
				notice: (line) => options.onNotice?.(line),
			});
		}
	}

	get active(): boolean {
		return this.#active;
	}

	get context(): SwarmContext {
		return this.#context;
	}

	get seats(): readonly SwarmSeat[] {
		return this.#seats;
	}

	get mainTools(): readonly AnyTool[] {
		return this.#mainTools;
	}

	get mainBoardTools(): readonly AnyTool[] {
		return this.#mainBoardTools;
	}

	get noteStore(): SwarmNoteStore {
		return this.#noteStore;
	}

	/** Wakes waiting for a concurrency slot. */
	get pendingCount(): number {
		return this.#queue.length;
	}

	boardReport(): BoardReport | undefined {
		return this.#dispatcher?.report();
	}

	memberSession(id: string): AgentSession | undefined {
		return this.#members.get(id)?.session;
	}

	start(task: string): void {
		this.#task = task;
		const lead = this.#seats.find((seat) => seat.role === "lead") ?? this.#seats[0];
		if (this.#context === "task" && this.#options.taskStore && lead) {
			const subject = (task.split(/\r?\n/, 1)[0] ?? "").trim() || "swarm task";
			this.#options.taskStore.create(subject, task, undefined, lead.id, [], { kind: "plan", createdBy: "user" });
			this.#dispatcher?.kick();
		} else {
			for (const seat of this.#seats) {
				this.deliver({ kind: "user" }, seat.id, seatBriefing(seat, this.#seats, task));
			}
		}
		this.#emitState(true);
	}

	deliver(from: SwarmSender, to: SwarmTarget, text: string, opts?: { wake?: boolean }): DeliveryOutcome {
		if (!this.#active) {
			return {
				ok: false,
				receipts: [{ to, status: "refused", reason: "the swarm is not active — start one with /swarm <task>" }],
			};
		}
		const policy = this.#policyRefusal(from, to, text);
		const receipts: DeliveryReceipt[] = policy
			? [{ to, status: "refused", reason: policy }]
			: from.kind === "member" && to === from.id
				? [{ to, status: "refused", reason: "that is yourself — address another seat, main or all" }]
				: this.#recipientsFor(from, to).map((target) => this.#deliverOne(from, target, text, opts));
		const outcome: DeliveryOutcome = { ok: receipts.some((receipt) => receipt.status !== "refused"), receipts };
		if (outcome.ok && from.kind === "member") {
			const member = this.#members.get(from.id);
			if (member) member.messagesThisRun += this.#messageCost(from, to);
		}
		const tag = from.kind === "member" ? from.id : undefined;
		this.#notify(swarmLine(from, to, text), tag);
		return outcome;
	}

	addNote(from: SwarmSender, to: string, kind: SwarmNoteKind, text: string, wake: boolean): NoteOutcome {
		if (!this.#active)
			return { ok: false, message: "Refused: the swarm is not active — start one with /swarm <task>." };
		const target = to.trim();
		if (target !== "all" && !this.#members.has(target)) {
			return {
				ok: false,
				message: `Refused: unknown seat "${target}". Valid targets: ${this.#seats.map((seat) => seat.tag).join(", ")} | all.`,
			};
		}
		const author = from.kind === "member" ? from.id : from.kind === "main" ? "main" : "user";
		if (from.kind === "member" && target === author) {
			return { ok: false, message: "Refused: a note to yourself has nowhere to go." };
		}
		if (from.kind === "member") {
			const member = this.#members.get(author);
			if (!member) return { ok: false, message: `Refused: unknown sender "${author}".` };
			if (member.notesThisRun >= this.#maxNotesPerRun) {
				return {
					ok: false,
					message: `Refused: note budget reached (${this.#maxNotesPerRun} per run) — use SwarmMessage for one direct question or end your turn.`,
				};
			}
		}
		const result = this.#noteStore.add({
			author,
			target,
			kind,
			text,
			ttlMs: this.#options.noteTtlMs,
		});
		if (!result.ok) return { ok: false, message: `Refused: ${result.reason}.` };
		if (from.kind === "member") {
			const member = this.#members.get(author);
			if (member) member.notesThisRun++;
		}
		let wakeDetail = "";
		if (wake) {
			const targets =
				target === "all" ? this.#seats.filter((seat) => seat.id !== author).map((seat) => seat.id) : [target];
			const woken = targets.filter((id) => this.#wakeForNote(from, id));
			const missed = targets.length - woken.length;
			if (woken.length > 0) wakeDetail = ` — woken: ${woken.map((id) => `[${id}]`).join(", ")}`;
			if (missed > 0)
				wakeDetail += `${wakeDetail ? ";" : " —"} ${missed} stopped/unknown target(s) skipped; the note stays queued`;
		}
		const tag = from.kind === "member" ? author : undefined;
		this.#notify(`[swarm] [${author}] note (${kind}) → [${target}]: ${text.slice(0, SWARM_LINE_PREVIEW_CHARS)}`, tag);
		return {
			ok: true,
			message: `Note left for [${target}]${wake ? wakeDetail : " — it will arrive with the target's next request."}`,
		};
	}

	off(): SwarmSeatStatus[] {
		if (this.#active) {
			this.#active = false;
			if (this.#watchdog !== undefined) {
				clearInterval(this.#watchdog);
				this.#watchdog = undefined;
			}
			if (this.#stateTimer !== undefined) {
				clearTimeout(this.#stateTimer);
				this.#stateTimer = undefined;
			}
			this.#dispatcher?.dispose();
			this.#dispatcher = undefined;
			for (const member of this.#members.values()) {
				member.state = "stopped";
				try {
					member.session?.abort();
				} catch {
					// The swarm is stopping either way; keep tearing down the rest.
				}
			}
			const dropped = [...this.#held.values()].reduce((count, list) => count + list.length, 0);
			const queued = this.#queue.length;
			this.#queue = [];
			this.#held.clear();
			// Notes are scratch state for the swarm that left them; they do not
			// outlive the seats.
			this.#noteStore.clear();
			if (dropped > 0) {
				this.#options.report?.(
					`[swarm] ${dropped} undelivered swarm message${dropped === 1 ? "" : "s"} dropped at stop.`,
				);
			}
			if (queued > 0) {
				this.#options.report?.(`[swarm] ${queued} queued wake${queued === 1 ? "" : "s"} dropped at stop.`);
			}
			try {
				this.#options.onDisband?.();
			} catch {
				// Stopping is not negotiable.
			}
			this.#emitState(true);
		}
		return this.status();
	}

	status(): SwarmSeatStatus[] {
		return this.#seats.map((seat) => {
			const member = this.#members.get(seat.id);
			if (!member) throw new Error(`swarm member missing at construction: ${seat.id}`);
			const model = member.session?.model ?? member.model;
			return {
				id: seat.id,
				tag: seat.tag,
				role: seat.role,
				colorIndex: seat.colorIndex,
				modelRef: member.modelRef,
				model: `${model.provider}/${model.id}`,
				pendingRef: member.pendingRef,
				state: member.state,
				turns: member.turns,
				costUSD: this.#memberCost(member),
				unpriced: model.pricing === undefined,
				lastActivity: member.lastActivity,
				messages: member.session?.messages.length ?? 0,
				effort: member.effort,
			};
		});
	}

	#activeRuns(): number {
		let count = 0;
		for (const member of this.#members.values()) {
			if (member.session?.isRunning === true) count++;
		}
		return count;
	}

	#hasSlot(): boolean {
		return this.#activeRuns() < this.#maxConcurrent;
	}

	#isQueued(seatId: string): boolean {
		return this.#queue.some((entry) => (entry.kind === "task" ? entry.seatId : entry.target) === seatId);
	}

	#enqueue(entry: PendingWake): void {
		let at = this.#queue.length;
		while (at > 0 && (this.#queue[at - 1]?.priority ?? 0) > entry.priority) at--;
		this.#queue.splice(at, 0, entry);
		this.#emitState();
	}

	#messagePriority(from: SwarmSender): number {
		if (from.kind === "user") return 0;
		if (from.kind === "member" && this.#members.get(from.id)?.seat.role === "lead") return 1;
		return 2;
	}

	#drainQueue(): void {
		if (!this.#active) return;
		while (this.#queue.length > 0 && this.#hasSlot()) {
			const entry = this.#queue.shift();
			if (!entry) break;
			this.#emitState();
			if (entry.kind === "message") {
				this.#deliverOneNow(entry.from, entry.target, entry.text, { wake: entry.wake });
			} else if (entry.kind === "note") {
				this.#wakeForNoteNow(entry.from, entry.target);
			} else {
				this.#wakeForTaskNow(entry.seatId, entry.card, entry.task);
			}
		}
	}

	#setEffort(member: MemberRuntime, text: string): void {
		member.effort = taskScaleThinkingLevel(classifyTask(text));
	}

	#taskEffort(task: AgentTask): string {
		const description = typeof task.description === "string" ? task.description : "";
		return `${task.subject}\n${description}`;
	}

	/**
	 * Price only the messages that arrived since the last call. A lead session
	 * lives for the whole swarm and a budget check runs on every turn, so walking
	 * its entire transcript per turn would grow with the conversation.
	 */
	#liveCost(member: MemberRuntime): number {
		const session = member.session;
		if (!session) return 0;
		const messages = session.messages;
		const cached = member.sessionCost;
		if (!cached || cached.session !== session || cached.messages !== messages || cached.count > messages.length) {
			const usd = costStateFromMessages(messages).totalCostUSD;
			member.sessionCost = { session, messages, count: messages.length, usd };
			return usd;
		}
		if (cached.count === messages.length) return cached.usd;
		cached.usd += costStateFromMessages(messages.slice(cached.count)).totalCostUSD;
		cached.count = messages.length;
		return cached.usd;
	}

	#notify(text: string, tag?: string): void {
		try {
			if (this.#options.onTaggedNotice) {
				const member = tag ? this.#members.get(tag) : undefined;
				this.#options.onTaggedNotice({ tag, colorIndex: member?.seat.colorIndex, text });
			} else {
				this.#options.onNotice?.(text);
			}
		} catch {
			// A UI subscriber's bug must not cost the swarm.
		}
	}

	/**
	 * Publish a state snapshot. Active snapshots are coalesced to 4 per second
	 * so a 30-seat swarm does not rebuild and rewrite its ledger on every turn;
	 * start and stop force an immediate snapshot.
	 */
	#emitState(force = false): void {
		const publish = (): void => {
			this.#stateTimer = undefined;
			this.#lastStateAt = Date.now();
			try {
				this.#options.onState?.({
					task: this.#task,
					active: this.#active,
					at: new Date().toISOString(),
					members: this.status(),
				});
			} catch {
				// Book-keeping must not leash the swarm.
			}
		};
		if (force) {
			if (this.#stateTimer !== undefined) {
				clearTimeout(this.#stateTimer);
				this.#stateTimer = undefined;
			}
			publish();
			return;
		}
		const elapsed = Date.now() - this.#lastStateAt;
		if (elapsed >= SwarmBand.#STATE_INTERVAL_MS) {
			if (this.#stateTimer !== undefined) {
				clearTimeout(this.#stateTimer);
				this.#stateTimer = undefined;
			}
			publish();
			return;
		}
		if (this.#stateTimer === undefined) {
			this.#stateTimer = setTimeout(publish, SwarmBand.#STATE_INTERVAL_MS - elapsed);
			this.#stateTimer.unref?.();
		}
	}

	/** A broadcast costs one unit per recipient, so `all` is never a cheap way around the budget. */
	#messageCost(from: SwarmSender, to: SwarmTarget): number {
		if (to !== "all") return 1;
		// A broadcast consumes at least one full run's budget at scale, so it can
		// never be a cheap way around the cap in a 30-seat swarm.
		return Math.min(this.#maxMessagesPerRun, Math.max(1, this.#recipientsFor(from, to).length));
	}

	#policyRefusal(from: SwarmSender, to: SwarmTarget, text: string): string | undefined {
		if (text.trim() === "") return "an empty message has nothing to deliver";
		if (text.length > this.#maxMessageChars) {
			return `message is ${text.length} characters — the limit is ${this.#maxMessageChars}; shorten it`;
		}
		if (to !== "all" && to !== "main" && !this.#members.has(to)) {
			return `unknown seat "${to}" — valid targets: ${this.#seats.map((seat) => seat.tag).join(", ")} | main | all`;
		}
		if (from.kind === "member") {
			const member = this.#members.get(from.id);
			if (!member) return `unknown sender "${from.id}"`;
			const cost = this.#messageCost(from, to);
			if (member.messagesThisRun + cost > this.#maxMessagesPerRun) {
				return `message budget reached (${this.#maxMessagesPerRun} per run; this send costs ${cost}) — put durable work on the board or end your turn`;
			}
		}
		return undefined;
	}

	#recipientsFor(from: SwarmSender, to: SwarmTarget): Array<string | "main"> {
		if (to !== "all") return [to];
		const rest: Array<string | "main"> = this.#seats
			.map((seat) => seat.id)
			.filter((id) => !(from.kind === "member" && from.id === id));
		if (from.kind === "member") rest.push("main");
		return rest;
	}

	#deliverOne(from: SwarmSender, target: string | "main", text: string, opts?: { wake?: boolean }): DeliveryReceipt {
		const wake = opts?.wake ?? true;
		if (target === "main") return this.#deliverOneNow(from, target, text, opts);
		const member = this.#members.get(target);
		if (!member) return { to: target, status: "refused", reason: `unknown member "${target}"` };
		if (member.state === "stopped") {
			if (!wake) {
				this.#hold(target, from, text);
				return { to: target, status: "held" };
			}
			if (from.kind !== "user") {
				return this.#stoppedRefusal(member);
			}
			if (!this.#hasSlot()) {
				this.#enqueue({ kind: "message", target, from, text, wake, priority: this.#messagePriority(from) });
				return { to: target, status: "queued" };
			}
			return this.#deliverOneNow(from, target, text, opts);
		}
		if (!wake && !(member.session?.isRunning ?? false)) {
			this.#hold(target, from, text);
			return { to: target, status: "held" };
		}
		// A follow-up to an already-running seat shares that run; only a wake that
		// would start a new run has to wait for a concurrency slot.
		if (!(member.session?.isRunning ?? false) && !this.#hasSlot()) {
			this.#enqueue({ kind: "message", target, from, text, wake, priority: this.#messagePriority(from) });
			return { to: target, status: "queued" };
		}
		return this.#deliverOneNow(from, target, text, opts);
	}

	#stoppedRefusal(member: MemberRuntime): DeliveryReceipt {
		return {
			to: member.seat.id,
			status: "refused",
			reason: `[${member.seat.tag}] is stopped after a failed run — only the user can revive it (/swarm say ${member.seat.id} <task>)`,
		};
	}

	#deliverOneNow(from: SwarmSender, target: string | "main", text: string, opts?: { wake?: boolean }): DeliveryReceipt {
		const wake = opts?.wake ?? true;
		if (target === "main") {
			const main = this.#options.getMain?.() ?? null;
			if (!main) return { to: "main", status: "refused", reason: "no main session is connected" };
			if (!wake && !main.isRunning) {
				this.#hold(target, from, text);
				return { to: "main", status: "held" };
			}
			const wasRunning = main.isRunning;
			main.followUp(this.#release(target, swarmEnvelope(from, text)));
			return { to: "main", status: wasRunning ? "queued" : "woken" };
		}
		const member = this.#members.get(target);
		if (!member) return { to: target, status: "refused", reason: `unknown member "${target}"` };
		if (member.state === "stopped") {
			if (!wake) {
				this.#hold(target, from, text);
				return { to: target, status: "held" };
			}
			if (from.kind !== "user") return this.#stoppedRefusal(member);
			member.state = "idle";
			this.#setEffort(member, text);
			const revived = this.#ensureSession(member);
			this.#tryLateResolve(member);
			this.#applyAxes(member);
			revived.followUp(this.#release(target, swarmEnvelope(from, text)));
			return { to: target, status: "revived" };
		}
		if (!wake && !(member.session?.isRunning ?? false)) {
			this.#hold(target, from, text);
			return { to: target, status: "held" };
		}
		const wasRunning = member.session?.isRunning ?? false;
		if (!wasRunning) this.#setEffort(member, text);
		const session = this.#ensureSession(member);
		this.#tryLateResolve(member);
		this.#applyAxes(member);
		session.followUp(this.#release(target, swarmEnvelope(from, text)));
		return { to: target, status: wasRunning ? "queued" : "woken" };
	}

	#hold(target: string | "main", from: SwarmSender, text: string): void {
		const list = this.#held.get(target) ?? [];
		list.push(swarmEnvelope(from, text));
		this.#held.set(target, list);
	}

	#release(target: string | "main", envelope: string): string {
		const held = this.#held.get(target);
		if (!held || held.length === 0) return envelope;
		this.#held.delete(target);
		return [...held, envelope].join("\n\n");
	}

	#wakeForNote(from: SwarmSender, target: string): boolean {
		const member = this.#members.get(target);
		if (!member || member.state === "stopped") return false;
		if (!(member.session?.isRunning ?? false) && !this.#hasSlot()) {
			this.#enqueue({ kind: "note", target, from, priority: 3 });
			return true;
		}
		return this.#wakeForNoteNow(from, target);
	}

	#wakeForNoteNow(from: SwarmSender, target: string): boolean {
		const member = this.#members.get(target);
		if (!member || member.state === "stopped") return false;
		const session = this.#ensureSession(member);
		this.#tryLateResolve(member);
		this.#applyAxes(member);
		session.followUp(
			swarmEnvelope(from, "You have an unread swarm note. It is attached to this request — read it and continue."),
		);
		return true;
	}

	/**
	 * Move a member to another model ref for its next task. Escalated auto-light
	 * workers follow the session model; a fresh task restores the light ref.
	 */
	#applyModelRef(member: MemberRuntime, ref: string): void {
		if (member.modelRef === ref) return;
		member.modelRef = ref;
		member.pendingRef = undefined;
		if (ref === SESSION_MODEL_REF) {
			const live = this.#options.model();
			member.model = live;
			member.session?.setModel(live);
			member.wiring?.rebuild(live, undefined);
			return;
		}
		const resolved = this.#resolveRef(ref);
		if (resolved.model) {
			member.model = resolved.model;
			member.session?.setModel(resolved.model);
			member.wiring?.rebuild(resolved.model, undefined);
			return;
		}
		member.pendingRef = resolved.pendingRef;
		const fallback = this.#options.model();
		member.model = fallback;
		member.session?.setModel(fallback);
		member.wiring?.rebuild(fallback, undefined);
	}

	#applyTaskModel(member: MemberRuntime, task: AgentTask): void {
		if (!member.autoLight) return;
		const escalate = task.kind === "fix" || task.kind === "escalate" || (task.attempts ?? 0) > 0;
		const desired = escalate ? SESSION_MODEL_REF : member.configuredModelRef;
		if (member.modelRef === desired) return;
		const previous = member.modelRef;
		this.#applyModelRef(member, desired);
		if (escalate) {
			this.#options.report?.(
				`[swarm] [${member.seat.tag}]: retry/repair task #${task.id} — escalated from ${previous} to the session model.`,
			);
		} else {
			this.#options.report?.(`[swarm] [${member.seat.tag}]: fresh task #${task.id} — back on ${desired}.`);
		}
	}

	#tryLateResolve(member: MemberRuntime): void {
		if (!member.pendingRef) return;
		const ref = member.pendingRef;
		const resolved = this.#options.resolveModel?.(ref);
		if (!resolved || !(this.#options.canRunModel?.(resolved) ?? true)) return;
		member.model = resolved;
		member.session?.setModel(resolved);
		member.wiring?.rebuild(resolved, undefined);
		member.pendingRef = undefined;
		this.#options.report?.(`[swarm] [${member.seat.tag}]: model "${ref}" is now available — switched to it.`);
	}

	#applyAxes(member: MemberRuntime): void {
		// A seat following the session model must follow a `/model` switch made
		// while the swarm is alive; an explicit seat/role model stays pinned.
		if (member.modelRef === SESSION_MODEL_REF) {
			const live = this.#options.model();
			const current = member.session?.model ?? member.model;
			if (live.provider !== current.provider || live.id !== current.id) {
				member.model = live;
				member.session?.setModel(live);
				member.wiring?.rebuild(live, undefined);
			}
		}
		const session = member.session;
		if (!session) return;
		const mode = this.#options.permissionMode?.();
		const sandbox = this.#options.sandbox?.();
		if (mode !== undefined || sandbox !== undefined) {
			session.setMode(mode ?? session.permissionMode, sandbox);
		}
		const network = this.#options.network?.();
		if (network !== undefined) session.setNetwork(network);
	}

	#runtime(seat: SwarmSeat): MemberRuntime {
		const options = this.#options;
		const ref = modelRefForSeat(options.models, seat);
		const configured = ref !== SESSION_MODEL_REF ? this.#resolveRef(ref) : undefined;
		if (ref !== SESSION_MODEL_REF && !configured?.model) {
			options.report?.(
				`[swarm] [${seat.tag}]: model "${ref}" is not available — running on the session model for now; it will switch over the moment it is.`,
			);
		}
		return {
			seat,
			session: undefined,
			wiring: undefined,
			modelRef: ref,
			configuredModelRef: ref,
			autoLight: options.autoLightSeats?.includes(seat.id) === true,
			pendingRef: configured?.pendingRef,
			model: configured?.model ?? options.model(),
			state: "idle",
			turns: 0,
			settledCostUSD: 0,
			offTranscriptUsage: new CostTracker(),
			lastActivity: null,
			lastEventAt: Date.now(),
			stallNotified: false,
			currentTaskId: undefined,
			pendingDispose: false,
			messagesThisRun: 0,
			notesThisRun: 0,
			effort: undefined,
			sessionCost: undefined,
			reportedUsage: new WeakSet(),
		};
	}

	#recoverBoard(store: TaskStore, seats: readonly SwarmSeat[]): void {
		const ids = new Set(seats.map((seat) => seat.id));
		for (const task of store.list()) {
			if (task.status !== "in_progress") continue;
			if (!task.owner || !ids.has(task.owner)) continue;
			store.update(task.id, { status: "pending", attempts: (task.attempts ?? 0) + 1 });
			this.#options.onNotice?.(
				`[blackboard] #${task.id} ${task.subject} was in progress when its swarm stopped — returned to pending.`,
			);
		}
	}

	#ensureSession(member: MemberRuntime): AgentSession {
		if (member.session) return member.session;
		const options = this.#options;
		const seat = member.seat;
		const spillOutput: SpillWriter = (request) => writeToolOutput(request, { cwd: options.cwd, sessionId: undefined });
		const wiring = createCompactionWiring({
			model: member.model,
			store: undefined,
			streamFn: options.streamFn,
			trimOldToolResults: options.trimOldToolResults,
			tuning: options.compactionTuning,
			spillOutput,
			report: (text) => options.report?.(`[swarm] [${seat.tag}]: ${text}`),
			onSummaryUsage: (provider, modelId, usage) => {
				member.offTranscriptUsage.recordUsage(provider, modelId, usage);
				this.#reportUsage(provider, modelId, usage);
			},
			onDroppedUsage: (provider, modelId, usage) => member.offTranscriptUsage.recordUsage(provider, modelId, usage),
		});
		const memberTools = this.#memberTools(seat);
		const readOnlyToolNames = collectReadOnlyToolNames(memberTools);
		const limits: SwarmPromptLimits = {
			maxMessageChars: this.#maxMessageChars,
			maxMessagesPerRun: this.#maxMessagesPerRun,
			noteChars: this.#noteStore.maxNoteChars,
		};
		const session = new AgentSession({
			model: member.model,
			systemPrompt: seatSystemPrompt(seat, this.#seats, this.#context, limits),
			tools: memberTools,
			cwd: options.cwd,
			maxTurns: options.maxTurns,
			deps: {
				streamFn: options.streamFn,
				// A level the user pinned wins; otherwise the task-scaled effort for
				// this seat applies (complex -> high, trivial -> low, standard leaves
				// the provider's own sweet-spot default in place).
				thinkingLevel: () => options.thinkingLevel?.() ?? member.effort,
				spillOutput,
				checkCompaction: wiring.checkCompaction,
				hooks: {
					transformContext: (context) => {
						const notes = this.#noteStore.drainFor(seat.id);
						if (notes.length === 0) return context;
						return { ...context, messages: [...context.messages, userMessage(formatSwarmNotesBlock(notes))] };
					},
				},
				canUseTool: async (toolName, input, ctx) => {
					const decision = evaluatePermissions(toolName, input, {
						mode: ctx.mode,
						sandbox: ctx.sandbox,
						rules: options.getPermissionRules?.() ?? [],
						cwd: options.cwd,
						readOnlyToolNames,
						yolo: options.yolo?.() ?? false,
					});
					if (decision.behavior !== "ask") return decision;
					if (
						toolName === SWARM_MESSAGE_TOOL_NAME ||
						toolName === SWARM_NOTE_TOOL_NAME ||
						(TASK_BOARD_TOOL_NAMES as readonly string[]).includes(toolName)
					) {
						return { behavior: "allow" };
					}
					return {
						behavior: "deny",
						message: decision.message ?? `Permission required for ${toolName} (a swarm member has no dialog to ask in)`,
					};
				},
			},
		});
		member.session = session;
		member.wiring = wiring;
		member.lastEventAt = Date.now();
		member.stallNotified = false;
		member.messagesThisRun = 0;
		member.notesThisRun = 0;
		session.on((event) => this.#onMemberEvent(member, session, event));
		return session;
	}

	#disposeMember(member: MemberRuntime): void {
		const session = member.session;
		if (session) this.#flushMemberUsage(member, session);
		const sessionCost = this.#liveCost(member);
		member.session = undefined;
		member.wiring = undefined;
		member.pendingDispose = false;
		member.currentTaskId = undefined;
		member.sessionCost = undefined;
		if (!session) return;
		member.settledCostUSD += sessionCost;
		try {
			session.abort();
		} catch {
			// The transcript is already off the member.
		}
		if (member.state !== "stopped") member.state = "idle";
	}

	#wakeForTask(seatId: string, card: string, task: AgentTask): void {
		const member = this.#members.get(seatId);
		if (!member) return;
		if (member.state === "stopped") {
			this.#options.report?.(
				`[swarm] [${member.seat.tag}] is stopped — task #${task.id} was not delivered. /swarm say ${member.seat.id} <task> revives it.`,
			);
			return;
		}
		if (!(member.session?.isRunning ?? false) && !this.#hasSlot()) {
			this.#enqueue({ kind: "task", seatId, card, task, priority: 1 });
			return;
		}
		this.#wakeForTaskNow(seatId, card, task);
	}

	#wakeForTaskNow(seatId: string, card: string, task: AgentTask): void {
		const member = this.#members.get(seatId);
		if (!member) return;
		if (member.state === "stopped") {
			this.#options.report?.(
				`[swarm] [${member.seat.tag}] is stopped — task #${task.id} was not delivered. /swarm say ${member.seat.id} <task> revives it.`,
			);
			return;
		}
		const resumedTask = member.currentTaskId === task.id && member.session !== undefined;
		this.#applyTaskModel(member, task);
		if (!(member.session?.isRunning ?? false)) this.#setEffort(member, this.#taskEffort(task));
		const session = this.#ensureSession(member);
		if (!resumedTask) {
			member.messagesThisRun = 0;
			member.notesThisRun = 0;
		}
		member.currentTaskId = task.id;
		member.pendingDispose = false;
		this.#tryLateResolve(member);
		this.#applyAxes(member);
		const text = member.seat.role === "lead" ? `${leadWake(this.#seats)}\n\n${card}` : card;
		session.followUp(text);
	}

	#releaseSeat(seatId: string, _task: AgentTask): void {
		const member = this.#members.get(seatId);
		if (!member?.session) return;
		// The lead keeps its conversation for the swarm's lifetime; workers are
		// task-scoped and lose theirs at the task boundary. Clearing the finished
		// task id stops a later ad-hoc lead run from being mistaken for a terminal
		// task boundary and disposing the persistent lead session.
		if (member.seat.role === "lead") {
			member.currentTaskId = undefined;
			member.pendingDispose = false;
			return;
		}
		if (member.session.isRunning) {
			member.pendingDispose = true;
			return;
		}
		this.#disposeMember(member);
	}

	#resolveRef(ref: string): { model?: Model; pendingRef?: string } {
		const resolved = this.#options.resolveModel?.(ref);
		if (resolved && (this.#options.canRunModel?.(resolved) ?? true)) return { model: resolved };
		return { pendingRef: ref };
	}

	#memberTools(seat: SwarmSeat): AnyTool[] {
		const targets = this.#seats.map((entry) => entry.id);
		let table = [...this.#options.allTools, ...(this.#options.mcpTools?.() ?? [])];
		if (this.#options.taskStore) {
			// Replace the stock board tools with per-seat guarded ones: a worker
			// cannot complete or edit another seat's task, change acceptance or
			// commands, or declare a verdict the command evidence does not support.
			table = table.filter((tool) => !(TASK_BOARD_TOOL_NAMES as readonly string[]).includes(tool.name));
			table.push(...createSwarmBoardTools(this.#options.taskStore, seat, this.#seats, this.#boardReadTools));
		}
		const messageTool = createSwarmMessageTool(
			(to, message, opts) => this.deliver({ kind: "member", id: seat.id }, to, message, opts),
			targets,
			{ maxChars: this.#maxMessageChars },
		);
		const noteTool = createSwarmNoteTool(
			(to, kind, text, wake) => this.addNote({ kind: "member", id: seat.id }, to, kind, text, wake),
			targets,
			this.#noteStore.maxNoteChars,
		);
		return [...table, messageTool, noteTool];
	}

	#reportUsage(provider: string, modelId: string, usage: Usage): void {
		this.#options.onUsage?.(provider, modelId, usage, 0, { kind: "subagent" });
	}

	#reportMessageUsage(member: MemberRuntime, message: AgentMessage): void {
		if (message.role !== "assistant" || member.reportedUsage.has(message)) return;
		member.reportedUsage.add(message);
		this.#reportUsage(message.provider, message.model, message.usage);
	}

	#flushMemberUsage(member: MemberRuntime, session: AgentSession): void {
		for (let index = session.messages.length - 1; index >= 0; index--) {
			const message = session.messages[index];
			if (message?.role !== "assistant") continue;
			if (member.reportedUsage.has(message)) break;
			this.#reportMessageUsage(member, message);
		}
	}

	#onMemberEvent(member: MemberRuntime, session: AgentSession, event: AgentEvent): void {
		if (member.session !== session) return;
		member.lastEventAt = Date.now();
		member.stallNotified = false;
		if (event.type === "agent_start") {
			if (member.state !== "stopped") member.state = "live";
			if (this.#active) this.#emitState();
		} else if (event.type === "turn_end") {
			this.#reportMessageUsage(member, event.message);
			member.turns++;
			this.#checkBudget();
			if (this.#active) this.#emitState();
		} else if (event.type === "agent_end") {
			this.#flushMemberUsage(member, session);
			member.messagesThisRun = 0;
			member.notesThisRun = 0;
			if (event.reason === "error" || event.reason === "max_turns") {
				member.state = "stopped";
				const detail = event.errorMessage ? ` (${event.errorMessage})` : "";
				this.#options.report?.(
					`[swarm] [${member.seat.tag}] stopped after its run ended with ${event.reason}${detail}. The rest of the swarm keeps going; only the user can bring it back — /swarm say ${member.seat.id} <task>.`,
				);
			} else if (member.state !== "stopped") {
				member.state = "idle";
			}
			if (this.#active) {
				// A workless worker session is an ad-hoc reply to a message or note;
				// it must not survive into the next task and leak its transcript.
				const adHoc = this.#context === "task" && member.seat.role !== "lead" && member.currentTaskId === undefined;
				const workerTaskDone = member.seat.role !== "lead" && this.#taskTerminal(member);
				if (member.pendingDispose || adHoc || workerTaskDone) this.#disposeMember(member);
				this.#emitState();
				this.#dispatcher?.kick();
				// Release happens on a timer so the ending session's `isRunning` has
				// cleared before the next queued wake takes the freed slot.
				const drain = setTimeout(() => this.#drainQueue(), 0);
				drain.unref?.();
			}
		} else if (event.type === "tool_execution_start") {
			member.lastActivity = `${event.toolName}: running`;
			this.#pheromone?.begin(event.callId, event.toolName, event.input);
		} else if (event.type === "tool_execution_end") {
			member.lastActivity = `${event.toolName}: ${event.result.isError ? "error" : "ok"}`;
			this.#pheromone?.record(member.seat.id, member.currentTaskId, event.toolName, event.callId, event.result);
		}
	}

	#taskTerminal(member: MemberRuntime): boolean {
		if (!member.currentTaskId) return false;
		return this.#options.taskStore?.get(member.currentTaskId)?.status === "completed";
	}

	#startWatchdog(): ReturnType<typeof setInterval> | undefined {
		const threshold = this.#options.stallNoticeMs ?? DEFAULT_STALL_NOTICE_MS;
		if (threshold <= 0) return undefined;
		const every = this.#options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
		const timer = setInterval(() => this.#sweepQuiet(), every);
		timer.unref();
		return timer;
	}

	#sweepQuiet(): void {
		if (!this.#active) return;
		const threshold = this.#options.stallNoticeMs ?? DEFAULT_STALL_NOTICE_MS;
		const now = Date.now();
		for (const member of this.#members.values()) {
			if (member.state !== "live" || member.stallNotified) continue;
			const quiet = now - member.lastEventAt;
			if (quiet < threshold) continue;
			member.stallNotified = true;
			const seconds = Math.round(quiet / 1000);
			this.#notify(
				`[swarm] [${member.seat.tag}] has been quiet for ${seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`} (last: ${member.lastActivity ?? "no tool activity"}) — nothing was stopped; /swarm status shows the swarm.`,
				member.seat.id,
			);
		}
	}

	#memberCost(member: MemberRuntime): number {
		return member.settledCostUSD + this.#liveCost(member) + member.offTranscriptUsage.state.totalCostUSD;
	}

	#totalCost(): number {
		let total = 0;
		for (const member of this.#members.values()) total += this.#memberCost(member);
		return total;
	}

	#checkBudget(): void {
		const ceiling = this.#options.maxCostUSD;
		if (ceiling === undefined || !this.#active) return;
		const total = this.#totalCost();
		if (total <= ceiling) return;
		const members = this.off();
		this.#options.report?.(
			`[swarm] budget ceiling crossed — $${total.toFixed(4)} spent, $${ceiling.toFixed(4)} allowed. Final tally:\n${memberTallyLines(members).join("\n")}\nThe swarm is off; /swarm <task> starts a new one.`,
		);
	}
}

// ---------------------------------------------------------------------------
// Commands and mentions
// ---------------------------------------------------------------------------

export type SwarmCommand =
	| { kind: "start"; task: string }
	| { kind: "off" }
	| { kind: "status"; full?: boolean }
	| { kind: "models" }
	| { kind: "agents"; count?: number }
	| { kind: "say"; target: string; text: string }
	| { kind: "note"; target: string; text: string }
	| { kind: "notes"; clear?: boolean }
	| { kind: "usage" };

export function swarmUsage(seats: readonly string[] = ["lead", "w1"]): string {
	return `Usage: /swarm <task> · /swarm status [full] · /swarm off · /swarm models · /swarm agents <${SWARM_MIN_AGENTS}-${SWARM_MAX_AGENTS}> · /swarm say <${seats.join("|")}|all> <text> · /swarm note [<tag>|all] <text> · /swarm notes [clear]`;
}

export function parseSwarmCommand(arg: string, seatIds: readonly string[] = ["lead", "w1"]): SwarmCommand {
	const trimmed = arg.trim();
	if (trimmed === "") return { kind: "usage" };
	if (trimmed === "off") return { kind: "off" };
	if (trimmed === "status") return { kind: "status" };
	if (trimmed === "status full") return { kind: "status", full: true };
	if (trimmed === "models") return { kind: "models" };
	if (trimmed === "notes") return { kind: "notes" };
	if (trimmed === "notes clear") return { kind: "notes", clear: true };
	if (trimmed === "agents") return { kind: "agents" };
	if (trimmed.startsWith("agents ")) {
		const value = Number(trimmed.slice("agents ".length).trim());
		if (!Number.isInteger(value)) return { kind: "usage" };
		return { kind: "agents", count: value };
	}
	if (trimmed === "start") return { kind: "usage" };
	if (trimmed.startsWith("start ")) {
		const task = trimmed.slice("start ".length).trim();
		return task ? { kind: "start", task } : { kind: "usage" };
	}
	if (trimmed === "it") return { kind: "start", task: "" };
	if (trimmed.startsWith("it ")) {
		const task = trimmed.slice("it ".length).trim();
		return task ? { kind: "start", task } : { kind: "usage" };
	}
	if (trimmed === "say") return { kind: "usage" };
	if (trimmed.startsWith("say ")) {
		const rest = trimmed.slice("say ".length).trim();
		const split = rest.indexOf(" ");
		if (split === -1) return { kind: "usage" };
		const target = rest.slice(0, split).toLowerCase();
		const text = rest.slice(split + 1).trim();
		if (!text) return { kind: "usage" };
		if (target === "all" || seatIds.includes(target)) return { kind: "say", target, text };
		return { kind: "usage" };
	}
	if (trimmed === "note") return { kind: "usage" };
	if (trimmed.startsWith("note ")) {
		const rest = trimmed.slice("note ".length).trim();
		if (!rest) return { kind: "usage" };
		const split = rest.indexOf(" ");
		const first = (split === -1 ? rest : rest.slice(0, split)).toLowerCase();
		const lead = seatIds.find((id) => id === "lead") ?? seatIds[0] ?? "lead";
		if ((first === "all" || seatIds.includes(first)) && split !== -1) {
			const text = rest.slice(split + 1).trim();
			return text ? { kind: "note", target: first, text } : { kind: "usage" };
		}
		if (first === "all" || seatIds.includes(first)) return { kind: "usage" };
		return { kind: "note", target: lead, text: rest };
	}
	return { kind: "start", task: trimmed };
}

export function routeSwarmMention(text: string, seatIds: readonly string[]): { seat: string; text: string } | null {
	const match = /^@(\w+)\s+([\s\S]*)$/.exec(text.trim());
	if (!match) return null;
	const id = (match[1] ?? "").toLowerCase();
	if (!seatIds.includes(id)) return null;
	const body = (match[2] ?? "").trim();
	if (!body) return null;
	return { seat: id, text: body };
}

// ---------------------------------------------------------------------------
// Model picker
// ---------------------------------------------------------------------------

export interface SwarmPickOption {
	label: string;
	description: string;
}

export interface PickSwarmModelsOptions {
	pick: (title: string, items: SwarmPickOption[], initialIndex: number) => Promise<number | null>;
	sessionModel: string;
	seats: readonly SwarmSeat[];
	current?: SwarmModels;
	models?: Model[];
	signIns?: () => Promise<SubscriptionSignIns>;
}

export async function pickSwarmModels(options: PickSwarmModelsOptions): Promise<SwarmModels | null> {
	const models = options.models ?? offeredModels();
	const signIns = options.signIns ? await options.signIns() : NO_SIGN_INS;
	const slots = swarmRoleSlots(options.seats);
	const result: SwarmModels = { ...(options.current ?? {}) };
	for (let i = 0; i < slots.length; i++) {
		const slot = slots[i];
		if (!slot) return null;
		const currentRef = options.current?.[slot.role];
		const currentIndex =
			currentRef && currentRef !== SESSION_MODEL_REF
				? models.findIndex((model) => `${model.provider}/${model.id}` === currentRef)
				: -1;
		const active = currentIndex >= 0 ? currentIndex + 1 : 0;
		const items: SwarmPickOption[] = [
			{ label: `${active === 0 ? "* " : "  "}Follow the session model`, description: options.sessionModel },
			...models.map((model, row) => {
				const suffix = unrunnableSuffix(model, signIns);
				return {
					label: `${active === row + 1 ? "* " : "  "}${model.name}`,
					description: `${model.provider}/${model.id} · ${Math.round(model.contextWindow / 1000)}k context${suffix ? ` — ${suffix}` : ""}`,
				};
			}),
		];
		const title = `Swarm · [${slot.sample.tag}] (${slot.role}) — model ${i + 1}/${slots.length}`;
		const index = await options.pick(title, items, active);
		if (index === null || index < 0 || index >= items.length) return null;
		if (index === 0) {
			result[slot.role] = SESSION_MODEL_REF;
			continue;
		}
		const chosen = models[index - 1];
		if (!chosen) return null;
		result[slot.role] = `${chosen.provider}/${chosen.id}`;
	}
	return result;
}
