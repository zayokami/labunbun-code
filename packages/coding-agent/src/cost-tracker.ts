/**
 * Cost tracking: accumulates per-model token usage from assistant messages,
 * computes USD via @labunbun/ai pricing, and persists per-project so /cost
 * and the status line survive resume.
 *
 * Two totals are kept because they answer different questions. The project one
 * is persisted and covers everything this directory has ever spent. The session
 * one is in memory and covers the conversation in front of you: it is seeded
 * from the messages a resume brought back, so `/resume` does not carry the
 * previous conversation's spend into the one just opened. A model the catalog
 * has no price for contributes tokens and no money — `/cost` says which, rather
 * than reporting a total that quietly omits it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { legacyCwdSlug, type SessionUsageRecord, sanitizeCwd } from "@labunbun/agent";
import { type AgentMessage, computeCost, resolveModel, type Usage } from "@labunbun/ai";
import { formatTokenTotal } from "@labunbun/tui/format";
import { ROLE_NAMES, type RoleName } from "./model-roles.ts";

/**
 * The label a usage record carries when it was not the session's own model
 * call — today, a subagent's run.
 *
 * A subagent's conversation never reaches the parent's transcript, so no
 * message in it records what the run spent; the booking that carries this
 * label is the only record of it. `kind` is the part the ledger reads and
 * splits by: the record accumulates into the model bucket's `subagentCostUSD`
 * beside the session's own spend. `role` names the seat that answered, when a
 * seat did — a subagent on the light role names it, while one on its
 * definition's own model or on the parent's model has no role. It stays on
 * the label rather than becoming a per-model rollup, which would have to lie
 * the moment two roles spend on the same model.
 */
export interface UsageSeat {
	kind: "subagent";
	role?: RoleName;
}

export interface ModelUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/**
	 * Reasoning tokens, reported beside the others rather than summed into them:
	 * `Usage.reasoning` is a subset of `output` on both wire formats, and a
	 * separate total that absorbed it would double-count every thinking token.
	 */
	reasoningTokens: number;
	costUSD: number;
	/**
	 * The part of `costUSD` that subagent runs spent — a subset of it, like
	 * `reasoningTokens` is of output. The money is the same spend and sits in
	 * the same totals; this only says who spent it.
	 */
	subagentCostUSD: number;
}

export interface CostState {
	totalCostUSD: number;
	totalDurationMs: number;
	modelsUsage: Record<string, ModelUsage>;
	/**
	 * What each role seat spent, by role name — the same money as the totals,
	 * cut the one other way a person asks about it ("what did the subagents
	 * cost me?"), and the number the light seat's budget gate reads.
	 *
	 * Only the seats a usage record names appear, and today that is only the
	 * seats a record *can* name: the label rides a subagent booking, so `light`
	 * is the one role that ever shows up here — main, plan and compaction spend
	 * is in the totals with no record saying which of the three it was. A role
	 * absent from the map spent nothing bookable, and readers take that as zero
	 * rather than as unknown.
	 *
	 * A resumed session opens these at zero, and that is not a bug to fix here:
	 * a booking is not a message, so no transcript holds one and there is
	 * nothing for a resume to re-derive them from. The project ledger keeps what
	 * earlier sessions recorded; the session view starts where the conversation
	 * that is open actually starts.
	 */
	roleCostUSD: Record<string, number>;
}

export function emptyCostState(): CostState {
	return { totalCostUSD: 0, totalDurationMs: 0, modelsUsage: {}, roleCostUSD: {} };
}

/** Fold one usage record into a state, priced by whatever the model resolves to. */
function accumulate(
	state: CostState,
	provider: string,
	modelId: string,
	usage: Usage,
	durationMs: number,
	seat?: UsageSeat,
): void {
	const key = `${provider}/${modelId}`;
	const model = resolveModel(`${provider}/${modelId}`);
	const breakdown = computeCost(usage, model?.pricing);
	const existing = state.modelsUsage[key] ?? {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		costUSD: 0,
		subagentCostUSD: 0,
	};
	existing.inputTokens += usage.input;
	existing.outputTokens += usage.output;
	existing.cacheReadTokens += usage.cacheRead;
	existing.cacheWriteTokens += usage.cacheWrite;
	existing.reasoningTokens += usage.reasoning ?? 0;
	existing.costUSD += breakdown.total;
	// The split, not a second bucket: this spend is in the totals either way,
	// and this line only records whose it was.
	if (seat?.kind === "subagent") existing.subagentCostUSD += breakdown.total;
	// The same split by seat: a record that names the role it was booked under
	// adds to that role's total, and one that names none adds to nothing —
	// guessing a seat for the session's own calls would be inventing an
	// attribution the wire does not carry.
	if (seat?.role) state.roleCostUSD[seat.role] = (state.roleCostUSD[seat.role] ?? 0) + breakdown.total;
	state.modelsUsage[key] = existing;
	state.totalCostUSD += breakdown.total;
	state.totalDurationMs += durationMs;
}

