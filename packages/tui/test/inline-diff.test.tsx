import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@labunbun/agent";
import { render } from "ink-testing-library";
import type React from "react";
import { MessageList } from "../src/components/MessageList.tsx";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";
import { entriesFromMessages, initialUiState, reduceEvent, type UiState } from "../src/ui-state.ts";

const withTheme = (node: React.ReactNode) => <ThemeContext.Provider value={DARK_THEME}>{node}</ThemeContext.Provider>;
const flat = (frame: string | undefined) => (frame ?? "").replace(/\s+/g, " ");

const EDIT_INPUT = {
	file_path: "src/a.ts",
	old_string: "const answer = 1;",
	new_string: "const answer = 42;",
};

describe("inline diffs in the timeline", () => {
	test("an Edit call carries its diff from the moment it starts and renders inline", () => {
		let state: UiState = initialUiState();
		state = reduceEvent(state, {
			type: "tool_execution_start",
			callId: "c1",
			toolName: "Edit",
			input: EDIT_INPUT,
		});
		expect(state.entries[0]).toMatchObject({ kind: "toolUse", toolName: "Edit" });
		const entry = state.entries[0];
		expect(entry && "diff" in entry && entry.diff?.lines.some((line) => line.kind === "added")).toBe(true);

		const view = render(withTheme(<MessageList entries={state.entries} />));
		const frame = flat(view.lastFrame());
		expect(frame).toContain("--- src/a.ts");
		expect(frame).toContain("-const answer = 1;");
		expect(frame).toContain("+const answer = 42;");
		view.unmount();
	});

	test("a restored Edit call rebuilds the diff from its stored arguments", () => {
		const entries = entriesFromMessages([
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "Edit", arguments: JSON.stringify(EDIT_INPUT) }],
				provider: "anthropic",
				model: "claude-sonnet-5",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				stopReason: "toolUse",
				timestamp: 0,
			},
		]);
		expect(entries[0]).toMatchObject({ kind: "toolUse", toolName: "Edit" });
		expect(entries[0] && "diff" in entries[0] && (entries[0].diff?.lines.length ?? 0) > 0).toBe(true);
	});

	test("a failed Write shows the error instead of a change that did not land", () => {
		let state: UiState = initialUiState();
		state = reduceEvent(state, {
			type: "tool_execution_start",
			callId: "c1",
			toolName: "Write",
			input: { file_path: "src/new.ts", content: "export const x = 1;\n" },
		});
		state = reduceEvent(state, {
			type: "tool_execution_end",
			callId: "c1",
			toolName: "Write",
			result: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "Write",
				content: [{ type: "text", text: "Write failed: no" }],
				isError: true,
				timestamp: 0,
			},
		} as AgentEvent);

		const view = render(withTheme(<MessageList entries={state.entries} />));
		const frame = flat(view.lastFrame());
		expect(frame).toContain("Write failed: no");
		expect(frame).not.toContain("+++");
		view.unmount();
	});
});
