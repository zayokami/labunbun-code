import { describe, expect, test } from "bun:test";
import type { AgentEvent, AgentSession } from "@labunbun/agent";
import { render } from "ink-testing-library";
import type React from "react";
import { MessageList } from "../src/components/MessageList.tsx";
import { REPL } from "../src/components/REPL.tsx";
import { createStore } from "../src/store.ts";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";
import { entriesFromMessages, initialUiState, reduceEvent, type UiEntry, type UiState } from "../src/ui-state.ts";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const withTheme = (node: React.ReactNode) => <ThemeContext.Provider value={DARK_THEME}>{node}</ThemeContext.Provider>;
const flat = (frame: string | undefined) => (frame ?? "").replace(/\s+/g, " ");

function update(assistantMessageEvent: Record<string, unknown>): AgentEvent {
	return { type: "message_update", message: {} as never, assistantMessageEvent } as unknown as AgentEvent;
}

describe("thinking entries in the reducer", () => {
	test("a completed thinking block becomes one entry with its duration", () => {
		let state: UiState = initialUiState();
		state = reduceEvent(state, update({ type: "thinking_start", contentIndex: 0, partial: {} }));
		state = reduceEvent(state, update({ type: "thinking_delta", contentIndex: 0, delta: "plan ", partial: {} }));
		state = reduceEvent(state, update({ type: "thinking_delta", contentIndex: 0, delta: "first", partial: {} }));
		state = reduceEvent(state, update({ type: "thinking_end", contentIndex: 0, content: "plan first", partial: {} }));

		expect(state.thinkingText).toBe("");
		expect(state.entries).toHaveLength(1);
		expect(state.entries[0]).toMatchObject({ kind: "thinking", text: "plan first" });
		expect(typeof (state.entries[0] as Extract<UiEntry, { kind: "thinking" }>).durationMs).toBe("number");
	});

	test("text starting without thinking_end still closes the thought before the answer", () => {
		let state: UiState = initialUiState();
		state = reduceEvent(state, update({ type: "thinking_start", contentIndex: 0, partial: {} }));
		state = reduceEvent(state, update({ type: "thinking_delta", contentIndex: 0, delta: "pondering", partial: {} }));
		state = reduceEvent(state, update({ type: "text_start", contentIndex: 1, partial: {} }));

		expect(state.thinkingText).toBe("");
		expect(state.entries).toEqual([{ kind: "thinking", text: "pondering", durationMs: expect.any(Number) }]);
	});

	test("a restored transcript keeps thinking rows before the answer they preceded", () => {
		const entries = entriesFromMessages([
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "weighing options" },
					{ type: "text", text: "the answer" },
				],
				provider: "anthropic",
				model: "claude-sonnet-5",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				stopReason: "stop",
				timestamp: 0,
			},
		]);
		expect(entries).toEqual([
			{ kind: "thinking", text: "weighing options" },
			{ kind: "assistant", text: "the answer" },
		]);
	});
});

describe("collapsed thinking in the transcript", () => {
	const thought: UiEntry = { kind: "thinking", text: "the private reasoning", durationMs: 12_000 };

	test("defaults to the duration only, hiding the full text", () => {
		const view = render(withTheme(<MessageList entries={[thought]} />));
		const frame = flat(view.lastFrame());
		expect(frame).toContain("Thought for 12s");
		expect(frame).not.toContain("the private reasoning");
		view.unmount();
	});

	test("shows the full text when thinking is expanded", () => {
		const view = render(withTheme(<MessageList entries={[thought]} showThinking />));
		const frame = flat(view.lastFrame());
		expect(frame).toContain("Thought for 12s");
		expect(frame).toContain("the private reasoning");
		view.unmount();
	});

	test("an older thinking row without a measured duration still says what it is", () => {
		const view = render(withTheme(<MessageList entries={[{ kind: "thinking", text: "old thought" }]} />));
		expect(flat(view.lastFrame())).toContain("Thought");
		view.unmount();
	});
});

describe("the Ctrl+E thinking toggle", () => {
	const idleSession = { isRunning: false, abort: () => {}, sandbox: "workspace-write" } as unknown as AgentSession;

	test("toggles whether thinking text is shown, and leaves vim alone", async () => {
		const store = createStore<UiState>(initialUiState());
		const view = render(<REPL getSession={() => idleSession} store={store} modelName="test" onExit={() => {}} />);
		await delay(30);
		view.stdin.write("\x05"); // Ctrl+E
		await delay(30);
		expect(store.get().thinkingExpanded).toBe(true);
		view.stdin.write("\x05");
		await delay(30);
		expect(store.get().thinkingExpanded).toBe(false);
		view.unmount();
	});

	test("under emacs C-e is end-of-line, so the host does not toggle thinking", async () => {
		const store = createStore<UiState>({ ...initialUiState(false, true), emacs: true });
		const view = render(<REPL getSession={() => idleSession} store={store} modelName="test" onExit={() => {}} />);
		await delay(30);
		view.stdin.write("\x05");
		await delay(30);
		expect(store.get().thinkingExpanded).toBe(false);
		view.unmount();
	});

	test("Ctrl+E reveals the full thinking text and hides it again on the live screen", async () => {
		const store = createStore<UiState>({
			...initialUiState(),
			entries: [{ kind: "thinking", text: "hidden reasoning", durationMs: 5_000 }],
		});
		const view = render(<REPL getSession={() => idleSession} store={store} modelName="test" onExit={() => {}} />);
		await delay(30);
		expect(flat(view.lastFrame())).toContain("Thought for 5s");
		expect(flat(view.lastFrame())).not.toContain("hidden reasoning");

		view.stdin.write("\x05");
		await delay(30);
		expect(flat(view.lastFrame())).toContain("hidden reasoning");

		view.stdin.write("\x05");
		await delay(30);
		expect(flat(view.lastFrame())).not.toContain("hidden reasoning");
		view.unmount();
	});
});
