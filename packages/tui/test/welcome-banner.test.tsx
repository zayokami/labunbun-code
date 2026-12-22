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
import { StartupNotesLine, startupNotesSummary } from "../src/components/StartupNotes.tsx";
import { fitPath, MASCOT, WELCOME_TIPS, WelcomeBanner, welcomeLayout } from "../src/components/WelcomeBanner.tsx";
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
	test("adds the quick references beside the mascot and lines on a wide terminal", () => {
		expect(welcomeLayout(100, 30)).toBe("wide");
		expect(welcomeLayout(88, 12)).toBe("wide");
	});

	test("draws the mascot beside the lines when there is room for both, without the tips", () => {
		expect(welcomeLayout(87, 30)).toBe("full");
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

	test("keeps the bun mascot beside the lines, with no border or slogan", () => {
		const { lastFrame, unmount } = renderBanner(100);
		const frame = lastFrame() ?? "";
		expect(frame).toContain(MASCOT[0].trim());
		expect(frame).not.toContain("╭");
		expect(frame).not.toContain("│");
		expect(frame).not.toContain("Welcome to");
		expect(frame).not.toContain("Tips for getting started");
		unmount();
	});

	test("adds the four quick references on a wide terminal, with no heading or rule", () => {
		const { lastFrame, unmount } = renderBanner(100);
		const frame = flat(lastFrame());
		for (const [key, description] of WELCOME_TIPS) {
			expect(frame).toContain(key);
			expect(frame).toContain(description);
		}
		expect(lastFrame() ?? "").not.toContain("│");
		unmount();
	});

	test("drops the quick references before the mascot when the terminal is narrower", () => {
		const full = flat(renderBanner(70).lastFrame());
		expect(full).toContain("LaBunbun Code");
		expect(full).not.toContain("/beetle");
		expect(full).not.toContain("four-agent band");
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
	// subjects, once each, in front of a plain diamond and pointing at /doctor.
	test("names each subject once and points at /doctor, with a monospace diamond", () => {
		const summary = startupNotesSummary([
			{ label: "skill skipped" },
			{ label: "skill skipped" },
			{ label: "workflow skipped" },
		]);
		expect(summary).toBe("◇ skill skipped · workflow skipped · /doctor for details");
	});

	test("counts the subjects it cannot name", () => {
		const summary = startupNotesSummary([{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }]);
		expect(summary).toBe("◇ a · b · c · +1 more · /doctor for details");
	});

	test("stays silent when every note is a quiet condition", () => {
		const quiet = [
			{ label: "gamepad idle", text: "Gamepad: no controller attached — looking again every few seconds" },
			{ label: "catalog refreshed", text: "Model catalog refreshed: 1 added." },
		];
		expect(startupNotesSummary(quiet)).toBe("");
		const view = render(withTheme(<StartupNotesLine notes={quiet} />));
		expect(flat(view.lastFrame())).toBe("");
		view.unmount();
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

	// The lines that need action fold into one dim line under the greeting;
	// quiet conditions stay in `/doctor` and do not take the first screen.
	test("folds real startup problems into one line and leaves quiet notes to /doctor", async () => {
		const h = setup({
			startupNotes: [
				{ label: "skill skipped", text: 'Skill skipped: skill "x" must match the directory name' },
				{ label: "gamepad idle", text: "Gamepad: no controller attached — looking again every few seconds" },
				{ label: "catalog refreshed", text: "Model catalog refreshed: 1 added." },
			],
		});
		await new Promise((r) => setTimeout(r, 40));
		const frame = h.frame();
		expect(frame).toContain("◇ skill skipped");
		expect(frame).toContain("/doctor for details");
		expect(frame).not.toContain("gamepad idle");
		expect(frame).not.toContain("catalog refreshed");
		// The full sentences are `/doctor`'s, not the first screen's.
		expect(frame).not.toContain("no controller attached");
		expect(frame).not.toContain("Model catalog refreshed");
		h.view.unmount();
	});

	test("shows no notes line at all when every startup note is quiet", async () => {
		const h = setup({
			startupNotes: [
				{ label: "gamepad idle", text: "Gamepad: no controller attached — looking again every few seconds" },
				{ label: "catalog refreshed", text: "Model catalog refreshed: 1 added." },
			],
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(h.frame()).not.toContain("◇");
		expect(h.frame()).not.toContain("gamepad idle");
		h.view.unmount();
	});

	// The summary is part of the greeting, not a row of its own: once the
	// conversation starts the same facts belong to `/doctor`.
	test("the folded summary goes with the greeting", async () => {
		const h = setup({
			entries: [{ kind: "user", text: "hello" }],
			startupNotes: [{ label: "skill skipped", text: 'Skill skipped: skill "x"' }],
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(h.frame()).not.toContain("skill skipped");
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
