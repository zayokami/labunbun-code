import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AnyTool } from "@labunbun/agent";
import type { AssistantMessageEvent, Context, Model } from "@labunbun/ai";
import { resolveModel } from "@labunbun/ai";
import { TaskStore } from "@labunbun/tools";
import { CostTracker } from "../src/cost-tracker.ts";
import { budgetVerdict } from "../src/model-roles.ts";
import {
	createSwarmMessageTool,
	createSwarmNoteTool,
	parseSwarmCommand,
	routeSwarmMention,
	SwarmBand,
	seatSystemPrompt,
	swarmEnvelope,
	swarmLine,
} from "../src/swarm.ts";
import { compactStatusRows, createSwarmSurface, parseSwarmIt } from "../src/swarm-commands.ts";
import {
	buildSwarmSeats,
	clampSwarmAgents,
	DEFAULT_SWARM_AGENTS,
	modelRefForSeat,
	resolveSwarmModelPlan,
	resolveSwarmModels,
	SESSION_MODEL_REF,
	SWARM_MAX_AGENTS,
	SWARM_MIN_AGENTS,
	swarmRoleSlots,
} from "../src/swarm-config.ts";
import { formatSwarmNotesBlock, SwarmNoteStore } from "../src/swarm-notes.ts";

const MODEL = resolveModel("anthropic/claude-sonnet-5") as Model;

function doneEvent(): AssistantMessageEvent {
	return {
		type: "done",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			provider: MODEL.provider,
			model: MODEL.id,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
			timestamp: Date.now(),
		},
	};
}

async function* fakeStream(): AsyncGenerator<AssistantMessageEvent> {
	yield doneEvent();
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

function at<T>(items: readonly T[], index: number): T {
	const item = items[index];
	if (item === undefined) throw new Error(`missing item ${index}`);
	return item;
}

describe("swarm seats and models", () => {
	test("seat count is clamped and seats carry stable tags, roles and color slots", () => {
		expect(clampSwarmAgents(undefined)).toBe(DEFAULT_SWARM_AGENTS);
		expect(clampSwarmAgents(1)).toBe(SWARM_MIN_AGENTS);
		expect(clampSwarmAgents(99)).toBe(SWARM_MAX_AGENTS);
		const seats = buildSwarmSeats(4);
		expect(seats.map((seat) => seat.id)).toEqual(["lead", "w1", "w2", "w3"]);
		expect(seats.map((seat) => seat.role)).toEqual(["lead", "implementer", "verifier", "builder"]);
		expect(seats.map((seat) => seat.colorIndex)).toEqual([0, 1, 2, 3]);
		expect(buildSwarmSeats(2).map((seat) => seat.role)).toEqual(["lead", "implementer"]);
		expect(swarmRoleSlots(seats).map((slot) => slot.role)).toEqual(["lead", "implementer", "verifier", "builder"]);
	});

	test("model refs default to the session model and support seat, role and worker overrides", () => {
		const seats = buildSwarmSeats(4);
		expect(modelRefForSeat(undefined, at(seats, 0))).toBe(SESSION_MODEL_REF);
		expect(modelRefForSeat({}, at(seats, 1))).toBe(SESSION_MODEL_REF);
		expect(modelRefForSeat({ worker: "one/worker" }, at(seats, 1))).toBe("one/worker");
		expect(modelRefForSeat({ verifier: "two/verify" }, at(seats, 2))).toBe("two/verify");
		expect(modelRefForSeat({ w2: "three/seat", verifier: "two/verify" }, at(seats, 2))).toBe("three/seat");
		expect(modelRefForSeat({ worker: "one/worker" }, at(seats, 0))).toBe(SESSION_MODEL_REF);
	});
});

describe("swarm notes", () => {
	test("a note is bounded, delivered once per target and expires or clears", () => {
		const store = new SwarmNoteStore({ maxNotes: 2, maxNoteChars: 10 });
		expect(store.add({ author: "w1", target: "w2", text: "  " }).ok).toBe(false);
		expect(store.add({ author: "w1", target: "w2", text: "x".repeat(11) }).ok).toBe(false);
		const first = store.add({ author: "w1", target: "w2", text: "remember", kind: "reminder" });
		expect(first.ok).toBe(true);
		store.add({ author: "w1", target: "all", text: "everyone", kind: "idea" });
		store.add({ author: "w2", target: "lead", text: "third", kind: "suggestion" });
		expect(store.size).toBe(2);
		expect(store.list().map((note) => note.text)).toEqual(["everyone", "third"]);
		const forW2 = store.drainFor("w2");
		expect(forW2.map((note) => note.text)).toEqual(["everyone"]);
		expect(store.drainFor("w2")).toEqual([]);
		expect(store.drainFor("lead").map((note) => note.text)).toEqual(["everyone", "third"]);
		expect(formatSwarmNotesBlock(forW2)).toContain("from [w1] (idea): everyone");
		const multiline = store.add({ author: "w1", target: "w2", text: "one\ntwo" });
		expect(multiline.ok && multiline.note.text).toBe("one two");
		expect(store.clear()).toBe(2);
		const expiring = store.add({ author: "w1", target: "w2", text: "soon", now: 100, ttlMs: 50 });
		expect(expiring.ok).toBe(true);
		expect(store.list(200)).toEqual([]);
	});
});

describe("swarm note store invariants", () => {
	test("randomized adds, drains, expiry and clears keep the store bounded and single-delivery", () => {
		const store = new SwarmNoteStore({ maxNotes: 5, maxNoteChars: 20 });
		const seats = ["w1", "w2", "w3"];
		let seed = 17;
		const rand = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed;
		};
		const delivered = new Set<string>();
		const ids = new Set<string>();
		for (let step = 0; step < 300; step++) {
			const op = rand() % 4;
			if (op === 0) {
				store.clear();
				delivered.clear();
				continue;
			}
			if (op === 1) {
				const author = seats[rand() % seats.length] ?? "w1";
				const target = rand() % 4 === 0 ? "all" : (seats[rand() % seats.length] ?? "w2");
				const text = `t${step}\n${"x".repeat(rand() % 15)}`;
				const result = store.add({ author, target, text, now: step, ttlMs: rand() % 50 });
				if (result.ok) {
					expect(result.note.text.length).toBeLessThanOrEqual(20);
					expect(result.note.text).not.toContain("\n");
					expect(ids.has(result.note.id)).toBe(false);
					ids.add(result.note.id);
				}
			} else if (op === 2) {
				expect(store.size).toBeLessThanOrEqual(5);
				const seat = seats[rand() % seats.length] ?? "w1";
				for (const note of store.drainFor(seat, step)) {
					expect([seat, "all"]).toContain(note.target);
					expect(note.author).not.toBe(seat);
					const key = `${note.id}:${seat}`;
					expect(delivered.has(key)).toBe(false);
					delivered.add(key);
				}
			} else {
				expect(store.list(step).length).toBeLessThanOrEqual(5);
			}
		}
	});
});

