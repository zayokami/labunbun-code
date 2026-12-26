/**
 * Swarm seats: the dynamic identities a `/swarm` cluster is built from.
 *
 * The old band had four hard-coded members. A swarm is configured by count:
 * seat 0 is always `lead` (the main agent that directs the others), and the
 * rest are `w1`..`wN` with a default role ring. Every surface — transcript
 * notices, messages, notes, board owners and the status card — identifies a
 * seat by its tag and color slot, so no fixed persona names are needed.
 */

export const SESSION_MODEL_REF = "session";
export const SWARM_MIN_AGENTS = 2;
export const SWARM_MAX_AGENTS = 30;
export const DEFAULT_SWARM_AGENTS = 4;
export const SWARM_TAG_COLOR_SLOTS = 16;

export const SWARM_ROLES = ["lead", "implementer", "verifier", "builder", "researcher", "worker"] as const;
export type SwarmRole = (typeof SWARM_ROLES)[number];

export interface SwarmSeat {
	/** Stable identifier used for board owners, targets and settings keys. */
	id: string;
	/** Display tag, always shown as `[tag]`; equal to the id by default. */
	tag: string;
	role: SwarmRole;
	/** Index into the theme's agent tag palette. */
	colorIndex: number;
}

/** Per-seat / per-role model refs: `provider/id`, or `"session"` for the live session model. */
export type SwarmModels = Record<string, string>;

/** Clamp a configured agent count to the supported range. */
export function clampSwarmAgents(value: number | undefined): number {
	const count = value === undefined || !Number.isFinite(value) ? DEFAULT_SWARM_AGENTS : Math.floor(value);
	return Math.min(SWARM_MAX_AGENTS, Math.max(SWARM_MIN_AGENTS, count));
}

const WORKER_ROLE_RING: readonly SwarmRole[] = ["implementer", "verifier", "builder", "researcher", "worker"];

/** Build the seats for a count, including the lead. */
export function buildSwarmSeats(count: number | undefined): SwarmSeat[] {
	const total = clampSwarmAgents(count);
	const seats: SwarmSeat[] = [];
	for (let i = 0; i < total; i++) {
		const role = i === 0 ? "lead" : (WORKER_ROLE_RING[Math.min(i - 1, WORKER_ROLE_RING.length - 1)] ?? "worker");
		const id = i === 0 ? "lead" : `w${i}`;
		seats.push({ id, tag: id, role, colorIndex: i % SWARM_TAG_COLOR_SLOTS });
	}
	return seats;
}

/**
 * Resolve the configured model ref for one seat: a per-seat override wins,
 * then a role override, then the generic `worker` override for non-lead seats,
 * and finally the live session model.
 */
export function modelRefForSeat(models: SwarmModels | undefined, seat: SwarmSeat): string {
	if (!models) return SESSION_MODEL_REF;
	const direct = models[seat.id];
	if (typeof direct === "string" && direct.trim() !== "") return direct;
	const byRole = models[seat.role];
	if (typeof byRole === "string" && byRole.trim() !== "") return byRole;
	if (seat.role !== "lead") {
		const worker = models.worker;
		if (typeof worker === "string" && worker.trim() !== "") return worker;
	}
	return SESSION_MODEL_REF;
}

/** Distinct roles in seat order, used by the model picker so shared roles ask once. */
export function swarmRoleSlots(seats: readonly SwarmSeat[]): Array<{ role: SwarmRole; sample: SwarmSeat }> {
	const seen = new Set<SwarmRole>();
	const slots: Array<{ role: SwarmRole; sample: SwarmSeat }> = [];
	for (const seat of seats) {
		if (seen.has(seat.role)) continue;
		seen.add(seat.role);
		slots.push({ role: seat.role, sample: seat });
	}
	return slots;
}
