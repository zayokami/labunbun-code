/**
 * What a session swap or a summary does to the Edit gate's memory of reads.
 *
 * The tool array crosses a session swap unchanged (`interactive.ts:1491`), so
 * the Read records crossed it too: the incoming conversation started able to
 * edit a file it was never shown, because the *outgoing* one had read it. The
 * gate's question is "was this file read this session" and a swap is one event
 * where "this session" changes without a new tool set — so the record has to be
 * cleared with it, not carried. A compaction is the other: the boundary
 * replaces the messages above it, so a read that is now only in the summary is
 * no longer a read this conversation can edit from.
 *
 * Driven through the real `runInteractive` in a subprocess: the read, the swap
 * (or the summary), the refusal, and the re-read that makes the edit legal are
 * one story that only the app can tell. The transport is scripted, so nothing
 * is billed and nothing leaves the machine.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "@labunbun/agent";
import { userMessage } from "@labunbun/ai";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

/** A scripted transport, a REPL that records instead of painting, and one scene. */
function sceneScript(
	scene: { steps: string; run: string; pointedAt: string },
	options: { cwd: string; home: string },
): string {
	return `
		import { mock } from "bun:test";
		import * as ai from "@labunbun/ai";
		import * as tui from "@labunbun/tui";
		const STEPS = ${scene.steps};
		const POINTED_AT = ${JSON.stringify(scene.pointedAt)};
		const requests = [];
		const toolResults = [];
		let call = 0;
		let promptResult = "";
		let afterResume = "";
		let inserted = -2;
		let infos = () => [];
		// The swap hands the app a different session, so the watcher is re-armed
		// with each one — a subscription kept on the session being left would go
		// blind exactly at the moment under test.
		const watch = (session) => {
			session.on((event) => {
				if (event.type === "tool_execution_end") {
					toolResults.push({
						name: event.toolName,
						isError: Boolean(event.result.isError),
						text: JSON.stringify(event.result.content),
					});
				}
			});
		};
		mock.module("@labunbun/ai", () => ({
			...ai,
			resolveApiKey: () => "local-test-key",
			createDefaultStreamFn: () => async function* (model, context) {
				requests.push({ id: model.id });
				const builder = new ai.MessageBuilder(model.provider, model.id);
				yield builder.start();
				const step = STEPS[Math.min(call++, STEPS.length - 1)];
				if (step.tool) {
					yield builder.toolCallStart(0, "t1", step.tool.name);
					yield builder.toolCallDelta(0, JSON.stringify(step.tool.arguments ?? {}));
					yield builder.toolCallEnd(0);
					yield builder.done("toolUse");
					return;
				}
				yield builder.textStart(0);
				yield builder.textDelta(0, step.text);
				yield builder.textEnd(0);
				yield builder.done("stop");
			}
		}));
		mock.module("@labunbun/tui", () => ({
			...tui,
			mountRepl: (options) => {
				const { onCommand } = options;
				let state = { entries: [] };
				infos = () => state.entries.filter((entry) => entry.kind === "info").map((entry) => entry.text);
				let session = options.session;
				watch(session);
				return {
					setTasks() {}, setContextInfo() {}, setBackgroundShells() {}, setModelName() {},
					setSession(next) { session = next; watch(next); },
					store: { set(update) {
						state = typeof update === "function" ? update(state) : { ...state, ...update };
					} },
					requestPermission: async () => true,
					askUser: async () => null,
					clearPermissionRequest() {}, clearQuestionRequest() {},
					pickFromList: async (title, items) => {
						inserted = items.findIndex((item) => item.description.includes(POINTED_AT));
						return inserted < 0 ? null : inserted;
					},
					waitUntilExit: async () => {
						${scene.run}
					}
				};
			}
		}));
		const { runInteractive } = await import("./src/interactive.ts");
		await runInteractive(${JSON.stringify({ cwd: options.cwd, home: options.home, theme: "dark" })});
		console.log(JSON.stringify({ requests, toolResults, promptResult, afterResume, inserted, infos: infos() }));
	`;
}

