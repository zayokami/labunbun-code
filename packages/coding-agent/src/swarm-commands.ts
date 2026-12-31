/**
 * /swarm's app layer: settings, ledger, pickers, trigger lines and status.
 *
 * The band itself lives in `swarm.ts`; this module owns what the REPL does
 * with it. Everything is a factory over injected dependencies so tests can
 * walk the branches with a fake picker and a fake main session.
 */
import type { AgentSession, AnyTool, NetworkAxis, PermissionMode, PermissionRule, SandboxMode } from "@labunbun/agent";
import type { Model, StreamFn, ThinkingLevel, Usage } from "@labunbun/ai";
import type { TaskStore } from "@labunbun/tools";
import type { CompactionTuning } from "./compaction-wiring.ts";
import type { UsageSeat } from "./cost-tracker.ts";

/**
 * The tool-block-change cause latch. `setTools` is a cached-prefix rewrite and
 * its cause must be registered on the main session's own next `turn_start`,
 * not wherever the change happened.
 */
export interface ToolChangeLatch {
	arm(cause: string): void;
	observe(event: { type: string }): void;
	reset(): void;
}

export function createToolChangeLatch(note: (cause: string) => void): ToolChangeLatch {
	let pending: string | null = null;
	return {
		arm(cause) {
			pending = cause;
		},
		observe(event) {
			if (event.type !== "turn_start" || pending === null) return;
			note(pending);
			pending = null;
		},
		reset() {
			pending = null;
		},
	};
}

import type { SubscriptionSignIns } from "./credential-presence.ts";
import {
	formatReceipt,
	memberTallyLines,
	pickSwarmModels,
	routeSwarmMention,
	SWARM_LINE_PREVIEW_CHARS,
	SwarmBand,
	type SwarmContext,
	type SwarmPickOption,
	type SwarmSeatStatus,
	type SwarmStateSnapshot,
} from "./swarm.ts";
import {
	buildSwarmSeats,
	clampSwarmAgents,
	DEFAULT_SWARM_AGENTS,
	resolveSwarmModelPlan,
	SWARM_MAX_AGENTS,
	SWARM_MIN_AGENTS,
	type SwarmModelPolicy,
	type SwarmModels,
	type SwarmRoleModelRefs,
	type SwarmSeat,
} from "./swarm-config.ts";
import {
	foldSwarmIntoLifetime,
	readSwarmState,
	type SwarmBandRecord,
	type SwarmState,
	writeSwarmState,
} from "./swarm-state.ts";
import { writeUserSettingsNestedPatch } from "./user-settings.ts";

export interface SwarmStatusCard {
	title: string;
	details: Array<[string, string]>;
}

export interface SwarmLiveSeat {
	tag: string;
	role: string;
	colorIndex: number;
	model: string;
	effort?: string;
	turns: number;
}

export interface SwarmLiveState {
	running: number;
	total: number;
	queued: number;
	costUSD: number;
	turns: number;
	seats: SwarmLiveSeat[];
}

export interface BoardTask {
	id: string;
	subject: string;
	status: "pending" | "in_progress" | "completed";
	owner?: string;
	blockedBy?: string[];
	verdict?: "passed" | "failed";
}