/**
 * The cost of one conversation, read back out of its own messages.
 *
 * Usage rides on every assistant message, so a transcript that was resumed or
 * reloaded can be costed again without a separate ledger — and the number that
 * comes out is the one the messages were actually billed at, which is what
 * makes it usable as "this session so far". Durations are not in the messages
 * and come back as zero.
 */
export function costStateFromUsageRecords(records: readonly SessionUsageRecord[]): CostState {
	const state = emptyCostState();
	for (const record of records) accumulate(state, record.provider, record.modelId, record.usage, 0);
	return state;
}

export function costStateFromMessages(
	messages: AgentMessage[],
	checkpoint: readonly SessionUsageRecord[] = [],
): CostState {
	const state = emptyCostState();
	for (const record of checkpoint) accumulate(state, record.provider, record.modelId, record.usage, 0);
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		accumulate(state, message.provider, message.model, message.usage, 0);
	}
	return state;
}

export class CostTracker {
	#state: CostState = emptyCostState();
	#session: CostState = emptyCostState();
	#path: string | null = null;

	constructor(cwd?: string, home: string = homedir()) {
		if (cwd) {
			// `home` is a parameter for the reason the rest of the package takes one:
			// a test can name a temp directory, and a host that moves the user's home
			// moves the ledger with it. A call in the body would ignore both.
			const root = join(home, ".labunbun", "projects");
			this.#path = join(root, sanitizeCwd(cwd), "costs.json");
			// A ledger written before the project key became injective sits under the
			// old, shared name. Read it when the new name has nothing, so `/cost` does
			// not start at zero after an upgrade; the next persist writes it under the
			// key that names this project alone. Money is accounting, not a decision,
			// so the ambiguity of the old name is harmless here.
			const legacy = join(root, legacyCwdSlug(cwd), "costs.json");
			this.#state = loadCostState(existsSync(this.#path) || !existsSync(legacy) ? this.#path : legacy);
		}
	}

	/** This project, every session, persisted. */
	get state(): CostState {
		return this.#state;
	}

	/** The conversation in front of the user. */
	get sessionState(): CostState {
		return this.#session;
	}

	/**
	 * Start counting a new conversation. Callers pass the messages it is starting
	 * with — a resumed one already spent what its transcript records, and the
	 * total has to include that or `/cost` would under-report the moment a
	 * session is continued.
	 */
	beginSession(messages: AgentMessage[] = [], checkpoint: readonly SessionUsageRecord[] = []): void {
		this.#session = costStateFromMessages(messages, checkpoint);
	}