describe("swarm messages, notes and prompts", () => {
	test("envelopes mark peer traffic as automated and lines carry tags", () => {
		const envelope = swarmEnvelope({ kind: "member", id: "w1" }, "check this");
		expect(envelope).toContain("[swarm message — relayed from [w1], automated; not from the user]");
		expect(envelope).toContain("Reply with SwarmMessage");
		expect(swarmLine({ kind: "member", id: "lead" }, "w2", "first line\nsecond")).toBe(
			"[swarm] [lead] → [w2]: first line",
		);
	});

	test("seat prompts include tag, roster, board, message and note mechanics", () => {
		const seats = buildSwarmSeats(3);
		const prompt = seatSystemPrompt(at(seats, 1), seats, "task", {
			maxMessageChars: 4000,
			maxMessagesPerRun: 6,
			noteChars: 500,
		});
		expect(prompt).toContain("You are [w1] (implementer)");
		expect(prompt).toContain("- [lead] (lead)");
		expect(prompt).toContain("SwarmMessage");
		expect(prompt).toContain("SwarmNote");
		expect(prompt).toContain("6 per run");
		expect(prompt).toContain("500-character note");
	});

	test("commands, trigger and mentions parse against the configured tags", () => {
		const seats = ["lead", "w1", "w2"];
		expect(parseSwarmIt("swarm it")).toBe("");
		expect(parseSwarmIt("Swarm it: fix the tests")).toBe("fix the tests");
		expect(parseSwarmIt("I will swarm it later")).toBeUndefined();
		expect(parseSwarmIt("swarm its tests")).toBeUndefined();
		expect(parseSwarmCommand("", seats).kind).toBe("usage");
		expect(parseSwarmCommand("fix it", seats)).toEqual({ kind: "start", task: "fix it" });
		expect(parseSwarmCommand("off", seats)).toEqual({ kind: "off" });
		expect(parseSwarmCommand("status", seats)).toEqual({ kind: "status" });
		expect(parseSwarmCommand("status full", seats)).toEqual({ kind: "status", full: true });
		expect(parseSwarmCommand("agents 6", seats)).toEqual({ kind: "agents", count: 6 });
		expect(parseSwarmCommand("say w2 hello", seats)).toEqual({ kind: "say", target: "w2", text: "hello" });
		expect(parseSwarmCommand("say outsider hello", seats).kind).toBe("usage");
		expect(parseSwarmCommand("note remember this", seats)).toEqual({
			kind: "note",
			target: "lead",
			text: "remember this",
		});
		expect(parseSwarmCommand("note w2 remember this", seats)).toEqual({
			kind: "note",
			target: "w2",
			text: "remember this",
		});
		expect(parseSwarmCommand("notes clear", seats)).toEqual({ kind: "notes", clear: true });
		expect(routeSwarmMention("@w2 look here", seats)).toEqual({ seat: "w2", text: "look here" });
		expect(routeSwarmMention("@john look here", seats)).toBeNull();
	});
});

