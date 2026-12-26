/**
 * The real REPL under a legacy terminal profile.
 *
 * Unit tests cover each capability in isolation; this file mounts the same
 * component tree the app mounts — projected theme, capability context, prompt,
 * transcript and overlays — and checks that a vt220/xterm-r6 screen contains
 * none of the modern chrome and uses the profile's clear sequence.
 */
import { describe, expect, test } from "bun:test";
import { AgentSession } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { render } from "ink-testing-library";
import { connectSessionToStore, REPL } from "../src/components/REPL.tsx";
import { createStore } from "../src/store.ts";
import { TerminalCapabilitiesContext } from "../src/terminal-context.ts";
import { resolveTerminalCapabilities } from "../src/terminal-profile.ts";
import { projectThemeForTerminal } from "../src/terminal-theme.ts";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";
import { initialUiState, type UiEntry, type UiState } from "../src/ui-state.ts";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(term: string, entries: UiEntry[]) {
	const terminal = resolveTerminalCapabilities({ env: { TERM: term } });
	const faux = fauxProvider([{ text: "n/a" }]);
	const session = new AgentSession({ model: FAUX_MODEL, deps: { streamFn: faux.streamFn } });
	const store = createStore<UiState>({ ...initialUiState(), entries });
	const unsubscribe = connectSessionToStore(session, store);
	const theme = projectThemeForTerminal(DARK_THEME, terminal);
	const view = render(
		<TerminalCapabilitiesContext.Provider value={terminal}>
			<ThemeContext.Provider value={theme}>
				<REPL getSession={() => session} store={store} modelName="test" onExit={() => {}} dirName="demo" />
			</ThemeContext.Provider>
		</TerminalCapabilitiesContext.Provider>,
	);
	const stream = view.stdout as { isTTY?: boolean; rows?: number };
	stream.isTTY = true;
	stream.rows = 40;
	view.stdout.emit("resize");
	return {
		store,
		view,
		finish: () => {
			unsubscribe();
			view.unmount();
		},
	};
}

const rows: UiEntry[] = [
	{ kind: "user", text: "hello there" },
	{ kind: "assistant", text: "Here is the answer." },
	{ kind: "toolUse", callId: "t1", toolName: "Read", inputPreview: "a.ts", resultText: "file contents" },
];

describe("REPL under legacy terminal profiles", () => {
	test("vt220 renders ASCII chrome and drops unsupported terminal sequences", async () => {
		const h = setup("vt220", rows);
		await delay(40);
		const frame = h.view.lastFrame() ?? "";
		expect(frame).toContain("Here is the answer.");
		expect(frame).toContain("file contents");
		// Classic borders, ASCII dot/result lead; no modern box drawing/braille.
		expect(frame).not.toContain("╭");
		expect(frame).not.toContain("╰");
		expect(frame).not.toContain("●");
		expect(frame).not.toContain("⎿");
		expect(frame).not.toContain("⠋");
		expect(frame).toContain("*");
		expect(frame).toContain("+");
		for (const written of h.view.frames) {
			expect(written).not.toContain("\x1b[38;2");
			expect(written).not.toContain("\x1b[48;2");
			expect(written).not.toContain("\x1b[?2004h");
			expect(written).not.toContain("\x1b[?2026");
		}
		// Ctrl+L sends the plain screen clear, never the scrollback erase.
		h.view.stdin.write("\x0c");
		await delay(30);
		expect(h.view.frames.some((written) => written.includes("\x1b[2J\x1b[H"))).toBe(true);
		expect(h.view.frames.some((written) => written.includes("\x1b[3J"))).toBe(false);
		h.finish();
	});

	test("xterm-r6 keeps 8-colour capabilities while using ASCII chrome", async () => {
		const h = setup("xterm-r6", rows);
		await delay(40);
		const frame = h.view.lastFrame() ?? "";
		expect(frame).toContain("Here is the answer.");
		expect(frame).not.toContain("╭");
		expect(frame).not.toContain("●");
		expect(frame).toContain("*");
		h.finish();
	});

	test("the modern auto profile keeps its Unicode chrome", async () => {
		const h = setup("xterm-256color", rows);
		await delay(40);
		const frame = h.view.lastFrame() ?? "";
		expect(frame).toContain("●");
		expect(frame).toContain("╭");
		h.finish();
	});
});
