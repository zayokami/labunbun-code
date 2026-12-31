import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableCoordinator, DurableRunStore, DurableWorker, evaluateJoin, reduceRun } from "../src/dev-runtime.ts";

describe("durable run store", () => {
	test("events replay into state and a new store instance recovers the same state", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-"));
		try {
			const clock = { t: 1000 };
			const store = new DurableRunStore(dir, () => clock.t);
			store.createRun("r1", "ship it");
			store.append("r1", { type: "step_scheduled", stepId: "s1", dependsOn: [] });
			store.append("r1", { type: "step_scheduled", stepId: "s2", dependsOn: ["s1"] });
			store.append("r1", { type: "step_started", stepId: "s1", workerId: "w1", attempt: 1 });
			store.append("r1", { type: "step_completed", stepId: "s1", attempt: 1, result: { ok: true } });
			const recovered = new DurableRunStore(dir, () => clock.t);
			const state = recovered.state("r1");
			expect(state.steps.s1?.status).toBe("completed");
			expect(state.steps.s2?.status).toBe("pending");
			expect(recovered.resumableSteps("r1")).toEqual(["s2"]);
			store.append("r1", { type: "step_started", stepId: "s2", workerId: "w1", attempt: 1 });
			expect(recovered.resumableSteps("r1")).toEqual(["s2"]);
			expect(recovered.events("r1").map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fork copies history up to an offset and the branches diverge independently", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-fork-"));
		try {
			const store = new DurableRunStore(dir);
			store.createRun("parent", "goal");
			store.append("parent", { type: "step_scheduled", stepId: "a" });
			store.append("parent", { type: "step_started", stepId: "a", workerId: "w", attempt: 1 });
			store.append("parent", { type: "step_completed", stepId: "a", attempt: 1, result: 1 });
			const child = store.forkRun("parent", "child", 2);
			expect(child.parentId).toBe("parent");
			expect(child.forkSeq).toBe(2);
			expect(child.steps.a?.status).toBe("pending");
			store.append("child", { type: "step_started", stepId: "a", workerId: "c", attempt: 1 });
			store.append("child", { type: "step_completed", stepId: "a", attempt: 1, result: 99 });
			expect(store.state("parent").steps.a?.result).toBe(1);
			expect(store.state("child").steps.a?.result).toBe(99);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("join policies evaluate all, quorum and first outcomes", () => {
		const states = new Map<string, ReturnType<typeof reduceRun>>();
		states.set(
			"a",
			reduceRun([
				{ seq: 1, at: 1, type: "run_created", runId: "a", goal: "a" },
				{ seq: 2, at: 2, type: "step_scheduled", stepId: "s" },
				{ seq: 3, at: 3, type: "step_completed", stepId: "s", attempt: 1, result: "A" },
				{ seq: 4, at: 4, type: "run_closed", status: "completed" },
			]),
		);
		states.set(
			"b",
			reduceRun([
				{ seq: 1, at: 1, type: "run_created", runId: "b", goal: "b" },
				{ seq: 2, at: 2, type: "run_closed", status: "failed" },
			]),
		);
		states.set(
			"c",
			reduceRun([
				{ seq: 1, at: 1, type: "run_created", runId: "c", goal: "c" },
				{ seq: 2, at: 2, type: "step_scheduled", stepId: "s" },
			]),
		);
		expect(evaluateJoin("all", ["a", "b", "c"], states).outcome).toBe("pending");
		expect(evaluateJoin("first", ["a", "c"], states)).toEqual({ outcome: "completed", results: { a: "A" } });
		expect(evaluateJoin("quorum", ["a", "b", "c"], states, 1).outcome).toBe("completed");
		expect(evaluateJoin("quorum", ["a", "b", "c"], states, 2).outcome).toBe("pending");
	});
});

describe("leases and durable approvals", () => {
	test("leases fence stale workers, renew, expire and keep monotonic tokens", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-lease-"));
		try {
			const clock = { t: 1000 };
			const store = new DurableRunStore(dir, () => clock.t);
			store.createRun("r", "goal");
			const first = store.acquireLease("r", "w1", 100);
			expect(first?.token).toBe(1);
			expect(store.acquireLease("r", "w2", 100)).toBeUndefined();
			expect(store.checkFence(first as NonNullable<typeof first>)).toBe(true);
			clock.t += 40;
			const renewed = store.renewLease(first as NonNullable<typeof first>, 100);
			expect(renewed?.expiresAt).toBe(1140);
			store.releaseLease(renewed as NonNullable<typeof renewed>);
			expect(store.checkFence(renewed as NonNullable<typeof renewed>)).toBe(false);
			const second = store.acquireLease("r", "w2", 100);
			expect(second?.token).toBe(2);
			expect(store.checkFence(first as NonNullable<typeof first>)).toBe(false);
			clock.t += 200;
			expect(store.checkFence(second as NonNullable<typeof second>)).toBe(false);
			expect(store.acquireLease("r", "w1", 100)?.token).toBe(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("approval waits survive restart and expire on their deadline", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-approval-"));
		try {
			const clock = { t: 1000 };
			const store = new DurableRunStore(dir, () => clock.t);
			store.createRun("r", "deploy");
			store.requestApproval("r", "ap1", "Bash", { command: "ls" }, 1500);
			const reopened = new DurableRunStore(dir, () => clock.t);
			expect(reopened.state("r").approvals.ap1?.status).toBe("pending");
			clock.t = 1600;
			expect(reopened.expireApprovals("r")).toBe(1);
			expect(reopened.state("r").approvals.ap1?.status).toBe("denied");
			expect(reopened.state("r").approvals.ap1?.by).toBe("timeout");
			store.requestApproval("r", "ap2", "Bash", { command: "pwd" });
			const resolved = reopened.resolveApproval("r", "ap2", true, "dev");
			expect(resolved?.status).toBe("approved");
			expect(resolved?.by).toBe("dev");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a crashed worker's running step is resumed by the next lease holder and fenced", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-crash-"));
		try {
			const clock = { t: 1000 };
			const store = new DurableRunStore(dir, () => clock.t);
			store.createRun("r", "recover me");
			store.append("r", { type: "step_scheduled", stepId: "work" });
			const dead = store.acquireLease("r", "worker-a", 100);
			expect(dead?.token).toBe(1);
			store.append("r", { type: "step_started", stepId: "work", workerId: "worker-a", attempt: 1 });
			clock.t += 200;
			const worker = new DurableWorker(store, "worker-b", { leaseMs: 5000, heartbeatMs: 5000 });
			const result = await worker.runReady("r", { work: async () => "resumed" });
			expect(result.status).toBe("ran");
			expect(result.ran).toEqual(["work"]);
			const state = store.state("r");
			expect(state.steps.work?.status).toBe("completed");
			expect(state.steps.work?.result).toBe("resumed");
			expect(state.steps.work?.attempt).toBe(2);
			expect(store.checkFence(dead as NonNullable<typeof dead>)).toBe(false);
			const second = await worker.runReady("r", { work: async () => "again" });
			expect(second.status).toBe("idle");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fork-join coordinator runs forked children in parallel and resolves the parent join", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-forkjoin-"));
		try {
			const clock = { t: 1000 };
			const store = new DurableRunStore(dir, () => clock.t);
			store.createRun("parent", "parallel work");
			const coordinator = new DurableCoordinator(store, "coord", 5000);
			const order: string[] = [];
			const join = await coordinator.runForkJoin(
				"parent",
				"j1",
				[
					{ childId: "child-a", goal: "a", steps: [{ id: "step-a" }] },
					{ childId: "child-b", goal: "b", steps: [{ id: "step-b" }] },
				],
				{
					"step-a": async () => {
						order.push("a");
						return "A";
					},
					"step-b": async () => {
						order.push("b");
						return "B";
					},
				},
				"all",
			);
			expect(join.status).toBe("completed");
			expect(join.outcome).toBe("completed");
			expect(join.results).toEqual({ "child-a": "A", "child-b": "B" });
			expect(order.sort()).toEqual(["a", "b"]);
			expect(store.state("child-a").status).toBe("completed");
			expect(store.state("child-b").status).toBe("completed");
			expect(store.state("parent").joins.j1?.status).toBe("completed");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("lists durable runs newest first", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-list-"));
		try {
			const clock = { t: 1000 };
			const store = new DurableRunStore(dir, () => clock.t);
			store.createRun("old", "one");
			clock.t = 2000;
			store.createRun("new", "two");
			const ids = store.listRunIds();
			expect(ids).toContain("old");
			expect(ids).toContain("new");
			expect(ids.indexOf("new")).toBeLessThan(ids.indexOf("old"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fork refuses overwriting an existing child, invalid dirs are ignored and failed steps report failed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-dr-hard-"));
		try {
			const store = new DurableRunStore(dir);
			store.createRun("parent", "goal");
			store.forkRun("parent", "child");
			expect(() => store.forkRun("parent", "child")).toThrow("already exists");
			mkdirSync(join(dir, "bad name"), { recursive: true });
			expect(store.listRunIds().every((id) => /^[a-zA-Z0-9._-]+$/.test(id))).toBe(true);
			store.createRun("work", "fail");
			store.append("work", { type: "step_scheduled", stepId: "s" });
			const worker = new DurableWorker(store, "w", { leaseMs: 5000, heartbeatMs: 5000 });
			const result = await worker.runReady("work", {
				s: async () => {
					throw new Error("boom");
				},
			});
			expect(result.status).toBe("failed");
			expect(store.state("work").steps.s?.status).toBe("failed");
			expect(store.state("work").steps.s?.error).toBe("boom");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