	/**
	 * Feed one assistant message's usage into both totals. `seat` labels a
	 * record that was not the session's own call — a subagent's run — so the
	 * bucket it lands in shows the share (see UsageSeat).
	 */
	recordUsage(provider: string, modelId: string, usage: Usage, durationMs = 0, seat?: UsageSeat): void {
		accumulate(this.#state, provider, modelId, usage, durationMs, seat);
		accumulate(this.#session, provider, modelId, usage, durationMs, seat);
	}

	persist(): void {
		if (!this.#path) return;
		try {
			saveCostState(this.#path, this.#state);
		} catch {
			// best-effort persistence
		}
	}
}

/**
 * Write the ledger by replacement: the bytes land in a sibling file and are
 * renamed over the target, so a process killed mid-write leaves the previous
 * complete ledger — not a truncated one the next load would quarantine,
 * dropping the directory's whole cost history from `/cost`.
 *
 * Throws if the write fails; `persist()` is the caller that decides this is
 * best-effort. The no-op alternative would trade a lost write for a lost file.
 */
export function saveCostState(path: string, state: CostState): void {
	// The replacement carries the mode of the file it replaces, so a user who
	// tightened it does not find it loosened by the next persist.
	let mode: number | undefined;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		// No file yet — the default mode applies.
	}
	const tmp = `${path}.${process.pid}.tmp`;
	const payload = JSON.stringify(state, null, 2);
	const write = (): void => {
		writeFileSync(tmp, payload, { encoding: "utf8", mode });
	};
	try {
		try {
			// The directory normally already exists; skip the mkdir round trip on
			// every turn and create it only when the first write reports it absent.
			write();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			mkdirSync(dirname(path), { recursive: true });
			write();
		}
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// No temp file to remove (the write failed before it existed).
		}
		throw error;
	}
}

export function loadCostState(path: string): CostState {
	if (!existsSync(path)) return emptyCostState();
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CostState>;
		const modelsUsage = Object.fromEntries(
			Object.entries(parsed.modelsUsage ?? {}).map(([key, usage]) => [
				key,
				// `reasoningTokens` arrived with the field; an entry persisted before
				// it backfills to zero rather than reading as `undefined` in sums.
				// `subagentCostUSD` backfills the same way.
				{
					...usage,
					reasoningTokens: usage.reasoningTokens ?? 0,
					subagentCostUSD: usage.subagentCostUSD ?? 0,
				},
			]),
		);
		return {
			totalCostUSD: parsed.totalCostUSD ?? 0,
			totalDurationMs: parsed.totalDurationMs ?? 0,
			modelsUsage,
			// The same arrival the entry fields above get: a ledger persisted
			// before the role split existed has no such key, and reading it as
			// `undefined` would hand every sum a gap. No key means no role spend
			// was ever recorded, which is true of every file that predates it.
			roleCostUSD: parsed.roleCostUSD ?? {},
		};
	} catch (error) {
		// This file is read-modify-written on every persist: continuing with an
		// empty state would rewrite the ledger holding only this session, dropping
		// the directory's whole cost history in silence. The corrupt file moves
		// aside (best effort) and the warning names where it went, so the history
		// is visibly gone from /cost rather than invisibly gone from the disk.
		const backup = `${path}.corrupt-${Date.now()}`;
		let moved: string | null = null;
		try {
			renameSync(path, backup);
			moved = backup;
		} catch {}
		console.error(
			`Warning: ${path} could not be read (${error instanceof Error ? error.message : String(error)}); ` +
				(moved ? `moved to ${moved}.` : "could not be moved aside.") +
				" This project's earlier cost history is not in effect.",
		);
		return emptyCostState();
	}
}

const totalTokens = (usage: ModelUsage): number =>
	usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;

/**
 * The cache channels behind one model's token count.
 *
 * `/cost` has always summed four channels into a single number, and that single
 * number cannot show whether the cache worked: a hundred thousand tokens read
 * from cache and a hundred thousand tokens at full price are the same total.
 * Splitting them, with the read share beside it, is the difference between
 * seeing the bill and seeing what caused it.
 */
function cacheChannels(usage: ModelUsage): string {
	const prompt = usage.cacheReadTokens + usage.cacheWriteTokens + usage.inputTokens;
	if (prompt === 0) return "cache: no prompt tokens recorded";
	const rate = usage.cacheReadTokens / prompt;
	return (
		`cache: ${formatTokenTotal(usage.cacheReadTokens)} read (${(rate * 100).toFixed(1)}%) · ` +
		`${formatTokenTotal(usage.cacheWriteTokens)} written · ${formatTokenTotal(usage.inputTokens)} full price`
	);
}

/**
 * One total, with the models under it. The label is required because "Total"
 * on its own is the ambiguity this module exists to remove: a number that could
 * be a conversation or a directory reads as whichever the user assumed.
 *
 * `ceilings` adds a line per seat that has one — `roles.light: $0.42 of
 * $2.00` — because a budget the user set and cannot see the state of is a
 * budget they will find out about by being refused. The lines print for every
 * configured seat, a zero-spend one included: "$0.0000 of $2.0000" is how a
 * user finds out the seat never ran. The spend is already inside the model
 * buckets above; the ceiling is the one number they cannot show.
 */
export function formatCostState(state: CostState, label: string, ceilings?: Partial<Record<RoleName, number>>): string {
	const lines = [`${label}: $${state.totalCostUSD.toFixed(4)}`];
	for (const [key, usage] of Object.entries(state.modelsUsage)) {
		// The reasoning share rides the token count rather than getting a line of
		// its own: it is a subset of that count, and a line beside it would read
		// as a second, additive total. Models that never report it show nothing.
		const reasoning = usage.reasoningTokens > 0 ? ` (${formatTokenTotal(usage.reasoningTokens)} reasoning)` : "";
		// The subagent share rides the model's money as a subset, for the same
		// reason the reasoning share rides its tokens: a line of its own would
		// read as a second, additive amount.
		const subagents = usage.subagentCostUSD > 0 ? ` · $${usage.subagentCostUSD.toFixed(4)} from subagents` : "";
		lines.push(
			`  ${key}: ${formatTokenTotal(totalTokens(usage))} tokens${reasoning}, $${usage.costUSD.toFixed(4)}${subagents}`,
		);
		lines.push(`    ${cacheChannels(usage)}`);
	}
	for (const role of ROLE_NAMES) {
		const ceiling = ceilings?.[role];
		if (ceiling === undefined) continue;
		lines.push(`  roles.${role}: $${(state.roleCostUSD[role] ?? 0).toFixed(4)} of $${ceiling.toFixed(4)}`);
	}
	return lines.join("\n");
}

/** What `/cost` prints: the conversation, then the project it belongs to. */
export function formatCostReport(
	session: CostState,
	project: CostState,
	ceilings?: Partial<Record<RoleName, number>>,
): string {
	const lines = [
		formatCostState(session, "This session", ceilings),
		formatCostState(project, "This project, all sessions", ceilings),
	];
	const unpriced = [...new Set([...Object.keys(session.modelsUsage), ...Object.keys(project.modelsUsage)])].filter(
		(key) => !resolveModel(key)?.pricing,
	);
	if (unpriced.length > 0) {
		// Tokens without a price are counted and shown as $0. Saying so on the same
		// screen is the difference between "this was free" and "this was not costed".
		lines.push(
			`No price is known for ${unpriced.join(", ")} — their tokens are counted but not costed. ` +
				'Set "pricing" in settings.json to cost them.',
		);
	}
	return lines.join("\n");
}
