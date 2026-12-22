/**
 * The first frame.
 *
 * A fresh session starts with the product name, version, model and workspace
 * as plain lines above the prompt — no border, no logo, no tips column, no
 * slogan. These tests hold the facts it carries and the sizes at which it
 * steps aside so the prompt always fits.
 */
import { describe, expect, test } from "bun:test";
import { AgentSession } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { render } from "ink-testing-library";
import type React from "react";
import { REPL } from "../src/components/REPL.tsx";
import { startupNotesSummary } from "../src/components/StartupNotes.tsx";
import { fitPath, MASCOT, WelcomeBanner, welcomeLayout } from "../src/components/WelcomeBanner.tsx";
import { createStore } from "../src/store.ts";
import { DARK_THEME, type Theme, ThemeContext } from "../src/theme.ts";
import { initialUiState, type UiState } from "../src/ui-state.ts";

function withTheme(node: React.ReactNode, theme: Theme = DARK_THEME) {
	return <ThemeContext.Provider value={theme}>{node}</ThemeContext.Provider>;
}

function flat(frame: string | undefined): string {
	return (frame ?? "").replace(/\s+/g, " ");
}

const renderBanner = (columns: number, rows = 30, noticeRows = 0) =>
	render(
		withTheme(
			<WelcomeBanner
				columns={columns}
				rows={rows}
				noticeRows={noticeRows}
				version="9.9.9"
				cwd="/work/labunbun"
				modelName="anthropic/claude-sonnet-5"
			/>,
		),
	);

describe("the greeting's size threshold", () => {
	test("draws the mascot beside the lines when there is room for both", () => {
		expect(welcomeLayout(100, 30)).toBe("full");
		expect(welcomeLayout(44, 12)).toBe("full");
	});

	test("drops the mascot, not the lines, when the terminal is narrower or shorter", () => {
		expect(welcomeLayout(43, 30)).toBe("compact");
		expect(welcomeLayout(100, 11)).toBe("compact");
		expect(welcomeLayout(24, 8)).toBe("compact");
	});

	test("renders nothing when the terminal is too narrow or too short", () => {
		expect(welcomeLayout(23, 30)).toBe("hidden");
		expect(welcomeLayout(100, 7)).toBe("hidden");
	});
});

describe("fitPath", () => {
	test("leaves a path that fits alone", () => {
		expect(fitPath("/work/labunbun", 20)).toBe("/work/labunbun");
	});

	// The tail is the part that says where you are, so the cut is on the left.
	test("cuts a long path from the left", () => {
		expect(fitPath("/work/a/very/deep/checkout", 12)).toBe("…ep/checkout");
	});

	test("never asks for a negative width", () => {
		expect(fitPath("/work/labunbun", 0)).toBe("");
	});
});

describe("the first screen's orientation lines", () => {
	test("names the product, the version, the model and the workspace", () => {
		const { lastFrame, unmount } = renderBanner(100);
		const frame = flat(lastFrame());
		expect(frame).toContain("LaBunbun Code");
		expect(frame).toContain("v9.9.9");
		expect(frame).toContain("/work/labunbun");
		expect(frame).toContain("anthropic/claude-sonnet-5");
		unmount();
	});

	test("keeps the bun mascot beside the lines, with no border, slogan or tips column", () => {
		const { lastFrame, unmount } = renderBanner(100);
		const frame = lastFrame() ?? "";
		expect(frame).toContain(MASCOT[0].trim());
		expect(frame).not.toContain("╭");
		expect(frame).not.toContain("│");
		expect(frame).not.toContain("Welcome to");
		expect(frame).not.toContain("Tips for getting started");
		unmount();
	});

	test("drops the mascot on a narrow terminal but keeps the name, version and model", () => {
		const { lastFrame, unmount } = renderBanner(40);
		const frame = flat(lastFrame());
		expect(frame).toContain("LaBunbun Code");
		expect(frame).toContain("v9.9.9");
		expect(frame).toContain("anthropic/claude-sonnet-5");
		expect(lastFrame() ?? "").not.toContain("██");
		unmount();
	});

	test("spends the rows the startup notices take", () => {
		const wide = renderBanner(100, 30, 0);
		expect(wide.lastFrame() ?? "").toContain(MASCOT[0].trim());
		wide.unmount();

		// Two notices leave ten rows: enough for the lines, not for the mascot.
		const short = renderBanner(100, 12, 2);
		const frame = short.lastFrame() ?? "";
		expect(frame).toContain("LaBunbun Code");
		expect(frame).not.toContain("██");
		short.unmount();

		const tight = renderBanner(100, 10, 4);
		expect(flat(tight.lastFrame())).toBe("");
		tight.unmount();
	});

	test("renders nothing at all below its minimum", () => {
		const { lastFrame, unmount } = renderBanner(20, 30);
		expect(flat(lastFrame())).toBe("");
		unmount();
	});
});

