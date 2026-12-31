import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type RunStatus = "open" | "completed" | "failed" | "canceled";
export type StepStatus = "pending" | "running" | "completed" | "failed";
export type JoinPolicy = "all" | "quorum" | "first";

export type RunEvent =
	| { seq: number; at: number; type: "run_created"; runId: string; goal: string; parentId?: string; forkSeq?: number }
	| { seq: number; at: number; type: "step_scheduled"; stepId: string; title?: string; dependsOn?: string[] }
	| { seq: number; at: number; type: "step_started"; stepId: string; workerId: string; attempt: number }
	| { seq: number; at: number; type: "step_completed"; stepId: string; attempt: number; result?: unknown }
	| {
			seq: number;
			at: number;
			type: "step_failed";
			stepId: string;
			attempt: number;
			error: string;
			retryable?: boolean;
	  }
	| {
			seq: number;
			at: number;
			type: "approval_requested";
			approvalId: string;
			action: string;
			params?: unknown;
			deadlineAt?: number;
	  }
	| { seq: number; at: number; type: "approval_resolved"; approvalId: string; approved: boolean; by: string }
	| {
			seq: number;
			at: number;
			type: "join_registered";
			joinId: string;
			children: string[];
			policy: JoinPolicy;
			quorum?: number;
	  }
	| {
			seq: number;
			at: number;
			type: "join_resolved";
			joinId: string;
			results: Record<string, unknown>;
			outcome: "completed" | "failed";
	  }
	| { seq: number; at: number; type: "run_closed"; status: Exclude<RunStatus, "open">; reason?: string };

export interface StepState {
	id: string;
	status: StepStatus;
	attempt: number;
	workerId?: string;
	result?: unknown;
	error?: string;
	dependsOn: string[];
}

export interface ApprovalState {
	id: string;
	action: string;
	params?: unknown;
	deadlineAt?: number;
	status: "pending" | "approved" | "denied" | "expired";
	by?: string;
}

export interface JoinState {
	id: string;
	children: string[];
	policy: JoinPolicy;
	quorum?: number;
	status: "pending" | "completed" | "failed";
	results: Record<string, unknown>;
	outcome?: "completed" | "failed";
}

export interface RunState {
	runId: string;
	goal: string;
	status: RunStatus;
	parentId?: string;
	forkSeq?: number;
	lastSeq: number;
	steps: Record<string, StepState>;
	approvals: Record<string, ApprovalState>;
	joins: Record<string, JoinState>;
	reason?: string;
}

export interface JoinEvaluation {
	outcome: "pending" | "completed" | "failed";
	results: Record<string, unknown>;
}

export function reduceRun(events: readonly RunEvent[]): RunState {
	const ordered = [...events].sort((a, b) => a.seq - b.seq);
	const state: RunState = {
		runId: "",
		goal: "",
		status: "open",
		lastSeq: 0,
		steps: {},
		approvals: {},
		joins: {},
	};
	for (const event of ordered) {
		state.lastSeq = Math.max(state.lastSeq, event.seq);
		if (event.type === "run_created") {
			state.runId = event.runId;
			state.goal = event.goal;
			state.parentId = event.parentId;
			state.forkSeq = event.forkSeq;
		} else if (event.type === "step_scheduled") {
			state.steps[event.stepId] = {
				id: event.stepId,
				status: "pending",
				attempt: 0,
				dependsOn: [...(event.dependsOn ?? [])],
			};
		} else if (event.type === "step_started") {
			const step = state.steps[event.stepId];
			if (step) {
				step.status = "running";
				step.attempt = event.attempt;
				step.workerId = event.workerId;
				delete step.error;
			}
		} else if (event.type === "step_completed") {
			const step = state.steps[event.stepId];
			if (step) {
				step.status = "completed";
				step.attempt = event.attempt;
				step.result = event.result;
			}
		} else if (event.type === "step_failed") {
			const step = state.steps[event.stepId];
			if (step) {
				step.status = "failed";
				step.attempt = event.attempt;
				step.error = event.error;
			}
		} else if (event.type === "approval_requested") {
			state.approvals[event.approvalId] = {
				id: event.approvalId,
				action: event.action,
				params: event.params,
				deadlineAt: event.deadlineAt,
				status: "pending",
			};
		} else if (event.type === "approval_resolved") {
			const approval = state.approvals[event.approvalId];
			if (approval) {
				approval.status = event.approved ? "approved" : "denied";
				approval.by = event.by;
			}
		} else if (event.type === "join_registered") {
			state.joins[event.joinId] = {
				id: event.joinId,
				children: [...event.children],
				policy: event.policy,
				quorum: event.quorum,
				status: "pending",
				results: {},
			};
		} else if (event.type === "join_resolved") {
			const joinState = state.joins[event.joinId];
			if (joinState) {
				joinState.status = event.outcome === "completed" ? "completed" : "failed";
				joinState.outcome = event.outcome;
				joinState.results = { ...event.results };
			}
		} else if (event.type === "run_closed") {
			state.status = event.status;
			state.reason = event.reason;
		}
	}
	return state;
}