export function boardLine(tasks: BoardTask[]): string {
	if (tasks.length === 0) return "Board: no tasks yet.";
	const parts = [`${tasks.length} task${tasks.length === 1 ? "" : "s"}`];
	const active = tasks
		.filter((task) => task.status === "in_progress")
		.map((task) => `#${task.id} ${task.subject}${task.owner ? ` ([${task.owner}])` : ""}`);
	if (active.length > 0) parts.push(`in_progress: ${active.join(", ")}`);
	const failing = tasks.filter((task) => task.verdict === "failed" && task.status !== "completed");
	if (failing.length > 0) parts.push(`failing: ${failing.map((task) => `#${task.id}`).join(", ")}`);
	parts.push(`${tasks.filter((task) => task.status === "pending").length} pending`);
	parts.push(`${tasks.filter((task) => task.status === "completed").length} completed`);
	return `Board: ${parts.join(" · ")}`;
}

export function seatsLine(tasks: BoardTask[], seats: readonly SwarmSeat[]): string {
	const parts = seats.map((seat) => {
		const active = tasks.find((task) => task.status === "in_progress" && task.owner === seat.id);
		return `[${seat.tag}] ${active ? `#${active.id}` : "idle"}`;
	});
	return `Seats: ${parts.join(" · ")}`;
}

export function readinessLine(tasks: BoardTask[], seats: readonly string[]): string {
	const completed = new Set(tasks.filter((task) => task.status === "completed").map((task) => task.id));
	const seatSet = new Set(seats);
	const pending = tasks.filter((task) => task.status === "pending");
	if (pending.length === 0) return "Readiness: nothing pending.";
	const unassigned = pending.filter((task) => task.owner === undefined || !seatSet.has(task.owner));
	const unassignedIds = new Set(unassigned.map((task) => task.id));
	const ready = pending.filter(
		(task) => !unassignedIds.has(task.id) && (task.blockedBy ?? []).every((id) => completed.has(id)),
	);
	const blocked = pending.length - ready.length - unassigned.length;
	const preview = ready.slice(0, 3).map((task) => `#${task.id}`);
	const names = ready.length > preview.length ? `${preview.join(", ")}, …` : preview.join(", ");
	const head = `Readiness: ${ready.length} ready${names ? ` (${names})` : ""}`;
	return `${head} · ${blocked} blocked · ${unassigned.length} unassigned`;
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

export function handoffLine(report: {
	wakes: number;
	fixes: number;
	verifications: number;
	escalations: number;
}): string {
	const turns = report.wakes * 2;
	return (
		`Handoffs: ${report.wakes} by the board — ≈${turns} model turns a relay would have spent · ` +
		`${plural(report.fixes, "fix", "fixes")} · ${plural(report.verifications, "auto-verify", "auto-verifies")} · ` +
		plural(report.escalations, "escalation")
	);
}

export interface SwarmSurfaceDeps {
	notify: (line: string) => void;
	/** A notice with an optional seat tag, so the transcript can color the tag. */
	notifyTagged?: (tag: string | undefined, colorIndex: number | undefined, line: string) => void;
	pushUserEntry: (text: string) => void;
	getSession: () => AgentSession | null;
	pick: (title: string, items: SwarmPickOption[], initialIndex: number) => Promise<number | null>;
	models?: Model[];
	signIns?: () => Promise<SubscriptionSignIns>;
	home: string | undefined;
	cwd: string;
	allTools: AnyTool[];
	mcpTools: () => AnyTool[];
	streamFn: StreamFn;
	model: () => Model;
	resolveModel: (ref: string) => Model | undefined;
	canRunModel: (model: Model) => boolean;
	thinkingLevel: () => ThinkingLevel | undefined;
	trimOldToolResults?: boolean;
	compactionTuning?: CompactionTuning;
	permissionMode: () => PermissionMode | undefined;
	sandbox: () => SandboxMode | undefined;
	network: () => NetworkAxis | undefined;
	yolo?: () => boolean | undefined;
	getPermissionRules: () => PermissionRule[];
	noteToolChange: (cause: string) => void;
	setStatusCard?: (card: SwarmStatusCard) => void;
	/** Live strip summary; null hides it once the swarm stops. */
	setSwarmLive?: (state: SwarmLiveState | null) => void;
	taskBoard?: () => BoardTask[];
	taskStore?: TaskStore;
	context?: SwarmContext;
	enabled?: boolean;
	initialModels?: SwarmModels | null;
	/** Default `auto`: unconfigured worker roles follow `roles.light` when one resolves. */
	modelPolicy?: SwarmModelPolicy;
	roleModels?: () => SwarmRoleModelRefs;
	initialAgents?: number;
	maxTurns?: number;
	maxCostUSD?: number;
	onUsage?: (provider: string, modelId: string, usage: Usage, durationMs: number, seat?: UsageSeat) => void;
	maxConcurrent?: number;
	stallNoticeMinutes?: number;
	maxFixRounds?: number;
	autoFix?: boolean;
	taskCardChars?: number;
	errorSummaryChars?: number;
	maxMessagesPerRun?: number;
	maxMessageChars?: number;
	maxNotesPerRun?: number;
	maxNotes?: number;
	maxNoteChars?: number;
	noteTtlMinutes?: number;
}

export interface SwarmSurface {
	/** Whether the swarm feature is enabled by settings. */
	enabled(): boolean;
	start(task: string): void;
	configure(): void;
	stop(): void;
	setAgents(count: number): void;
	say(target: string, text: string): void;
	note(target: string, text: string): void;
	notes(clear?: boolean): void;
	status(full?: boolean): void;
	seatIds(): string[];
	seats(): readonly SwarmSeat[];
	/** True when the line was a `swarm it` trigger or an @-mention this surface took. */
	handleInput(text: string, midRun?: boolean): boolean;
	/** True when the line was an @-mention and has been delivered to that seat. */
	handleMention(text: string): boolean;
	shutdown(): void;
}

/**
 * Parse a `swarm it` line. Returns `undefined` when the line is not the
 * trigger, otherwise the optional task text (possibly empty).
 */
export function parseSwarmIt(text: string): string | undefined {
	const match = /^swarm\s+it\b(?:\s*[:,]?\s*([\s\S]*))?$/i.exec(text.trim());
	if (!match) return undefined;
	return (match[1] ?? "").trim();
}

/** The last user prompt in the main conversation, for a bare `swarm it`. */
function lastUserPrompt(session: AgentSession | null | undefined): string | undefined {
	if (!session) return undefined;
	for (let i = session.messages.length - 1; i >= 0; i--) {
		const message = session.messages[i];
		if (message?.role !== "user") continue;
		if (typeof message.content === "string") {
			const trimmed = message.content.trim();
			if (trimmed) return trimmed;
			continue;
		}
		const text = message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n")
			.trim();
		if (text) return text;
	}
	return undefined;
}

function oneLine(text: string): string {
	const firstLine = (text.split(/\r?\n/, 1)[0] ?? "").trim();
	return firstLine.length > SWARM_LINE_PREVIEW_CHARS
		? `${firstLine.slice(0, SWARM_LINE_PREVIEW_CHARS - 1)}…`
		: firstLine;
}

function formatStamp(iso: string): string {
	return iso.slice(0, 16).replace("T", " ");
}

function turnsLabel(count: number): string {
	return `${count} ${count === 1 ? "turn" : "turns"}`;
}

function lastSwarmLine(record: SwarmBandRecord): string {
	const end = record.stoppedAt ? `stopped ${formatStamp(record.stoppedAt)}` : "no stop recorded";
	return `Last swarm: "${oneLine(record.task)}" — started ${formatStamp(record.startedAt)}, ${end} · ${turnsLabel(record.turns)} · $${record.costUSD.toFixed(4)}`;
}

/** Cap on per-seat rows in the status card; larger swarms get a compact view. */
const STATUS_CARD_MAX_ROWS = 10;

export function seatStatusRow(entry: SwarmSeatStatus): [string, string] {
	return [
		`[${entry.tag}] (${entry.role})`,
		`${entry.model}${entry.pendingRef ? ` — waiting on ${entry.pendingRef}` : ""} · ${entry.state}${entry.effort ? `/${entry.effort}` : ""} · ${turnsLabel(entry.turns)} · $${entry.costUSD.toFixed(4)}${entry.unpriced ? " unpriced" : ""}${
			entry.lastActivity ? ` · ${entry.lastActivity}` : ""
		}`,
	];
}

/**
 * Pick the seats shown in the compact card: the lead first, then busy seats,
 * then stopped ones, preserving seat order inside each group. Returns the
 * visible entries and how many were hidden behind `/swarm status full`.
 */
export function compactStatusRows(
	members: readonly SwarmSeatStatus[],
	maxRows = STATUS_CARD_MAX_ROWS,
): { rows: [string, string][]; hidden: number } {
	if (members.length <= maxRows) return { rows: members.map(seatStatusRow), hidden: 0 };
	const budget = Math.max(1, maxRows - 1);
	const lead = members.find((entry) => entry.role === "lead");
	const rest = members.filter((entry) => entry !== lead);
	const busy = rest.filter((entry) => entry.state === "live");
	const idle = rest.filter((entry) => entry.state !== "live");
	const chosen = new Set<SwarmSeatStatus>();
	if (lead) chosen.add(lead);
	for (const entry of [...busy, ...idle]) {
		if (chosen.size >= budget) break;
		chosen.add(entry);
	}
	const rows = members.filter((entry) => chosen.has(entry)).map(seatStatusRow);
	rows.push(["…", `${members.length - rows.length} more seat(s) — /swarm status full`]);
	return { rows, hidden: members.length - chosen.size };
}

export function createSwarmSurface(deps: SwarmSurfaceDeps): SwarmSurface {
	let band: SwarmBand | null = null;
	let configuredModels: SwarmModels = { ...(deps.initialModels ?? {}) };
	let configuredAgents = clampSwarmAgents(deps.initialAgents ?? DEFAULT_SWARM_AGENTS);
	let picking = false;
	const enabled = deps.enabled !== false;
	const state: SwarmState = readSwarmState(deps.home);
	let stateWriteError: string | null = null;

	function notifyWithTag(tag: string | undefined, text: string): void {
		if (tag && deps.notifyTagged) {
			const seats = band?.seats ?? buildSwarmSeats(configuredAgents);
			const seat = seats.find((entry) => entry.id === tag);
			deps.notifyTagged(tag, seat?.colorIndex, text);
			return;
		}
		deps.notify(text);
	}

	function saveState(): void {
		try {
			writeSwarmState(state, deps.home);
			stateWriteError = null;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message !== stateWriteError) {
				stateWriteError = message;
				deps.notify(`Swarm ledger not saved: ${message}`);
			}
		}
	}

	function recordBandState(snapshot: SwarmStateSnapshot): void {
		const seats = snapshot.members.map((entry) => ({ name: entry.id, turns: entry.turns, costUSD: entry.costUSD }));
		const record: SwarmBandRecord = {
			task: snapshot.task,
			startedAt: state.lastSwarm?.startedAt ?? snapshot.at,
			stoppedAt: snapshot.active ? null : snapshot.at,
			active: snapshot.active,
			seats,
			costUSD: seats.reduce((sum, entry) => sum + entry.costUSD, 0),
			turns: seats.reduce((sum, entry) => sum + entry.turns, 0),
		};
		if (!record.active && state.lastSwarm?.active) foldSwarmIntoLifetime(state.lifetime, record);
		state.lastSwarm = record;
		saveState();
		if (!snapshot.active) {
			deps.setSwarmLive?.(null);
			return;
		}
		const live = snapshot.members
			.filter((member) => member.state === "live")
			.map((member) => ({
				tag: member.tag,
				role: member.role,
				colorIndex: member.colorIndex,
				model: member.model,
				effort: member.effort,
				turns: member.turns,
			}));
		deps.setSwarmLive?.({
			running: live.length,
			total: snapshot.members.length,
			queued: band?.pendingCount ?? 0,
			costUSD: record.costUSD,
			turns: record.turns,
			seats: live,
		});
	}

	function seatList(): readonly SwarmSeat[] {
		return band?.seats ?? buildSwarmSeats(configuredAgents);
	}

	function saveModels(models: SwarmModels): void {
		configuredModels = models;
		try {
			writeUserSettingsNestedPatch("swarm", { models }, deps.home);
		} catch (error) {
			deps.notify(`Swarm models chosen but not saved: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Stock tools replaced while a swarm is active, restored when it stops. */
	const replacedMainTools = new Map<SwarmBand, AnyTool[]>();

	function detachTools(target: SwarmBand): void {
		const session = deps.getSession();
		const additions = [...target.mainTools, ...target.mainBoardTools];
		const ours = additions.some((tool) => session?.tools.includes(tool) === true);
		if (!replacedMainTools.has(target) && !ours) return;
		const restore = replacedMainTools.get(target) ?? [];
		replacedMainTools.delete(target);
		if (!session) return;
		const names = new Set(additions.map((tool) => tool.name));
		const remaining = session.tools.filter((tool) => !names.has(tool.name));
		const next = [...remaining, ...restore];
		if (next.length === session.tools.length && next.every((tool, index) => tool === session.tools[index])) return;
		session.setTools(next);
		deps.noteToolChange("swarm: tools removed");
	}

	function spawn(task: string): void {
		if (state.lastSwarm?.active) foldSwarmIntoLifetime(state.lifetime, state.lastSwarm);
		state.lifetime.swarms += 1;
		state.lastSwarm = {
			task,
			startedAt: new Date().toISOString(),
			stoppedAt: null,
			active: true,
			seats: [],
			costUSD: 0,
			turns: 0,
		};
		saveState();
		const seats = buildSwarmSeats(configuredAgents);
		const plan = resolveSwarmModelPlan(configuredModels, seats, {
			policy: deps.modelPolicy,
			roleModels: deps.roleModels?.(),
		});
		const next = new SwarmBand({
			seats,
			models: plan.models,
			autoLightSeats: plan.autoSeats,
			maxConcurrent: deps.maxConcurrent,
			cwd: deps.cwd,
			taskStore: deps.taskStore,
			context: deps.context,
			streamFn: deps.streamFn,
			allTools: deps.allTools,
			mcpTools: deps.mcpTools,
			model: deps.model,
			resolveModel: deps.resolveModel,
			canRunModel: deps.canRunModel,
			thinkingLevel: deps.thinkingLevel,
			trimOldToolResults: deps.trimOldToolResults,
			compactionTuning: deps.compactionTuning,
			maxTurns: deps.maxTurns,
			maxCostUSD: deps.maxCostUSD,
			onUsage: deps.onUsage,
			stallNoticeMs: deps.stallNoticeMinutes === undefined ? undefined : deps.stallNoticeMinutes * 60_000,
			maxFixRounds: deps.maxFixRounds,
			autoFix: deps.autoFix,
			taskCardChars: deps.taskCardChars,
			errorSummaryChars: deps.errorSummaryChars,
			maxMessagesPerRun: deps.maxMessagesPerRun,
			maxMessageChars: deps.maxMessageChars,
			maxNotesPerRun: deps.maxNotesPerRun,
			maxNotes: deps.maxNotes,
			maxNoteChars: deps.maxNoteChars,
			noteTtlMs: deps.noteTtlMinutes === undefined ? undefined : deps.noteTtlMinutes * 60_000,
			onNotice: deps.notify,
			onTaggedNotice: deps.notifyTagged
				? (notice) => deps.notifyTagged?.(notice.tag, notice.colorIndex, notice.text)
				: undefined,
			report: deps.notify,
			onDisband: () => detachTools(next),
			onState: recordBandState,
			getMain: deps.getSession,
			permissionMode: deps.permissionMode,
			sandbox: deps.sandbox,
			network: deps.network,
			yolo: deps.yolo,
			getPermissionRules: deps.getPermissionRules,
		});
		band = next;
		const session = deps.getSession();
		if (session) {
			const additions = [...next.mainTools, ...next.mainBoardTools];
			const names = new Set(additions.map((tool) => tool.name));
			const removed = session.tools.filter((tool) => names.has(tool.name));
			const kept = session.tools.filter((tool) => !names.has(tool.name));
			replacedMainTools.set(next, removed);
			session.setTools([...kept, ...additions]);
			deps.noteToolChange("swarm: tools added");
		}
		const roster = seats.map((seat) => `[${seat.tag}] ${seat.role}`).join(", ");
		deps.notify(`Swarm on stage — ${roster}: ${oneLine(task)}`);
		next.start(task);
	}

	function startWithTask(task: string): void {
		if (picking) {
			deps.notify("The model picker is still open — answer or cancel it first.");
			return;
		}
		if (band?.active) {
			const lead = band.seats.find((seat) => seat.role === "lead") ?? band.seats[0];
			if (lead) {
				const outcome = band.deliver({ kind: "user" }, lead.id, task);
				if (!outcome.ok) deps.notify(formatReceipt(outcome));
				return;
			}
		}
		spawn(task);
	}

	function resolveTask(task: string): string | undefined {
		const trimmed = task.trim();
		if (trimmed) return trimmed;
		return lastUserPrompt(deps.getSession());
	}

	function handleMentionImpl(text: string): boolean {
		if (!band?.active) return false;
		const mention = routeSwarmMention(
			text,
			band.seats.map((seat) => seat.id),
		);
		if (!mention) return false;
		deps.pushUserEntry(text);
		const outcome = band.deliver({ kind: "user" }, mention.seat, mention.text);
		if (!outcome.ok) deps.notify(formatReceipt(outcome));
		return true;
	}

	return {
		enabled() {
			return enabled;
		},

		start(task) {
			if (!enabled) {
				deps.notify("Swarm is disabled — set swarm.enabled to true in settings.json to use /swarm.");
				return;
			}
			const resolved = resolveTask(task);
			if (!resolved) {
				deps.notify("No task to start — use /swarm <task> or type swarm it after describing the task.");
				return;
			}
			startWithTask(resolved);
		},

		configure() {
			if (picking) {
				deps.notify("The model picker is still open — answer or cancel it first.");
				return;
			}
			const current: SwarmModels = { ...configuredModels };
			if (band) {
				for (const entry of band.status()) current[entry.role] = entry.modelRef;
			}
			const seats = seatList();
			picking = true;
			void (async () => {
				try {
					const session = deps.getSession();
					const picked = await pickSwarmModels({
						pick: deps.pick,
						models: deps.models,
						signIns: deps.signIns,
						seats,
						current,
						sessionModel: session ? `${session.model.provider}/${session.model.id}` : "the session model",
					});
					if (!picked) {
						deps.notify("Swarm model configuration cancelled — nothing changed.");
						return;
					}
					saveModels(picked);
					deps.notify(
						band?.active
							? "Swarm models saved — the current swarm keeps its models; the next one uses these."
							: "Swarm models saved.",
					);
				} catch (error) {
					deps.notify(`Swarm model configuration failed: ${error instanceof Error ? error.message : String(error)}`);
				} finally {
					picking = false;
				}
			})();
		},

		stop() {
			const current = band;
			if (!current?.active) {
				deps.notify("No swarm is running.");
				return;
			}
			try {
				const members = current.off();
				notifyWithTag(undefined, `Swarm off. Final tally:\n${memberTallyLines(members).join("\n")}`);
			} finally {
				detachTools(current);
			}
		},

		setAgents(count) {
			if (!Number.isInteger(count) || count < SWARM_MIN_AGENTS || count > SWARM_MAX_AGENTS) {
				deps.notify(`Swarm agent count must be an integer from ${SWARM_MIN_AGENTS} to ${SWARM_MAX_AGENTS}.`);
				return;
			}
			configuredAgents = count;
			try {
				writeUserSettingsNestedPatch("swarm", { agents: count }, deps.home);
			} catch (error) {
				deps.notify(
					`Swarm agent count saved for this run but not persisted: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const roster = buildSwarmSeats(count)
				.map((seat) => `[${seat.tag}] ${seat.role}`)
				.join(", ");
			deps.notify(
				band?.active
					? `Swarm agent count: ${count} — takes effect on the next /swarm start (current swarm: ${band.seats.length}).`
					: `Swarm agent count: ${count} (${roster}).`,
			);
		},

		say(target, text) {
			if (!band?.active) {
				deps.notify("No swarm is running — start one with /swarm <task> or swarm it.");
				return;
			}
			const outcome = band.deliver({ kind: "user" }, target, text);
			if (!outcome.ok) deps.notify(formatReceipt(outcome));
		},

		note(target, text) {
			if (!band?.active) {
				deps.notify("No swarm is running — start one with /swarm <task> or swarm it.");
				return;
			}
			const outcome = band.addNote({ kind: "user" }, target, "reminder", text, false);
			if (!outcome.ok) deps.notify(outcome.message);
		},

		notes(clear) {
			if (!band?.active) {
				deps.notify("No swarm is running — start one with /swarm <task> or swarm it.");
				return;
			}
			if (clear) {
				const count = band.noteStore.clear();
				deps.notify(`Cleared ${count} swarm note${count === 1 ? "" : "s"}.`);
				return;
			}
			const notes = band.noteStore.list();
			if (notes.length === 0) {
				deps.notify("No swarm notes.");
				return;
			}
			const lines = notes.map(
				(note) =>
					`  ${note.id} [${note.author}] → [${note.target}] (${note.kind}): ${note.text}${note.readBy.length > 0 ? ` · read by ${note.readBy.map((seat) => `[${seat}]`).join(", ")}` : " · unread"}`,
			);
			deps.notify(`Swarm notes (${notes.length}):\n${lines.join("\n")}`);
		},

		status(full = false) {
			const current = band;
			if (!current) {
				deps.notify("No swarm yet — start one with /swarm <task> or swarm it.");
				if (state.lastSwarm) deps.notify(lastSwarmLine(state.lastSwarm));
				return;
			}
			const members = current.status();
			if (full) {
				deps.notify(
					`Swarm seats (${members.length}):\n${members.map((entry) => `  ${seatStatusRow(entry).join(" ")}`).join("\n")}`,
				);
			} else {
				const compact = compactStatusRows(members);
				deps.setStatusCard?.({
					title: current.active ? "Swarm" : "Swarm (stopped)",
					details: compact.rows,
				});
				if (compact.hidden > 0) {
					deps.notify(
						`Status card shows ${members.length - compact.hidden}/${members.length} seats — /swarm status full lists them all.`,
					);
				}
			}
			const running = members.filter((entry) => entry.state === "live").length;
			const queued = current.pendingCount;
			const turns = members.reduce((sum, entry) => sum + entry.turns, 0);
			const cost = members.reduce((sum, entry) => sum + entry.costUSD, 0);
			deps.notify(
				`Swarm: ${running}/${members.length} running${queued > 0 ? ` · ${queued} queued` : ""} · ${turnsLabel(turns)} · $${cost.toFixed(4)}${current.active ? "" : " · stopped"} · ${current.noteStore.size} note(s)`,
			);
			if (state.lifetime.swarms > 0) {
				deps.notify(
					`Lifetime: ${state.lifetime.swarms} swarm${state.lifetime.swarms === 1 ? "" : "s"} · ${turnsLabel(state.lifetime.turns)} · $${state.lifetime.costUSD.toFixed(4)}`,
				);
			}
			const report = current.boardReport();
			if (report) deps.notify(handoffLine(report));
			const board = deps.taskBoard?.();
			if (board) {
				deps.notify(seatsLine(board, current.seats));
				deps.notify(
					readinessLine(
						board,
						current.seats.map((seat) => seat.id),
					),
				);
				deps.notify(boardLine(board));
			}
		},

		seatIds() {
			return seatList().map((seat) => seat.id);
		},

		seats() {
			return seatList();
		},

		handleInput(text, _midRun = false) {
			if (!enabled) return false;
			const swarmTask = parseSwarmIt(text);
			if (swarmTask !== undefined) {
				if (!band?.active) {
					if (picking) {
						deps.notify("The model picker is still open — answer or cancel it first.");
						return true;
					}
					const task = resolveTask(swarmTask);
					if (!task) {
						deps.notify("No task to start — type `swarm it <task>` or describe the task first.");
						return true;
					}
					deps.pushUserEntry(text);
					startWithTask(task);
					return true;
				}
				const task = swarmTask || lastUserPrompt(deps.getSession()) || "Continue the current task.";
				deps.pushUserEntry(text);
				const lead = band.seats.find((seat) => seat.role === "lead") ?? band.seats[0];
				if (lead) {
					const outcome = band.deliver({ kind: "user" }, lead.id, task);
					if (!outcome.ok) deps.notify(formatReceipt(outcome));
				}
				return true;
			}
			return handleMentionImpl(text);
		},

		handleMention(text) {
			return handleMentionImpl(text);
		},

		shutdown() {
			band?.off();
		},
	};
}