describe("the folded startup notes", () => {
	// The summary is the whole of what the first screen says about them: the
	// subjects, once each, and where the sentences are.
	test("names each subject once and points at /doctor", () => {
		const summary = startupNotesSummary([
			{ label: "gamepad idle" },
			{ label: "skill not loaded" },
			{ label: "skill not loaded" },
		]);
		expect(summary).toBe("ℹ gamepad idle · skill not loaded · /doctor for details");
	});

	test("counts the subjects it cannot name", () => {
		const summary = startupNotesSummary([{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }]);
		expect(summary).toBe("ℹ a · b · c · +1 more · /doctor for details");
	});
});

describe("the REPL's first frame", () => {
	function setup(state: Partial<UiState> = {}) {
		const faux = fauxProvider([{ text: "n/a" }]);
		const session = new AgentSession({ model: FAUX_MODEL, deps: { streamFn: faux.streamFn } });
		const store = createStore<UiState>({ ...initialUiState(), ...state });
		const view = render(
			<REPL getSession={() => session} store={store} modelName="test" onExit={() => {}} version="9.9.9" />,
		);
		return { store, view, frame: () => flat(view.lastFrame()) };
	}

	test("shows the orientation lines before the first message", async () => {
		const h = setup();
		await new Promise((r) => setTimeout(r, 40));
		expect(h.frame()).toContain("LaBunbun Code");
		h.view.unmount();
	});

	test("stands aside once the transcript has a row", async () => {
		const h = setup({ entries: [{ kind: "user", text: "hello" }] });
		await new Promise((r) => setTimeout(r, 40));
		expect(h.frame()).not.toContain("LaBunbun Code");
		h.view.unmount();
	});

	// A real start puts a few notices in the transcript before the user has
	// typed anything: no controller, a skill that failed validation, a catalog
	// refresh. Treating those as a conversation hid the panel on the machines
	// where it matters most — the ones with something to report.
	test("keeps the greeting above startup info rows", async () => {
		const h = setup({
			entries: [
				{ kind: "info", text: 'Skill not loaded: skill "x" must match the directory name' },
				{ kind: "info", text: "Gamepad: no controller attached — looking again every few seconds" },
			],
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(h.frame()).toContain("LaBunbun Code");
		expect(h.frame()).toContain("no controller attached");
		h.view.unmount();
	});

	// The ambient notices — no controller, a skill that failed validation, a
	// catalog refresh — are one dim line under the greeting.
	test("folds the startup notes into one line under the greeting", async () => {
		const h = setup({
			startupNotes: [
				{ label: "gamepad idle", text: "Gamepad: no controller attached — looking again every few seconds" },
				{ label: "skill not loaded", text: 'Skill not loaded: skill "x" must match the directory name' },
				{ label: "catalog refreshed", text: "Model catalog refreshed: 1 added." },
			],
		});
		await new Promise((r) => setTimeout(r, 40));
		const frame = h.frame();
		expect(frame).toContain("gamepad idle");
		expect(frame).toContain("skill not loaded");
		expect(frame).toContain("catalog refreshed");
		expect(frame).toContain("/doctor for details");
		// The full sentences are `/doctor`'s, not the first screen's.
		expect(frame).not.toContain("no controller attached");
		expect(frame).not.toContain("Model catalog refreshed");
		h.view.unmount();
	});

	// The summary is part of the greeting, not a row of its own: once the
	// conversation starts the same facts belong to `/doctor`.
	test("the folded summary goes with the greeting", async () => {
		const h = setup({
			entries: [{ kind: "user", text: "hello" }],
			startupNotes: [{ label: "gamepad idle", text: "Gamepad: no controller attached" }],
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(h.frame()).not.toContain("gamepad idle");
		h.view.unmount();
	});

	// The banner is the one thing on screen not doing anything. A run in
	// flight, or any overlay, has the rows it needs.
	test("stands aside while a turn is running", async () => {
		const h = setup({ statusPhase: "thinking" });
		await new Promise((r) => setTimeout(r, 40));
		expect(h.frame()).not.toContain("LaBunbun Code");
		h.view.unmount();
	});
});