export function evaluateJoin(
	policy: JoinPolicy,
	children: readonly string[],
	states: ReadonlyMap<string, RunState>,
	quorum?: number,
): JoinEvaluation {
	const results: Record<string, unknown> = {};
	if (children.length === 0) return { outcome: "failed", results };
	let completed = 0;
	let failed = 0;
	let settled = 0;
	for (const child of children) {
		const state = states.get(child);
		if (!state) continue;
		if (state.status === "canceled") {
			failed++;
			settled++;
			continue;
		}
		if (state.status === "open") continue;
		settled++;
		if (state.status === "completed") {
			completed++;
			const last = Object.values(state.steps)
				.filter((step) => step.status === "completed")
				.sort((a, b) => a.id.localeCompare(b.id))
				.at(-1);
			results[child] = last?.result ?? { goal: state.goal };
		} else {
			failed++;
		}
	}
	if (policy === "first") {
		if (completed > 0) return { outcome: "completed", results };
		if (settled === children.length && failed === children.length) return { outcome: "failed", results };
		return { outcome: "pending", results: {} };
	}
	if (policy === "quorum") {
		const need = Math.max(1, quorum ?? Math.floor(children.length / 2) + 1);
		if (completed >= need) return { outcome: "completed", results };
		if (settled === children.length && completed < need) return { outcome: "failed", results };
		return { outcome: "pending", results: {} };
	}
	if (settled < children.length) return { outcome: "pending", results: {} };
	return completed === children.length ? { outcome: "completed", results } : { outcome: "failed", results };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RunEventInput = DistributiveOmit<RunEvent, "seq" | "at"> & { at?: number };

interface LeaseFile {
	token: number;
	workerId: string;
	expiresAt: number;
}

export interface Lease {
	runId: string;
	workerId: string;
	token: number;
	expiresAt: number;
}

export class DurableRunStore {
	readonly root: string;
	readonly now: () => number;

	constructor(root: string, now: () => number = Date.now) {
		this.root = root;
		this.now = now;
		mkdirSync(root, { recursive: true });
	}

	runDir(runId: string): string {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(runId) || runId.includes("..")) throw new Error("invalid run id");
		return join(this.root, runId);
	}

	eventsPath(runId: string): string {
		return join(this.runDir(runId), "events.jsonl");
	}

	listRunIds(): string[] {
		let names: string[];
		try {
			names = readdirSync(this.root);
		} catch {
			return [];
		}
		return names
			.filter(
				(name) =>
					/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(name) && !name.includes("..") && existsSync(this.eventsPath(name)),
			)
			.map((name) => {
				try {
					return { name, mtime: statSync(this.eventsPath(name)).mtimeMs };
				} catch {
					return { name, mtime: 0 };
				}
			})
			.sort((a, b) => b.mtime - a.mtime)
			.map((entry) => entry.name);
	}

	ensureRunDir(runId: string): string {
		const dir = this.runDir(runId);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	append(runId: string, event: RunEventInput): RunEvent {
		const dir = this.ensureRunDir(runId);
		const path = join(dir, "events.jsonl");
		const lockPath = join(dir, "events.lock");
		const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const deadline = Date.now() + 2000;
		let held = false;
		while (Date.now() < deadline) {
			try {
				const fd = openSync(lockPath, "wx");
				writeFileSync(fd, token, "utf8");
				closeSync(fd);
				held = true;
				break;
			} catch {
				try {
					if (Date.now() - statSync(lockPath).mtimeMs > 10_000) rmSync(lockPath, { force: true });
				} catch {
					void 0;
				}
				const until = Date.now() + 4;
				while (Date.now() < until) void 0;
			}
		}
		if (!held) throw new Error("run event log is locked");
		try {
			let seq = 1;
			if (existsSync(path)) {
				const lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean);
				for (let i = lines.length - 1; i >= 0; i--) {
					try {
						const parsed = JSON.parse(lines[i] as string) as { seq?: number };
						if (typeof parsed.seq === "number") {
							seq = parsed.seq + 1;
							break;
						}
					} catch {}
				}
			}
			const full = { ...event, seq, at: event.at ?? this.now() } as RunEvent;
			appendFileSync(path, `${JSON.stringify(full)}\n`, "utf8");
			return full;
		} finally {
			try {
				if (readFileSync(lockPath, "utf8") === token) rmSync(lockPath, { force: true });
			} catch {
				void 0;
			}
		}
	}

	events(runId: string): RunEvent[] {
		const path = this.eventsPath(runId);
		if (!existsSync(path)) return [];
		const out: RunEvent[] = [];
		for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as RunEvent;
				if (parsed && typeof parsed.seq === "number" && typeof parsed.type === "string") out.push(parsed);
			} catch {}
		}
		out.sort((a, b) => a.seq - b.seq);
		return out;
	}

	state(runId: string): RunState {
		return reduceRun(this.events(runId));
	}

	createRun(runId: string, goal: string, meta?: { parentId?: string; forkSeq?: number }): RunState {
		this.append(runId, { type: "run_created", runId, goal, ...meta });
		return this.state(runId);
	}

	forkRun(parentId: string, childId: string, atSeq?: number, goal?: string): RunState {
		const parentEvents = this.events(parentId);
		const cut = atSeq ?? Number.MAX_SAFE_INTEGER;
		const kept = parentEvents.filter((event) => event.seq <= cut);
		const parentState = this.state(parentId);
		this.ensureRunDir(childId);
		const target = this.eventsPath(childId);
		if (existsSync(target)) throw new Error(`run ${childId} already exists`);
		const forkEvent: RunEvent = {
			seq: 1,
			at: this.now(),
			type: "run_created",
			runId: childId,
			goal: goal ?? parentState.goal,
			parentId,
			forkSeq: kept.at(-1)?.seq ?? 0,
		};
		const lines = [
			forkEvent,
			...kept
				.filter((event) => event.type !== "run_created")
				.map((event) => ({ ...event, seq: event.seq + 1, runId: childId })),
		];
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, `${lines.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
		renameSync(tmp, target);
		return this.state(childId);
	}

	acquireLease(runId: string, workerId: string, leaseMs = 30_000): Lease | undefined {
		const dir = this.ensureRunDir(runId);
		const path = join(dir, "lease.json");
		const guardPath = join(dir, "lease.guard");
		const guardToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const deadline = Date.now() + 500;
		let held = false;
		while (Date.now() < deadline) {
			try {
				const fd = openSync(guardPath, "wx");
				writeFileSync(fd, guardToken, "utf8");
				closeSync(fd);
				held = true;
				break;
			} catch {
				try {
					if (Date.now() - statSync(guardPath).mtimeMs > 10_000) rmSync(guardPath);
				} catch {
					void 0;
				}
				const pauseUntil = Date.now() + 5;
				while (Date.now() < pauseUntil) {
					void 0;
				}
			}
		}
		if (!held) return undefined;
		try {
			const now = this.now();
			let existing: LeaseFile | undefined;
			if (existsSync(path)) {
				try {
					existing = JSON.parse(readFileSync(path, "utf8")) as LeaseFile;
				} catch {
					existing = undefined;
				}
			}
			if (existing && existing.expiresAt > now) return undefined;
			const next: LeaseFile = {
				token: (existing?.token ?? 0) + 1,
				workerId,
				expiresAt: now + leaseMs,
			};
			const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(tmp, JSON.stringify(next), "utf8");
			renameSync(tmp, path);
			return { runId, workerId, token: next.token, expiresAt: next.expiresAt };
		} catch {
			return undefined;
		} finally {
			try {
				if (readFileSync(guardPath, "utf8") === guardToken) rmSync(guardPath);
			} catch {
				void 0;
			}
		}
	}

	renewLease(lease: Lease, leaseMs = 30_000): Lease | undefined {
		const path = join(this.runDir(lease.runId), "lease.json");
		if (!existsSync(path)) return undefined;
		try {
			const current = JSON.parse(readFileSync(path, "utf8")) as LeaseFile;
			if (current.token !== lease.token || current.workerId !== lease.workerId) return undefined;
			if (current.expiresAt <= this.now()) return undefined;
			const next: LeaseFile = { ...current, expiresAt: this.now() + leaseMs };
			const tmp = `${path}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(next), "utf8");
			renameSync(tmp, path);
			return { ...lease, expiresAt: next.expiresAt };
		} catch {
			return undefined;
		}
	}

	releaseLease(lease: Lease): void {
		const path = join(this.runDir(lease.runId), "lease.json");
		try {
			const current = JSON.parse(readFileSync(path, "utf8")) as LeaseFile;
			if (current.token === lease.token && current.workerId === lease.workerId) {
				const next: LeaseFile = { ...current, expiresAt: 0 };
				const tmp = `${path}.${process.pid}.tmp`;
				writeFileSync(tmp, JSON.stringify(next), "utf8");
				renameSync(tmp, path);
			}
		} catch {
			void 0;
		}
	}

	checkFence(lease: Lease): boolean {
		const path = join(this.runDir(lease.runId), "lease.json");
		try {
			const current = JSON.parse(readFileSync(path, "utf8")) as LeaseFile;
			return current.token === lease.token && current.workerId === lease.workerId && current.expiresAt > this.now();
		} catch {
			return false;
		}
	}

	requestApproval(
		runId: string,
		approvalId: string,
		action: string,
		params?: unknown,
		deadlineAt?: number,
	): ApprovalState {
		this.append(runId, { type: "approval_requested", approvalId, action, params, deadlineAt });
		return this.state(runId).approvals[approvalId] as ApprovalState;
	}

	resolveApproval(runId: string, approvalId: string, approved: boolean, by = "developer"): ApprovalState | undefined {
		const state = this.state(runId);
		const approval = state.approvals[approvalId];
		if (approval?.status !== "pending") return approval;
		if (approval.deadlineAt !== undefined && approval.deadlineAt <= this.now()) {
			this.append(runId, { type: "approval_resolved", approvalId, approved: false, by: "timeout" });
			return this.state(runId).approvals[approvalId];
		}
		this.append(runId, { type: "approval_resolved", approvalId, approved, by });
		return this.state(runId).approvals[approvalId];
	}

	expireApprovals(runId: string): number {
		const state = this.state(runId);
		let expired = 0;
		for (const approval of Object.values(state.approvals)) {
			if (approval.status === "pending" && approval.deadlineAt !== undefined && approval.deadlineAt <= this.now()) {
				this.append(runId, { type: "approval_resolved", approvalId: approval.id, approved: false, by: "timeout" });
				expired++;
			}
		}
		return expired;
	}

	registerJoin(runId: string, joinId: string, children: string[], policy: JoinPolicy, quorum?: number): JoinState {
		this.append(runId, { type: "join_registered", joinId, children, policy, quorum });
		return this.state(runId).joins[joinId] as JoinState;
	}

	resolveJoins(runId: string): Record<string, JoinState> {
		const state = this.state(runId);
		for (const joinState of Object.values(state.joins)) {
			if (joinState.status !== "pending") continue;
			const states = new Map<string, RunState>();
			for (const child of joinState.children) states.set(child, this.state(child));
			const evaluation = evaluateJoin(joinState.policy, joinState.children, states, joinState.quorum);
			if (evaluation.outcome === "pending") continue;
			this.append(runId, {
				type: "join_resolved",
				joinId: joinState.id,
				results: evaluation.results,
				outcome: evaluation.outcome,
			});
		}
		return this.state(runId).joins;
	}

	resumableSteps(runId: string): string[] {
		const state = this.state(runId);
		return Object.values(state.steps)
			.filter(
				(step) =>
					step.status === "running" ||
					(step.status === "pending" && step.dependsOn.every((dep) => state.steps[dep]?.status === "completed")),
			)
			.map((step) => step.id);
	}
}

