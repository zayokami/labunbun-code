/**
 * REPL-level logic is asserted through its pure helpers: the component itself
 * has no render tests, because a frame carries no ANSI when stdout is not a
 * TTY and the interesting behavior here is timing, not layout.
 */

import { describe, expect, test } from "bun:test";
import { sameLines, sameShells } from "../src/app.tsx";
import { CTRL_C_EXIT_WINDOW_MS, ctrlCShouldExit, handleCommand } from "../src/components/REPL.tsx";
import { createStore, type Store } from "../src/store.ts";
import { LIGHT_THEME } from "../src/themes/index.ts";
import { initialUiState, reduceEvent, type UiState } from "../src/ui-state.ts";

/**
 * `/clear` clears the transcript, and nothing else.
 *
 * The list of things that must survive a `/clear` is not the list of things
 * that are inconvenient to rebuild: the theme, the model name, the editing
 * mode and the running shells are session state the user set, and the dialog,
 * picker and question hold the closures a running turn is waiting on — thrown
 * away, they are gone for good, and the tool that asked never hears back.
 */
function loadedState(): UiState {
	return {
		...initialUiState(true),
		entries: [
			{ kind: "user", text: "hi" },
			{ kind: "assistant", text: "hello" },
		],
		streamingText: "mid-",
		thinkingText: "hmm",
		pendingTools: [{ callId: "c1", toolName: "Bash" }],
		liveOutputs: { c1: "…" },
		statusPhase: "tools",
		dialog: { callId: "c1", toolName: "Bash", inputPreview: "ls", resolve: () => {} },
		question: { questions: [{ question: "?", header: "h", options: [] }], resolve: () => {} },
		picker: { title: "t", items: [], resolve: () => {} },
		statusCard: { model: "m", details: [["Cost", "$0"]] },
		backgroundShells: [{ id: "s1", command: "npm run dev", status: "running", tail: [] }],
		queued: [{ id: "q1", text: "next", mode: "queue" }],
		theme: LIGHT_THEME,
		modelName: "anthropic/claude-sonnet-5",
	};
}

describe("/clear", () => {
	test("empties the transcript", () => {
		const store = createStore<UiState>(loadedState());
		handleCommand("/clear", { store, modelName: "m", onExit: () => {} });

		const s = store.get();
		expect(s.entries).toEqual([]);
		expect(s.streamingText).toBe("");
		expect(s.thinkingText).toBe("");
		expect(s.pendingTools).toEqual([]);
		expect(s.liveOutputs).toEqual({});
	});

	test("leaves the theme, the model and the editor alone", () => {
		const store = createStore<UiState>(loadedState());
		handleCommand("/clear", { store, modelName: "m", onExit: () => {} });

		const s = store.get();
		expect(s.theme).toBe(LIGHT_THEME);
		expect(s.modelName).toBe("anthropic/claude-sonnet-5");
		expect(s.vim).toBe(true);
	});

	// A fresh initial state drops these: the closures a running turn is waiting
	// on, the shells that are still up, and the phase the spinner reports.
	test("keeps what a running turn is waiting on", () => {
		const before = loadedState();
		const store = createStore<UiState>(before);
		handleCommand("/clear", { store, modelName: "m", onExit: () => {} });

		const s = store.get();
		expect(s.dialog).toBe(before.dialog);
		expect(s.question).toBe(before.question);
		expect(s.picker).toBe(before.picker);
		expect(s.statusCard).toBe(before.statusCard);
		expect(s.backgroundShells).toBe(before.backgroundShells);
		expect(s.queued).toBe(before.queued);
		expect(s.statusPhase).toBe("tools");
	});

	/**
	 * The five tests above are a list someone wrote down, and a list is only as
	 * good as the day it was written: the field added to `UiState` next month is
	 * not on it, so a `/clear` that resets it is not caught by anything — the
	 * test that would have caught it does not mention the field.
	 *
	 * So the state is asked for its own keys instead. Everything `initialUiState`
	 * knows about is walked, and only the transcript is allowed to change
	 * identity; every other field is a bug report with its own name on it.
	 */
	test("every field it does not own keeps its identity", () => {
		/** What `/clear` is for. A field added here has to be argued for. */
		const cleared = new Set<string>(["entries", "streamingText", "thinkingText", "pendingTools", "liveOutputs"]);

		const before = loadedState();
		const store = createStore<UiState>(before);
		handleCommand("/clear", { store, modelName: "m", onExit: () => {} });
		const after = store.get();

		// Collected rather than asserted one at a time: the failure is then the
		// list of fields `/clear` reached into, not whichever one it walked past
		// first.
		const keys = Object.keys(initialUiState(true)) as Array<keyof UiState>;
		const touched = keys.filter((key) => !cleared.has(key as string)).filter((key) => after[key] !== before[key]);

		expect(touched).toEqual([]);
		// ...and the walk covered something: an `initialUiState` that returned
		// nothing would make the line above pass for a `/clear` that reset it all.
		expect(keys.length).toBeGreaterThan(cleared.size + 5);
	});

	// The transcript can be cleared in the middle of a tool call, and the result
	// is already on its way — it lands on a row that is no longer there.
	test("a result that arrives after a clear does not resurrect its row", () => {
		const before = loadedState();
		const store = createStore<UiState>(before);
		handleCommand("/clear", { store, modelName: "m", onExit: () => {} });

		store.set((s) =>
			reduceEvent(s, {
				type: "tool_execution_end",
				callId: "c1",
				toolName: "Bash",
				result: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "Bash",
					content: [{ type: "text", text: "build finished" }],
					isError: false,
					timestamp: 0,
				},
			}),
		);

		// Dropped, not appended: a tool result printed with no call above it reads
		// as output from a command the user cannot see. What matters beyond that is
		// that nothing crashed looking for the row.
		const s = store.get();
		expect(s.entries).toEqual([]);
		expect(s.pendingTools).toEqual([]);
		expect(s.liveOutputs).toEqual({});

		// And the next call, made after the clear, still gets its row.
		store.set((prev) =>
			reduceEvent(prev, { type: "tool_execution_start", callId: "c2", toolName: "Bash", input: { command: "ls" } }),
		);
		expect(store.get().entries.map((e) => e.kind)).toEqual(["toolUse"]);
		expect(store.get().pendingTools.map((p) => p.callId)).toEqual(["c2"]);
	});
});