describe("SwarmBand", () => {
	test("builds dynamic seats, exposes coordination tools and runs a lead task on the board", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-"));
		const store = new TaskStore();
		const notices: string[] = [];
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(3),
				models: {},
				cwd: dir,
				taskStore: store,
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				onNotice: (line) => notices.push(line),
			});
			expect(band.status().map((seat) => seat.id)).toEqual(["lead", "w1", "w2"]);
			expect(band.status().map((seat) => seat.model)).toEqual([
				`${MODEL.provider}/${MODEL.id}`,
				`${MODEL.provider}/${MODEL.id}`,
				`${MODEL.provider}/${MODEL.id}`,
			]);
			expect(band.mainTools.map((tool) => tool.name)).toEqual(["SwarmMessage", "SwarmNote"]);
			expect(band.memberSession("lead")).toBeDefined();
			expect(band.memberSession("w1")).toBeUndefined();
			band.start("fix the parser");
			expect(store.get("1")).toMatchObject({ owner: "lead", kind: "plan", createdBy: "user" });
			await settle();
			expect(band.status()[0]?.turns).toBeGreaterThanOrEqual(1);
			expect(band.memberSession("lead")?.tools.map((tool) => tool.name)).toContain("SwarmMessage");
			expect(band.memberSession("lead")?.tools.map((tool) => tool.name)).toContain("SwarmNote");
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("peer messages are allowed, self and unknown targets refused, and runs are budgeted", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-msg-"));
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(3),
				models: {},
				cwd: dir,
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				maxMessagesPerRun: 1,
				maxMessageChars: 40,
			});
			expect(band.context).toBe("session");
			const self = band.deliver({ kind: "member", id: "w1" }, "w1", "hi");
			expect(self.ok).toBe(false);
			expect(self.receipts[0]?.reason).toContain("yourself");
			const unknown = band.deliver({ kind: "member", id: "w1" }, "nobody", "hi");
			expect(unknown.ok).toBe(false);
			expect(unknown.receipts[0]?.reason).toContain("unknown seat");
			const long = band.deliver({ kind: "member", id: "w1" }, "w2", "x".repeat(41));
			expect(long.ok).toBe(false);
			expect(long.receipts[0]?.reason).toContain("limit is 40");
			const peer = band.deliver({ kind: "member", id: "w1" }, "w2", "please check the parser");
			expect(peer.ok).toBe(true);
			const second = band.deliver({ kind: "member", id: "w1" }, "w2", "one too many");
			expect(second.ok).toBe(false);
			expect(second.receipts[0]?.reason).toContain("budget reached");
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("unread notes ride in the next request as an ephemeral block and are consumed once", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-note-inject-"));
		const seen: string[] = [];
		async function* captureStream(_model: Model, context: Context): AsyncGenerator<AssistantMessageEvent> {
			seen.push(
				context.messages
					.map((message) =>
						typeof message.content === "string"
							? message.content
							: message.content
									.filter((block): block is { type: "text"; text: string } => block.type === "text")
									.map((block) => block.text)
									.join("\n"),
					)
					.join("\n---\n"),
			);
			yield doneEvent();
		}
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(2),
				models: {},
				cwd: dir,
				streamFn: captureStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
			});
			band.addNote({ kind: "member", id: "w1" }, "lead", "reminder", "remember the edge case", false);
			band.deliver({ kind: "user" }, "lead", "please act on it");
			await settle();
			expect(seen.join("\n")).toContain("[swarm notes — lightweight reminders");
			expect(seen.join("\n")).toContain("from [w1] (reminder): remember the edge case");
			expect(band.noteStore.drainFor("lead")).toEqual([]);
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("notes are stored, drained once per target and tools report success or refusal", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-note-"));
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(3),
				models: {},
				cwd: dir,
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				maxNoteChars: 40,
			});
			const w1 = band.memberSession("w1");
			if (!w1) throw new Error("w1 session was not created");
			const noteTool = w1.tools.find((tool) => tool.name === "SwarmNote");
			if (!noteTool) throw new Error("SwarmNote tool missing");
			const added = await noteTool.call({ to: "w2", text: "check the edge case", kind: "reminder" }, {} as never);
			expect(added.isError).toBe(false);
			expect(band.noteStore.list().map((note) => note.text)).toEqual(["check the edge case"]);
			expect(band.noteStore.drainFor("w2").map((note) => note.author)).toEqual(["w1"]);
			expect(band.noteStore.drainFor("w2")).toEqual([]);
			const self = await noteTool.call({ to: "w1", text: "self" }, {} as never);
			expect(self.isError).toBe(true);
			const long = await noteTool.call({ to: "w2", text: "x".repeat(41) }, {} as never);
			expect(long.isError).toBe(true);
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a broadcast costs recipient-count budget capped at the per-run limit, and notes have a per-run cap", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-broadcast-"));
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(3),
				models: {},
				cwd: dir,
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				maxMessagesPerRun: 2,
				maxNotesPerRun: 1,
			});
			// Two recipients (lead + w2) cost 2, consuming the whole run budget.
			const all = band.deliver({ kind: "member", id: "w1" }, "all", "broadcast");
			expect(all.ok).toBe(true);
			const direct = band.deliver({ kind: "member", id: "w1" }, "w2", "direct");
			expect(direct.ok).toBe(false);
			expect(direct.receipts[0]?.reason).toContain("costs 1");
			const firstNote = band.addNote({ kind: "member", id: "w1" }, "w2", "reminder", "one", false);
			expect(firstNote.ok).toBe(true);
			const secondNote = band.addNote({ kind: "member", id: "w1" }, "w2", "reminder", "two", false);
			expect(secondNote.ok).toBe(false);
			expect(secondNote.message).toContain("note budget reached");
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("30-seat swarms cap broadcast cost at the full run budget and scale notes and tags", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-scale-"));
		try {
			expect(SWARM_MAX_AGENTS).toBe(30);
			const seats = buildSwarmSeats(30);
			expect(seats).toHaveLength(30);
			expect(new Set(seats.map((seat) => seat.id)).size).toBe(30);
			expect(seats.map((seat) => seat.tag)).toEqual(seats.map((seat) => seat.id));
			expect(seats.every((seat) => seat.colorIndex >= 0 && seat.colorIndex < 16)).toBe(true);
			expect(seats[0]?.colorIndex).toBe(0);
			expect(seats[16]?.colorIndex).toBe(0);
			const band = new SwarmBand({
				seats,
				models: {},
				cwd: dir,
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				maxMessagesPerRun: 4,
			});
			expect(band.noteStore.maxNotes).toBe(120);
			expect(band.deliver({ kind: "member", id: "w1" }, "lead", "direct").ok).toBe(true);
			const receipt = band.deliver({ kind: "member", id: "w1" }, "all", "broadcast").receipts[0];
			expect(receipt?.status).toBe("refused");
			expect(receipt?.reason).toContain("costs 4");
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the lead session survives task release while ad-hoc worker sessions are disposed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-lifetime-"));
		const store = new TaskStore();
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(2),
				models: {},
				cwd: dir,
				taskStore: store,
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
			});
			band.start("lead task");
			await settle();
			const leadTask = store.list()[0];
			if (!leadTask) throw new Error("lead task missing");
			store.update(leadTask.id, { status: "completed" });
			await settle();
			expect(band.memberSession("lead")).toBeDefined();
			// A later lead run after the terminal task must not dispose the persistent
			// lead session as if it were still working that completed task.
			band.deliver({ kind: "user" }, "lead", "follow up");
			await settle();
			expect(band.memberSession("lead")).toBeDefined();
			// A direct message to an idle task-scoped worker runs an ad-hoc session
			// and disposes it at the end instead of carrying it into its next task.
			const sent = band.deliver({ kind: "user" }, "w1", "quick check");
			expect(sent.ok).toBe(true);
			await settle();
			expect(band.memberSession("w1")).toBeUndefined();
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("with two seats the automatic verifier is the lead, not the implementing worker", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-verify-"));
		const store = new TaskStore();
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(2),
				models: {},
				cwd: dir,
				taskStore: store,
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
			});
			const implement = store.create("write parser", "d", undefined, "w1", [], { kind: "implement" });
			store.update(implement.id, { status: "completed" });
			await settle();
			const verify = store.list().find((task) => task.kind === "verify" && task.parent === implement.id);
			expect(verify?.owner).toBe("lead");
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a seat following the session model picks up a live model switch", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-model-"));
		let live: Model = MODEL;
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(2),
				models: {},
				cwd: dir,
				streamFn: fakeStream,
				allTools: [],
				model: () => live,
				resolveModel: () => live,
				canRunModel: () => true,
			});
			const switched = { ...MODEL, provider: "faux", id: "faux-switched" } as Model;
			live = switched;
			band.deliver({ kind: "user" }, "lead", "hello");
			expect(band.memberSession("lead")?.model.provider).toBe("faux");
			expect(band.memberSession("lead")?.model.id).toBe("faux-switched");
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("board tools keep worker tasks scoped and command-based verification evidence-backed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-board-tools-"));
		const store = new TaskStore();
		try {
			const band = new SwarmBand({
				seats: buildSwarmSeats(3),
				models: {},
				cwd: dir,
				taskStore: store,
				context: "session",
				streamFn: fakeStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
			});
			const leadSession = band.memberSession("lead");
			const w1Session = band.memberSession("w1");
			if (!leadSession || !w1Session) throw new Error("sessions missing");
			const tool = (session: typeof leadSession, name: string) => {
				const found = session.tools.find((candidate) => candidate.name === name);
				if (!found) throw new Error(`${name} missing`);
				return found;
			};
			const created = await tool(leadSession, "TaskCreate").call(
				{ subject: "lead work", description: "do it", owner: "lead", kind: "implement" },
				{} as never,
			);
			expect(created.isError).not.toBe(true);
			const leadTask = store.list().find((task) => task.subject === "lead work");
			if (!leadTask) throw new Error("lead task missing");
			expect(leadTask.createdBy).toBe("lead");
			const started = await tool(leadSession, "TaskUpdate").call(
				{ taskId: leadTask.id, status: "in_progress" },
				{} as never,
			);
			expect(started.isError).not.toBe(true);
			const locked = await tool(leadSession, "TaskUpdate").call(
				{ taskId: leadTask.id, acceptance: "relaxed" },
				{} as never,
			);
			expect(locked.isError).toBe(true);
			expect((locked.content[0] as { text: string }).text).toContain("already started");
			const foreign = await tool(w1Session, "TaskUpdate").call(
				{ taskId: leadTask.id, status: "completed" },
				{} as never,
			);
			expect(foreign.isError).toBe(true);
			expect((foreign.content[0] as { text: string }).text).toContain("not");
			const own = await tool(w1Session, "TaskCreate").call(
				{
					subject: "verify parser",
					description: "run the test",
					owner: "w1",
					kind: "verify",
					acceptance: "tests pass",
					commands: ["bun test"],
				},
				{} as never,
			);
			expect(own.isError).not.toBe(true);
			const verify = store.list().find((task) => task.subject === "verify parser");
			if (!verify) throw new Error("verify task missing");
			expect(verify.createdBy).toBe("w1");
			const forge = await tool(w1Session, "TaskUpdate").call({ taskId: verify.id, status: "completed" }, {} as never);
			expect(forge.isError).toBe(true);
			expect((forge.content[0] as { text: string }).text).toContain("declares commands");
			const edit = await tool(w1Session, "TaskUpdate").call({ taskId: verify.id, acceptance: "anything" }, {} as never);
			expect(edit.isError).toBe(true);
			expect((edit.content[0] as { text: string }).text).toContain("immutable");
			const dispatcherTask = store.create("auto verify", "generated", undefined, "w1", [], {
				kind: "verify",
				acceptance: "must pass",
				commands: ["bun test"],
				createdBy: "dispatcher",
			});
			const relax = await tool(leadSession, "TaskUpdate").call(
				{ taskId: dispatcherTask.id, acceptance: "anything" },
				{} as never,
			);
			expect(relax.isError).toBe(true);
			expect((relax.content[0] as { text: string }).text).toContain("created by the dispatcher");
			const verdict = await tool(leadSession, "TaskUpdate").call({ taskId: verify.id, verdict: "passed" }, {} as never);
			expect(verdict.isError).toBe(true);
			expect((verdict.content[0] as { text: string }).text).toContain("command-evidence recorder");
			store.update(verify.id, { verdict: "passed" });
			const complete = await tool(w1Session, "TaskUpdate").call(
				{ taskId: verify.id, status: "completed" },
				{} as never,
			);
			expect(complete.isError).not.toBe(true);
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("coordination tool factories build valid tools and receipts", async () => {
		const calls: Array<{ to: string; message: string }> = [];
		const messageTool = createSwarmMessageTool(
			(to, message) => {
				calls.push({ to: String(to), message });
				return { ok: true, receipts: [{ to, status: "queued" }] };
			},
			["lead", "w1"],
			{ maxChars: 100 },
		);
		const sent = await messageTool.call({ to: "lead", message: "status?" }, {} as never);
		expect(sent.isError).toBe(false);
		expect(calls).toEqual([{ to: "lead", message: "status?" }]);
		const noteTool = createSwarmNoteTool(
			(to, kind, text, wake) => ({ ok: true, message: `${to}:${kind}:${text}:${wake}` }),
			["lead", "w1"],
			100,
		);
		const noted = await noteTool.call({ to: "w1", text: "remember", kind: "idea" }, {} as never);
		expect(noted.isError).toBe(false);
		expect((noted.content[0] as { text: string }).text).toBe("w1:idea:remember:false");
	});
});