export type StepActivity = () => Promise<unknown> | unknown;

export interface WorkerRunResult {
	status: "busy" | "fenced" | "idle" | "ran" | "failed";
	ran: string[];
	errors: Record<string, string>;
}

export class DurableWorker {
	readonly store: DurableRunStore;
	readonly workerId: string;
	readonly leaseMs: number;
	readonly heartbeatMs: number;

	constructor(store: DurableRunStore, workerId: string, options: { leaseMs?: number; heartbeatMs?: number } = {}) {
		this.store = store;
		this.workerId = workerId;
		this.leaseMs = options.leaseMs ?? 30_000;
		this.heartbeatMs = options.heartbeatMs ?? Math.max(50, Math.floor(this.leaseMs / 3));
	}

	async runReady(runId: string, activities: Record<string, StepActivity>): Promise<WorkerRunResult> {
		const lease = this.store.acquireLease(runId, this.workerId, this.leaseMs);
		if (!lease) return { status: "busy", ran: [], errors: {} };
		let current = lease;
		let fenced = false;
		const heartbeat = setInterval(() => {
			const renewed = this.store.renewLease(current, this.leaseMs);
			if (!renewed) fenced = true;
			else current = renewed;
		}, this.heartbeatMs);
		heartbeat.unref?.();
		const ran: string[] = [];
		const errors: Record<string, string> = {};
		try {
			for (;;) {
				if (fenced || !this.store.checkFence(current)) {
					fenced = true;
					break;
				}
				const state = this.store.state(runId);
				if (state.status !== "open") break;
				const ready = Object.values(state.steps).find(
					(step) =>
						(step.status === "pending" || step.status === "running") &&
						step.dependsOn.every((dep) => state.steps[dep]?.status === "completed") &&
						activities[step.id] !== undefined,
				);
				if (!ready) break;
				const attempt = ready.attempt + 1;
				this.store.append(runId, { type: "step_started", stepId: ready.id, workerId: this.workerId, attempt });
				try {
					const result = await activities[ready.id]?.();
					if (fenced || !this.store.checkFence(current)) {
						fenced = true;
						break;
					}
					this.store.append(runId, { type: "step_completed", stepId: ready.id, attempt, result });
					ran.push(ready.id);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					errors[ready.id] = message;
					if (this.store.checkFence(current)) {
						this.store.append(runId, {
							type: "step_failed",
							stepId: ready.id,
							attempt,
							error: message,
							retryable: true,
						});
					}
					break;
				}
			}
		} finally {
			clearInterval(heartbeat);
			if (!fenced) this.store.releaseLease(current);
		}
		if (fenced) return { status: "fenced", ran, errors };
		if (Object.keys(errors).length > 0 && ran.length === 0) return { status: "failed", ran, errors };
		return { status: ran.length > 0 ? "ran" : "idle", ran, errors };
	}
}