/**
 * A slash and nothing after it. The user is reaching for the command list — the
 * question `/help` answers — and `Unknown command: /` answers a different one.
 */
describe("a bare slash", () => {
	function infoText(store: Store<UiState>): string {
		return store
			.get()
			.entries.map((entry) => (entry.kind === "info" ? entry.text : ""))
			.join("\n");
	}

	test("lists the commands instead of reporting an unknown one", () => {
		const store = createStore<UiState>(initialUiState(true));
		handleCommand("/", {
			store,
			modelName: "m",
			onExit: () => {},
			commandSuggestions: [["/model", "Switch model"]],
		});

		expect(infoText(store)).toContain("Commands:");
		// The app's own commands are in it too, not only the built-in handful.
		expect(infoText(store)).toContain("/model");
		expect(infoText(store)).not.toContain("Unknown command");
		// The entry carries the structured panel data as well as the plain-text
		// fallback, so the REPL can draw the grouped card without reparsing.
		const entry = store.get().entries.at(-1);
		expect(entry?.kind).toBe("info");
		if (entry?.kind === "info") {
			expect(entry.help?.groups.flatMap((group) => group.commands.map((command) => command.name))).toContain("/model");
			expect(entry.help?.groups.flatMap((group) => group.commands.map((command) => command.name))).toContain("/help");
		}
	});

	test("a misspelled command still says so", () => {
		// The bare slash is the only thing that changed: `/modle` is still a mistyped
		// command, and quietly printing the list would hide that.
		const store = createStore<UiState>(initialUiState(true));
		handleCommand("/modle", { store, modelName: "m", onExit: () => {} });

		expect(infoText(store)).toContain("Unknown command: /modle");
	});

	test("a misspelled command suggests the closest command when one exists", () => {
		const store = createStore<UiState>(initialUiState(true));
		handleCommand("/modle", {
			store,
			modelName: "m",
			onExit: () => {},
			commandSuggestions: [["/model", "Switch model"]],
		});
		expect(infoText(store)).toContain("Unknown command: /modle");
		expect(infoText(store)).toContain("did you mean /model?");
	});

	test("/help with a query returns only matching commands and their panel", () => {
		const store = createStore<UiState>(initialUiState(true));
		handleCommand("/help model", {
			store,
			modelName: "m",
			onExit: () => {},
			commandSuggestions: [
				["/model", "Switch model: /model [provider/id]"],
				["/btw", "Ask a side question: /btw [question]"],
			],
		});
		expect(infoText(store)).toContain('Commands matching "model":');
		expect(infoText(store)).toContain("/model");
		expect(infoText(store)).not.toContain("/btw");
		const entry = store.get().entries.at(-1);
		expect(entry?.kind).toBe("info");
		if (entry?.kind === "info") {
			expect(entry.help?.query).toBe("model");
			expect(entry.help?.total).toBe(1);
		}
	});
});

/**
 * The exit command only reports the request: whether it is granted is the
 * app's to decide (the guard that asks about running work lives upstream).
 * Both spellings must hand over the identical request, and nothing else.
 */
describe("/exit", () => {
	test("both spellings hand the request to onExit, and touch nothing else", () => {
		const store = createStore<UiState>(initialUiState(true));
		let exits = 0;
		const context = {
			store,
			modelName: "m",
			onExit: () => {
				exits += 1;
			},
		};
		handleCommand("/exit", context);
		handleCommand("/quit", context);
		expect(exits).toBe(2);
		// No info line, no transcript change: an exit that didn't happen must
		// not leave a trace claiming it did.
		expect(store.get().entries).toEqual([]);
	});
});

