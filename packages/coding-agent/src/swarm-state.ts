/**
 * The swarm's ledger file: the last swarm's record, and the lifetime totals.
 *
 * The settings file treats unreadable content as an error because the user
 * wrote it. This file runs the other way: it is the app's own book-keeping, so
 * anything unreadable or misshapen reads as a smaller — or empty — ledger, and
 * the next write replaces it.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** One seat's line in a recorded swarm. */
export interface SwarmSeatRecord {
	name: string;
	turns: number;
	costUSD: number;
}

export interface SwarmBandRecord {
	task: string;
	startedAt: string;
	/** The stop time; null while none was recorded (a crash leaves it null). */
	stoppedAt: string | null;
	/** True while the recording process was still running the swarm. */
	active: boolean;
	seats: SwarmSeatRecord[];
	costUSD: number;
	turns: number;
}

/** Swarms are counted at start; spend and turns fold in when a swarm deactivates. */
export interface SwarmLifetime {
	swarms: number;
	costUSD: number;
	turns: number;
}

export interface SwarmState {
	lastSwarm: SwarmBandRecord | null;
	lifetime: SwarmLifetime;
}

export function swarmStatePath(home = homedir()): string {
	return join(home, ".labunbun", "swarm-state.json");
}

export function emptySwarmState(): SwarmState {
	return { lastSwarm: null, lifetime: { swarms: 0, costUSD: 0, turns: 0 } };
}

/** Fold a stopped (or crash-abandoned) swarm into the lifetime. */
export function foldSwarmIntoLifetime(lifetime: SwarmLifetime, swarm: SwarmBandRecord): void {
	lifetime.costUSD += swarm.costUSD;
	lifetime.turns += swarm.turns;
}

function finiteOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function sanitizeSeat(value: unknown): SwarmSeatRecord | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.name !== "string") return null;
	return { name: record.name, turns: finiteOr(record.turns, 0), costUSD: finiteOr(record.costUSD, 0) };
}

/** Whole or nothing: a swarm that cannot say what its task was is not a record. */
function sanitizeSwarm(value: unknown): SwarmBandRecord | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.task !== "string" || typeof record.startedAt !== "string") return null;
	return {
		task: record.task,
		startedAt: record.startedAt,
		stoppedAt: typeof record.stoppedAt === "string" ? record.stoppedAt : null,
		active: record.active === true,
		seats: Array.isArray(record.seats)
			? record.seats.map(sanitizeSeat).filter((seat): seat is SwarmSeatRecord => seat !== null)
			: [],
		costUSD: finiteOr(record.costUSD, 0),
		turns: finiteOr(record.turns, 0),
	};
}

/** Missing, unreadable, or not JSON at all: an empty ledger, never an error. */
export function readSwarmState(home = homedir()): SwarmState {
	try {
		const parsed: unknown = JSON.parse(readFileSync(swarmStatePath(home), "utf8"));
		if (typeof parsed !== "object" || parsed === null) return emptySwarmState();
		const record = parsed as Record<string, unknown>;
		const lifetime = (typeof record.lifetime === "object" && record.lifetime !== null ? record.lifetime : {}) as Record<
			string,
			unknown
		>;
		return {
			lastSwarm: sanitizeSwarm(record.lastSwarm),
			lifetime: {
				swarms: finiteOr(lifetime.swarms, 0),
				costUSD: finiteOr(lifetime.costUSD, 0),
				turns: finiteOr(lifetime.turns, 0),
			},
		};
	} catch {
		return emptySwarmState();
	}
}

/** Failures are the caller's to report — the write itself only writes. */
export function writeSwarmState(state: SwarmState, home = homedir()): void {
	const path = swarmStatePath(home);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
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