export interface ForkChildSpec {
	childId: string;
	goal?: string;
	steps: Array<{ id: string; dependsOn?: string[] }>;
}

export class DurableCoordinator {
	readonly store: DurableRunStore;
	readonly workerId: string;
	readonly leaseMs: number;

	constructor(store: DurableRunStore, workerId: string, leaseMs = 30_000) {
		this.store = store;
		this.workerId = workerId;
		this.leaseMs = leaseMs;
	}

	forkJoin(
		parentId: string,
		joinId: string,
		children: ForkChildSpec[],
		policy: JoinPolicy,
		quorum?: number,
		forkAtSeq?: number,
	): JoinState {
		for (const spec of children) {
			this.store.forkRun(parentId, spec.childId, forkAtSeq, spec.goal);
			const state = this.store.state(spec.childId);
			for (const step of spec.steps) {
				if (!state.steps[step.id]) {
					this.store.append(spec.childId, {
						type: "step_scheduled",
						stepId: step.id,
						dependsOn: [...(step.dependsOn ?? [])],
					});
				}
			}
		}
		return this.store.registerJoin(
			parentId,
			joinId,
			children.map((child) => child.childId),
			policy,
			quorum,
		);
	}

	async runForkJoin(
		parentId: string,
		joinId: string,
		children: ForkChildSpec[],
		activities: Record<string, StepActivity>,
		policy: JoinPolicy,
		quorum?: number,
	): Promise<JoinState> {
		this.forkJoin(parentId, joinId, children, policy, quorum);
		await Promise.all(
			children.map((spec) => {
				const worker = new DurableWorker(this.store, `${this.workerId}:${spec.childId}`, {
					leaseMs: this.leaseMs,
					heartbeatMs: Math.max(20, Math.floor(this.leaseMs / 4)),
				});
				return worker.runReady(spec.childId, activities).then(() => {
					const state = this.store.state(spec.childId);
					if (state.status !== "open") return;
					const steps = Object.values(state.steps);
					const failed = steps.some((step) => step.status === "failed");
					const unfinished = steps.some((step) => step.status === "pending" || step.status === "running");
					if (failed) {
						this.store.append(spec.childId, { type: "run_closed", status: "failed" });
					} else if (!unfinished) {
						this.store.append(spec.childId, { type: "run_closed", status: "completed" });
					}
				});
			}),
		);
		this.store.resolveJoins(parentId);
		return this.store.state(parentId).joins[joinId] as JoinState;
	}
}
