import { describe, expect, test } from "bun:test";
import { AgentSession } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { render } from "ink-testing-library";
import { PromptInput } from "../src/components/PromptInput.tsx";
import { REPL } from "../src/components/REPL.tsx";
import { compactTokens, footerStatusText } from "../src/footer-status.ts";
import { createStore } from "../src/store.ts";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";
import { initialUiState, type UiState } from "../src/ui-state.ts";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("footerStatusText", () => {
	test("names sandbox, context and spend in one reading", () => {
		expect(
			footerStatusText({
				sandbox: "danger-full-access",
				context: { usedTokens: 12_000, threshold: 128_000 },
				costUsd: 0,
			}),
		).toBe("sandbox: off · 12k / 128k · $0.00");
	});

	test("keeps read-only and workspace-write as their own names", () => {
		expect(footerStatusText({ sandbox: "workspace-write" })).toBe("sandbox: workspace-write");
		expect(footerStatusText({ sandbox: "read-only" })).toBe("sandbox: read-only");
	});

	test("leaves out readings that are not there yet", () => {
		expect(footerStatusText({})).toBeUndefined();
		expect(footerStatusText({ costUsd: 0.123 })).toBe("$0.12");
	});

	test("compactTokens strips only a zero decimal", () => {
		expect(compactTokens(12_000)).toBe("12k");
		expect(compactTokens(12_300)).toBe("12.3k");
		expect(compactTokens(950)).toBe("950");
	});
});

describe("the prompt footer's right-hand status", () => {
	test("renders on the legend row when the terminal has room", async () => {
		const view = render(
			<ThemeContext.Provider value={DARK_THEME}>
				<PromptInput onSubmit={() => {}} modeLabel="Agent" statusText="sandbox: off · 12k / 128k · $0.00" />
			</ThemeContext.Provider>,
		);
		await delay(30);
		const footer = (view.lastFrame() ?? "").split("\n").find((line) => line.includes("Enter send"));
		expect(footer).toBeDefined();
		expect(footer).toContain("[Agent]");
		expect(footer).toContain("sandbox: off · 12k / 128k · $0.00");
		view.unmount();
	});

	test("shows the session's sandbox, context and spend at the REPL", async () => {
		const faux = fauxProvider([{ text: "n/a" }]);
		const session = new AgentSession({
			model: FAUX_MODEL,
			sandbox: "danger-full-access",
			deps: { streamFn: faux.streamFn },
		});
		const store = createStore<UiState>({
			...initialUiState(),
			modeLabel: "Agent (no sandbox)",
			contextInfo: { usedTokens: 12_000, threshold: 128_000 },
			costUsd: 0,
		});
		const view = render(<REPL getSession={() => session} store={store} modelName="test" onExit={() => {}} />);
		await delay(40);
		const frame = (view.lastFrame() ?? "").replace(/\s+/g, " ");
		expect(frame).toContain("sandbox: off · 12k / 128k · $0.00");
		view.unmount();
	});
});