/** Run a scene in its own process, with its own home: nothing touches the real one. */
async function runScene(
	scene: { steps: string; run: string; pointedAt: string },
	options: { cwd: string; home: string },
): Promise<Record<string, unknown>> {
	const proc = Bun.spawn([process.execPath, "--eval", sceneScript(scene, options)], {
		cwd: join(import.meta.dir, ".."),
		env: { ...process.env, HOME: options.home, USERPROFILE: options.home },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

describe("the edit gate across /resume", () => {
	// Startup, a read, a swap and two edits: past the 5s default. The subprocess
	// imports the whole interactive module graph on a cold transpile cache, which
	// on a loaded windows-latest runner took more than 30 s (CI run 51261185730),
	// so this row gets the same 60 s budget as the compaction and trim rows below.
	test("a read from the session being left does not license an edit in the one arriving", async () => {
		const cwd = tempDir("lbb-readstate-cwd-");
		const home = tempDir("lbb-readstate-home-");
		const target = join(cwd, "target.txt");
		writeFileSync(target, "alpha\nbeta\n");
		// A session to resume into, with something in it: the swap is observed by
		// its transcript arriving, so a scene that resumed nothing cannot pass.
		const planted = SessionStore.startNew(cwd, home);
		planted.appendMessage(userMessage("PLANTED QUESTION"));

		const edit = (old_string: string, new_string: string) => ({
			tool: { name: "Edit", arguments: { file_path: target, old_string, new_string } },
		});
		const outcome = await runScene(
			{
				pointedAt: "PLANTED QUESTION",
				// Read in the first session; then, after the swap, an edit that must be
				// refused, the re-read that makes it legal, and the same edit again.
				steps: JSON.stringify([
					{ tool: { name: "Read", arguments: { file_path: target } } },
					{ text: "read it" },
					edit("alpha", "ALPHA"),
					{ tool: { name: "Read", arguments: { file_path: target } } },
					edit("alpha", "ALPHA"),
					{ text: "edited" },
				]),
				run: `
					promptResult = (await session.prompt("read it")).toString();
					await onCommand("/resume");
					const deadline = Date.now() + 10000;
					while (!session.messages.some((m) => JSON.stringify(m.content).includes("PLANTED QUESTION")) && Date.now() < deadline) {
						await new Promise((resolve) => setTimeout(resolve, 10));
					}
					afterResume = (await session.prompt("now edit")).toString();
				`,
			},
			{ cwd, home },
		);

		// The swap really happened, or the refusals below would be about nothing.
		expect(outcome.inserted).toBeGreaterThanOrEqual(0);
		expect((outcome.infos as string[]).join("\n")).toContain("Resumed session");
		expect(outcome.promptResult).toBe("completed");
		expect(outcome.afterResume).toBe("completed");

		const edits = (outcome.toolResults as Array<{ name: string; isError: boolean; text: string }>).filter(
			(result) => result.name === "Edit",
		);
		expect(edits).toHaveLength(2);
		// The first edit was refused for the gate's reason — not for a permission,
		// a mode, or a match failure — and nothing was written.
		expect(edits[0]?.isError).toBe(true);
		expect(edits[0]?.text).toContain("was not read this session");
		// The re-read in the arriving session licensed the same edit, so the
		// refusal was one re-read away from working — the direction the clear()
		// takes deliberately.
		expect(edits[1]?.isError).toBe(false);
		expect(readFileSync(target, "utf8")).toBe("ALPHA\nbeta\n");
	}, 60_000);
});

describe("the edit gate across a compaction", () => {
	// Two turns before the summary so the prefix being replaced is not empty;
	// the summary call and the four calls after it are scripted like any other.
	test("a read above the boundary does not license an edit after the summary", async () => {
		const cwd = tempDir("lbb-readstate-compact-cwd-");
		const home = tempDir("lbb-readstate-compact-home-");
		const target = join(cwd, "target.txt");
		writeFileSync(target, "alpha\nbeta\n");

		const edit = (old_string: string, new_string: string) => ({
			tool: { name: "Edit", arguments: { file_path: target, old_string, new_string } },
		});
		const outcome = await runScene(
			{
				pointedAt: target,
				// Read, a second turn, the summary (one text answer is all the
				// manager asks for), then an edit that must be refused, the re-read,
				// and the same edit again — all in one prompt, since a tool result
				// does not end a turn.
				steps: JSON.stringify([
					{ tool: { name: "Read", arguments: { file_path: target } } },
					{ text: "read it" },
					{ text: "noted" },
					{ text: "SUMMARY OF THE EARLIER CONVERSATION" },
					edit("alpha", "ALPHA"),
					{ tool: { name: "Read", arguments: { file_path: target } } },
					edit("alpha", "ALPHA"),
					{ text: "edited" },
				]),
				run: `
					promptResult = (await session.prompt("read it")).toString();
					await session.prompt("and another thing");
					await onCommand("/compact");
					afterResume = (await session.prompt("now edit")).toString();
				`,
			},
			{ cwd, home },
		);

		expect(outcome.promptResult).toBe("completed");
		expect(outcome.afterResume).toBe("completed");
		// The summary really ran: without it the first edit would be legal and the
		// refusal below would pass for the wrong reason.
		expect((outcome.infos as string[]).join("\n")).toContain("Conversation compacted");

		const edits = (outcome.toolResults as Array<{ name: string; isError: boolean; text: string }>).filter(
			(result) => result.name === "Edit",
		);
		expect(edits).toHaveLength(2);
		expect(edits[0]?.isError).toBe(true);
		expect(edits[0]?.text).toContain("was not read this session");
		// One re-read brought the record back: the clear is a cost, not a lockout.
		expect(edits[1]?.isError).toBe(false);
		expect(readFileSync(target, "utf8")).toBe("ALPHA\nbeta\n");
	}, 60_000);
});

describe("the edit gate across /trim", () => {
	test("a read whose result became a preview does not license an edit", async () => {
		const cwd = tempDir("lbb-readstate-trim-cwd-");
		const home = tempDir("lbb-readstate-trim-home-");
		const big = join(cwd, "big.txt");
		// Long enough that one Read is over the cheap rung's 2000-character
		// per-result budget, so `trim` has something to preview.
		const line = (i: number) => `line ${String(i).padStart(3, "0")} ${"x".repeat(10)}`;
		writeFileSync(big, `${Array.from({ length: 300 }, (_, i) => line(i)).join("\n")}\n`);
		// Three tiny reads after it: the cheap rung keeps the last three tool
		// results whole, which leaves the big one as the only candidate.
		for (const name of ["one", "two", "three"]) writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);

		const edit = (old_string: string, new_string: string) => ({
			tool: { name: "Edit", arguments: { file_path: big, old_string, new_string } },
		});
		const first = line(0);
		const outcome = await runScene(
			{
				pointedAt: big,
				// Read, a second turn that reads three small files, `/trim` (no
				// model call), then an edit that must be refused, the re-read, and
				// the same edit again — all in one prompt, since a tool result does
				// not end a turn.
				steps: JSON.stringify([
					{ tool: { name: "Read", arguments: { file_path: big } } },
					{ text: "read the big file" },
					{ tool: { name: "Read", arguments: { file_path: join(cwd, "one.txt") } } },
					{ tool: { name: "Read", arguments: { file_path: join(cwd, "two.txt") } } },
					{ tool: { name: "Read", arguments: { file_path: join(cwd, "three.txt") } } },
					{ text: "read the small ones" },
					edit(first, "LINE 000 xxxxxxxxxx"),
					{ tool: { name: "Read", arguments: { file_path: big } } },
					edit(first, "LINE 000 xxxxxxxxxx"),
					{ text: "edited" },
				]),
				run: `
					promptResult = (await session.prompt("read the big file")).toString();
					await session.prompt("read the small ones");
					await onCommand("/trim");
					afterResume = (await session.prompt("now edit")).toString();
				`,
			},
			{ cwd, home },
		);

		expect(outcome.promptResult).toBe("completed");
		expect(outcome.afterResume).toBe("completed");
		// The trim really replaced the big result — and only that one — or the
		// refusal below would pass for the wrong reason.
		expect((outcome.infos as string[]).join("\n")).toContain("Replaced 1 old tool result");

		const edits = (outcome.toolResults as Array<{ name: string; isError: boolean; text: string }>).filter(
			(result) => result.name === "Edit",
		);
		expect(edits).toHaveLength(2);
		// The record described bytes the model can no longer see, so the gate
		// refuses exactly as it does after a summary.
		expect(edits[0]?.isError).toBe(true);
		expect(edits[0]?.text).toContain("was not read this session");
		// One re-read brings the record back: the clear is a cost, not a lockout.
		expect(edits[1]?.isError).toBe(false);
		expect(readFileSync(big, "utf8").split("\n")[0]).toBe("LINE 000 xxxxxxxxxx");
	}, 60_000);
});