describe("idle Ctrl+C double-press", () => {
	test("a single press never exits", () => {
		expect(ctrlCShouldExit(0, 1000)).toBe(false);
	});

	test("a second press inside the window exits", () => {
		expect(ctrlCShouldExit(1000, 1000 + CTRL_C_EXIT_WINDOW_MS - 1)).toBe(true);
		expect(ctrlCShouldExit(1000, 1000 + CTRL_C_EXIT_WINDOW_MS)).toBe(true);
	});

	test("once the window lapses a press starts counting again instead", () => {
		expect(ctrlCShouldExit(1000, 1000 + CTRL_C_EXIT_WINDOW_MS + 1)).toBe(false);
	});
});

/**
 * The shell list is republished every couple of seconds forever, so "did
 * anything change" is the difference between a no-op and a full tree render.
 * Getting it wrong is invisible in tests that only ever look at one frame.
 */
describe("sameShells", () => {
	const shell = (id: string, status: "running" | "completed", command = "npm run dev", tail: string[] = []) => ({
		id,
		command,
		status,
		tail,
	});

	test("the same list, freshly built, counts as unchanged", () => {
		expect(sameShells([shell("shell_1", "running")], [shell("shell_1", "running")])).toBe(true);
		expect(sameShells([], [])).toBe(true);
	});

	/**
	 * The tail is the one field that changes on almost every tick of a shell that
	 * is saying anything, so it is the one field whose omission from the compare
	 * would be invisible in the way that matters most: the publisher keeps the
	 * old array, the store never hears the new value, and the watch panel shows
	 * the output the shell had when it was first polled — forever, with nothing
	 * failing anywhere. Both directions of the equality are pinned here, and the
	 * pair is the difference between "a dev server that prints" and "a dev server
	 * that printed once".
	 */
	test("a tail that grew by one line is a change, and a rebuilt equal tail is not", () => {
		expect(sameShells([shell("shell_1", "running", "npm run dev", ["listening"])], [shell("shell_1", "running")])).toBe(
			false,
		);
		expect(
			sameShells(
				[shell("shell_1", "running", "npm run dev", ["listening"])],
				[shell("shell_1", "running", "npm run dev", ["listening"])],
			),
		).toBe(true);
	});

	// Same length, different content: the window slides rather than grows, which is
	// exactly how a live tail behaves once it is longer than the window. A compare
	// that only looked at the count would call this "unchanged".
	test("a tail of the same length with different lines is a change", () => {
		expect(
			sameShells(
				[shell("shell_1", "running", "npm run dev", ["compiling", "bundling"])],
				[shell("shell_1", "running", "npm run dev", ["bundling", "ready in 300 ms"])],
			),
		).toBe(false);
		expect(
			sameShells(
				[shell("shell_1", "running", "npm run dev", ["bundling", "ready in 300 ms"])],
				[shell("shell_1", "running", "npm run dev", ["compiling", "bundling"])],
			),
		).toBe(false);
	});

	test("nothing to say is not the same as something to say", () => {
		expect(sameShells([], [shell("shell_1", "running")])).toBe(false);
		expect(sameShells([shell("shell_1", "running")], [])).toBe(false);
	});

	test("a shell ending, or being restarted with another command, is a change", () => {
		expect(sameShells([shell("shell_1", "running")], [shell("shell_1", "completed")])).toBe(false);
		expect(sameShells([shell("shell_1", "running", "npm run dev")], [shell("shell_1", "running", "vite")])).toBe(false);
	});

	// Order matters: the row counts, but the picker behind it lists in this
	// order, so a reshuffle is a real difference and not just an alias.
	test("two shells listed the other way round are not the same list", () => {
		expect(
			sameShells(
				[shell("shell_1", "running"), shell("shell_2", "running")],
				[shell("shell_2", "running"), shell("shell_1", "running")],
			),
		).toBe(false);
	});
});

/**
 * The watch panel's two data stops are republished on the same poll as the
 * shells, so "did anything change" guards them with the same rule: an unchanged
 * list must keep its identity, or every tick rerenders the tree to say what it
 * already said — and the one tick that mattered is lost in the noise.
 */
describe("sameLines", () => {
	test("the same lines, freshly built, count as unchanged", () => {
		expect(sameLines(["a", "b"], ["a", "b"])).toBe(true);
		expect(sameLines([], [])).toBe(true);
	});

	test("a line whose text changed is a change, in either direction", () => {
		expect(sameLines(["cost $0.1000"], ["cost $0.1001"])).toBe(false);
		expect(sameLines(["cost $0.1001"], ["cost $0.1000"])).toBe(false);
	});

	test("a list that grew or shrank is a change", () => {
		expect(sameLines(["a"], ["a", "b"])).toBe(false);
		expect(sameLines(["a", "b"], ["a"])).toBe(false);
	});

	// Position is content here: the subagent stop is ordered (running first)
	// and the facts stop aligns its labels, so a reshuffle is a real change.
	test("the same lines in another order are not the same list", () => {
		expect(sameLines(["a", "b"], ["b", "a"])).toBe(false);
	});
});