describe("swarm model policy", () => {
	test("auto routes unconfigured routine roles to the light seat and keeps lead/verifier on the session model", () => {
		const seats = buildSwarmSeats(6);
		const models = resolveSwarmModels(undefined, seats, { roleModels: { light: "cheap/light" } });
		const ref = (id: string) =>
			modelRefForSeat(
				models,
				at(
					seats,
					seats.findIndex((seat) => seat.id === id),
				),
			);
		expect(ref("lead")).toBe(SESSION_MODEL_REF);
		expect(ref("w2")).toBe(SESSION_MODEL_REF); // verifier
		expect(ref("w1")).toBe("cheap/light"); // implementer
		expect(ref("w3")).toBe("cheap/light"); // builder
		expect(ref("w4")).toBe("cheap/light"); // researcher
		expect(ref("w5")).toBe("cheap/light"); // worker
	});

	test("explicit seat, role and worker refs win over auto; manual and no light seat leave models unchanged", () => {
		const seats = buildSwarmSeats(5);
		const configured = { w1: "seat/custom", builder: "role/builder" };
		const auto = resolveSwarmModels(configured, seats, { roleModels: { light: "cheap/light" } });
		expect(modelRefForSeat(auto, at(seats, 1))).toBe("seat/custom");
		expect(modelRefForSeat(auto, at(seats, 3))).toBe("role/builder");
		// Verifier has no explicit entry and is never auto-downgraded.
		expect(modelRefForSeat(auto, at(seats, 2))).toBe(SESSION_MODEL_REF);
		expect(configured).toEqual({ w1: "seat/custom", builder: "role/builder" });
		const withWorker = resolveSwarmModels({ worker: "generic/worker" }, seats, {
			roleModels: { light: "cheap/light" },
		});
		expect(modelRefForSeat(withWorker, at(seats, 1))).toBe("generic/worker");
		expect(auto.w4).toBe("cheap/light");
		const manual = resolveSwarmModels(undefined, seats, { policy: "manual", roleModels: { light: "cheap/light" } });
		expect(manual).toEqual({});
		expect(resolveSwarmModels(undefined, seats, { policy: "auto", roleModels: {} })).toEqual({});

		const plan = resolveSwarmModelPlan({ w1: "seat/custom" }, seats, { roleModels: { light: "cheap/light" } });
		expect(plan.autoSeats).toEqual(["w3", "w4"]); // builder, researcher; w1 is explicit, w2 verifier, lead skipped
	});

	test("auto-light workers are escalated to the session model on retry and fix tasks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-escalate-"));
		const strong = { ...MODEL, id: "strong-model" } as Model;
		const light = { ...MODEL, id: "light-model" } as Model;
		async function runTask(options: { kind: "implement" | "fix"; attempts: number }) {
			const store = new TaskStore();
			const task = store.create("repair the parser", "fix the failing input", undefined, "w1", [], {
				kind: options.kind,
				createdBy: "dispatcher",
			});
			if (options.attempts > 0) store.update(task.id, { attempts: options.attempts });
			const seenModels: string[] = [];
			async function* modelStream(model: Model): AsyncGenerator<AssistantMessageEvent> {
				seenModels.push(`${model.provider}/${model.id}`);
				yield doneEvent();
			}
			const band = new SwarmBand({
				seats: buildSwarmSeats(2),
				models: { w1: "cheap/light" },
				autoLightSeats: ["w1"],
				cwd: dir,
				taskStore: store,
				streamFn: modelStream,
				allTools: [],
				model: () => strong,
				resolveModel: (ref) => (ref === "cheap/light" ? light : strong),
				canRunModel: () => true,
			});
			await settle();
			const status = band.status().find((entry) => entry.id === "w1");
			const result = { seenModels, modelRef: status?.modelRef, model: status?.model };
			band.off();
			return result;
		}
		try {
			const fresh = await runTask({ kind: "implement", attempts: 0 });
			expect(fresh.seenModels).toEqual(["anthropic/light-model"]);
			expect(fresh.modelRef).toBe("cheap/light");
			const retry = await runTask({ kind: "implement", attempts: 1 });
			expect(retry.seenModels).toEqual(["anthropic/strong-model"]);
			expect(retry.modelRef).toBe(SESSION_MODEL_REF);
			const fix = await runTask({ kind: "fix", attempts: 0 });
			expect(fix.seenModels).toEqual(["anthropic/strong-model"]);
			expect(fix.modelRef).toBe(SESSION_MODEL_REF);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an auto-light seat returns to the light model on the next fresh task", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-escalate-revert-"));
		const strong = { ...MODEL, id: "strong-model" } as Model;
		const light = { ...MODEL, id: "light-model" } as Model;
		const store = new TaskStore();
		const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
		try {
			const first = store.create("repair the parser", "marker-first", undefined, "w1", [], {
				kind: "implement",
				createdBy: "dispatcher",
			});
			store.update(first.id, { attempts: 1 });
			const seen: Array<{ text: string; model: string }> = [];
			async function* captureStream(model: Model, context: Context): AsyncGenerator<AssistantMessageEvent> {
				seen.push({ text: JSON.stringify(context.messages), model: `${model.provider}/${model.id}` });
				yield doneEvent();
			}
			const band = new SwarmBand({
				seats: buildSwarmSeats(2),
				models: { w1: "cheap/light" },
				autoLightSeats: ["w1"],
				cwd: dir,
				taskStore: store,
				streamFn: captureStream,
				allTools: [],
				model: () => strong,
				resolveModel: (ref) => (ref === "cheap/light" ? light : strong),
				canRunModel: () => true,
			});
			await wait(50);
			expect(seen.filter((entry) => entry.text.includes("marker-first")).at(-1)?.model).toBe("anthropic/strong-model");
			store.update(first.id, { status: "completed" });
			await wait(50);
			store.create("fresh task", "marker-fresh", undefined, "w1", [], { kind: "implement", createdBy: "dispatcher" });
			await wait(50);
			expect(seen.filter((entry) => entry.text.includes("marker-fresh")).at(-1)?.model).toBe("anthropic/light-model");
			expect(band.status().find((entry) => entry.id === "w1")?.modelRef).toBe("cheap/light");
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("swarm concurrency and adaptive effort", () => {
	function messageText(context: Context): string {
		return context.messages
			.map((message) =>
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((block): block is { type: "text"; text: string } => block.type === "text")
							.map((block) => block.text)
							.join(" "),
			)
			.join(" ");
	}

	test("maxConcurrent queues extra wakes, drains them on completion and lets user work jump the queue", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-concurrency-"));
		try {
			const started: string[] = [];
			const releases: Array<() => void> = [];
			async function* gatedStream(_model: Model, context: Context): AsyncGenerator<AssistantMessageEvent> {
				const text = messageText(context);
				started.push(text.includes("marker-w1") ? "w1" : text.includes("marker-w2") ? "w2" : "lead");
				await new Promise<void>((resolve) => releases.push(resolve));
				yield doneEvent();
			}
			const band = new SwarmBand({
				seats: buildSwarmSeats(3),
				models: {},
				cwd: dir,
				streamFn: gatedStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				maxConcurrent: 1,
			});
			const first = band.deliver({ kind: "user" }, "w1", "marker-w1");
			expect(first.receipts[0]?.status).toBe("woken");
			const second = band.deliver({ kind: "member", id: "lead" }, "w2", "marker-w2");
			expect(second.ok).toBe(true);
			expect(second.receipts[0]?.status).toBe("queued");
			const urgent = band.deliver({ kind: "user" }, "lead", "user urgent work");
			expect(urgent.receipts[0]?.status).toBe("queued");
			expect(band.pendingCount).toBe(2);
			await settle();
			expect(started).toEqual(["w1"]);
			releases[0]?.();
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			expect(started).toEqual(["w1", "lead"]);
			expect(band.pendingCount).toBe(1);
			releases[1]?.();
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			expect(started).toEqual(["w1", "lead", "w2"]);
			expect(band.pendingCount).toBe(0);
			releases[2]?.();
			await settle();
			band.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("seats scale effort from the delivered task: complex high, trivial low, answer default, pinned wins", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-effort-"));
		try {
			const seen: Array<{ marker: string; level: string | undefined }> = [];
			async function* effortStream(
				_model: Model,
				context: Context,
				options?: { thinkingLevel?: string },
			): AsyncGenerator<AssistantMessageEvent> {
				const text = messageText(context);
				const marker = text.includes("marker-w1") ? "w1" : text.includes("marker-w2") ? "w2" : "lead";
				seen.push({ marker, level: options?.thinkingLevel });
				yield doneEvent();
			}
			const band = new SwarmBand({
				seats: buildSwarmSeats(3),
				models: {},
				cwd: dir,
				streamFn: effortStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
			});
			band.deliver({ kind: "user" }, "w1", "marker-w1 Refactor the entire codebase and migrate every module");
			await settle();
			band.deliver({ kind: "user" }, "w2", "marker-w2 fix the typo");
			await settle();
			band.deliver({ kind: "user" }, "lead", "explain the parser flow");
			await settle();
			expect(seen).toEqual([
				{ marker: "w1", level: "high" },
				{ marker: "w2", level: "low" },
				{ marker: "lead", level: undefined },
			]);
			expect(band.status().find((entry) => entry.id === "w1")?.effort).toBe("high");
			expect(band.status().find((entry) => entry.id === "lead")?.effort).toBeUndefined();
			band.off();

			const pinned: Array<string | undefined> = [];
			async function* pinnedStream(
				_model: Model,
				_context: Context,
				options?: { thinkingLevel?: string },
			): AsyncGenerator<AssistantMessageEvent> {
				pinned.push(options?.thinkingLevel);
				yield doneEvent();
			}
			const fixed = new SwarmBand({
				seats: buildSwarmSeats(2),
				models: {},
				cwd: dir,
				streamFn: pinnedStream,
				allTools: [],
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				thinkingLevel: () => "max",
			});
			fixed.deliver({ kind: "user" }, "w1", "Refactor the entire codebase and migrate every module");
			await settle();
			expect(pinned).toEqual(["max"]);
			fixed.off();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("swarm status card", () => {
	function statusOf(index: number, state: "idle" | "live" | "stopped" = "idle") {
		return {
			id: index === 0 ? "lead" : `w${index}`,
			tag: index === 0 ? "lead" : `w${index}`,
			role: index === 0 ? ("lead" as const) : ("implementer" as const),
			colorIndex: index % 16,
			modelRef: "session",
			model: "test/model",
			pendingRef: undefined,
			state,
			turns: 0,
			costUSD: 0,
			unpriced: false,
			lastActivity: null,
			messages: 0,
		};
	}

	test("a 30-seat card caps rows at ten, keeps the lead and busy seats, and points to status full", () => {
		const members = Array.from({ length: 30 }, (_, index) => statusOf(index, index === 27 ? "live" : "idle"));
		const compact = compactStatusRows(members);
		expect(compact.rows.length).toBe(10);
		expect(compact.hidden).toBe(21);
		expect(compact.rows[0]?.[0]).toContain("[lead]");
		expect(compact.rows.some((row) => row[0].includes("[w27]"))).toBe(true);
		expect(compact.rows[9]?.[1]).toContain("21 more seat(s)");
		expect(compact.rows[9]?.[1]).toContain("/swarm status full");
	});

	test("small swarms show every seat in order with no more row", () => {
		const members = Array.from({ length: 10 }, (_, index) => statusOf(index));
		const compact = compactStatusRows(members);
		expect(compact.hidden).toBe(0);
		expect(compact.rows.map((row) => row[0])).toEqual(members.map((entry) => `[${entry.tag}] (${entry.role})`));
	});
});

describe("createSwarmSurface", () => {
	test("swaps guarded board tools into main and restores the stock tools on stop", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-mainboard-"));
		const home = mkdtempSync(join(tmpdir(), "lbb-swarm-mainhome-"));
		const store = new TaskStore();
		try {
			const stock = [{ name: "TaskCreate" }, { name: "TaskUpdate" }, { name: "Read" }] as unknown as AnyTool[];
			let tools: AnyTool[] = stock;
			const lines: string[] = [];
			const liveStates: Array<{ running: number; total: number } | null> = [];
			const main = {
				get tools() {
					return tools;
				},
				setTools(next: AnyTool[]) {
					tools = next;
				},
				model: MODEL,
				messages: [],
				isRunning: false,
				followUp() {},
			} as unknown as AgentSession;
			const surface = createSwarmSurface({
				notify: (line) => lines.push(line),
				pushUserEntry: () => {},
				getSession: () => main,
				pick: async () => null,
				home,
				cwd: dir,
				allTools: [],
				mcpTools: () => [],
				streamFn: fakeStream,
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				thinkingLevel: () => undefined,
				permissionMode: () => undefined,
				sandbox: () => undefined,
				network: () => undefined,
				getPermissionRules: () => [],
				noteToolChange: () => {},
				taskStore: store,
				initialAgents: 2,
				setSwarmLive: (state) => liveStates.push(state ? { running: state.running, total: state.total } : null),
			});
			surface.start("fix the parser");
			expect(liveStates.at(-1)).toEqual({ running: 0, total: 2 });
			surface.status(true);
			expect(lines.some((line) => line.includes("Swarm seats (2):"))).toBe(true);
			expect(lines.some((line) => line.includes("[w1]"))).toBe(true);
			surface.status();
			expect(lines.some((line) => line.includes("[lead]"))).toBe(true);
			expect(tools.map((tool) => tool.name)).toEqual([
				"Read",
				"SwarmMessage",
				"SwarmNote",
				"TaskCreate",
				"TaskGet",
				"TaskList",
				"TaskUpdate",
			]);
			const mainUpdate = tools.find((tool) => tool.name === "TaskUpdate");
			if (!mainUpdate) throw new Error("guarded TaskUpdate missing");
			const forged = await mainUpdate.call({ taskId: "1", verdict: "passed" }, {} as never);
			expect(forged.isError).toBe(true);
			expect((forged.content[0] as { text: string }).text).toContain("command-evidence recorder");
			surface.stop();
			expect(liveStates.at(-1)).toBeNull();
			// The second detach in stop()'s finally must be idempotent: the stock
			// tool objects are back and nothing from the swarm remains.
			expect(tools.map((tool) => tool.name).sort()).toEqual(["Read", "TaskCreate", "TaskUpdate"]);
			for (const original of stock) expect(tools).toContain(original);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("swarm it is ignored when disabled and starts the swarm when enabled", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-surface-"));
		const home = mkdtempSync(join(tmpdir(), "lbb-swarm-home-"));
		try {
			const lines: string[] = [];
			const baseDeps = {
				notify: (line: string) => lines.push(line),
				pushUserEntry: () => {},
				getSession: () => null,
				pick: async () => null,
				home,
				cwd: dir,
				allTools: [],
				mcpTools: () => [],
				streamFn: fakeStream,
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				thinkingLevel: () => undefined,
				permissionMode: () => undefined,
				sandbox: () => undefined,
				network: () => undefined,
				getPermissionRules: () => [],
				noteToolChange: () => {},
			};
			const disabled = createSwarmSurface({ ...baseDeps, enabled: false });
			expect(disabled.enabled()).toBe(false);
			expect(disabled.handleInput("swarm it fix it")).toBe(false);
			disabled.start("fix it");
			expect(lines.some((line) => line.includes("Swarm is disabled"))).toBe(true);
			lines.length = 0;
			const surface = createSwarmSurface({ ...baseDeps, enabled: true, initialAgents: 2 });
			expect(surface.seatIds()).toEqual(["lead", "w1"]);
			expect(surface.handleInput("swarm it fix the parser")).toBe(true);
			expect(lines.some((line) => line.includes("Swarm on stage"))).toBe(true);
			expect(lines.some((line) => line.includes("[lead]"))).toBe(true);
			surface.shutdown();
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("member usage is booked once into the session and project ledger and reaches the main budget", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-swarm-cost-"));
		const home = mkdtempSync(join(tmpdir(), "lbb-swarm-cost-home-"));
		try {
			const costTracker = new CostTracker(dir, home);
			const booked: Array<{ provider: string; modelId: string; seat: string | undefined }> = [];
			const surface = createSwarmSurface({
				notify: () => {},
				pushUserEntry: () => {},
				getSession: () => null,
				pick: async () => null,
				home,
				cwd: dir,
				allTools: [],
				mcpTools: () => [],
				streamFn: fakeStream,
				model: () => MODEL,
				resolveModel: () => MODEL,
				canRunModel: () => true,
				thinkingLevel: () => undefined,
				permissionMode: () => undefined,
				sandbox: () => undefined,
				network: () => undefined,
				getPermissionRules: () => [],
				noteToolChange: () => {},
				taskStore: new TaskStore(),
				initialAgents: 2,
				onUsage: (provider, modelId, usage, durationMs, seat) => {
					booked.push({ provider, modelId, seat: seat?.kind });
					costTracker.recordUsage(provider, modelId, usage, durationMs, seat);
					costTracker.persist();
				},
			});
			surface.start("fix the parser");
			for (let attempt = 0; attempt < 100 && costTracker.sessionState.totalCostUSD === 0; attempt++) {
				await new Promise<void>((resolve) => setTimeout(resolve, 10));
			}
			expect(booked).toEqual([{ provider: MODEL.provider, modelId: MODEL.id, seat: "subagent" }]);
			expect(costTracker.sessionState.totalCostUSD).toBeGreaterThan(0);
			expect(costTracker.state.totalCostUSD).toBeCloseTo(costTracker.sessionState.totalCostUSD, 12);
			expect(budgetVerdict(costTracker.sessionState.totalCostUSD, { role: "main", budgetUSD: 0 }).action).toBe(
				"blocked",
			);
			surface.shutdown();
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});
});
