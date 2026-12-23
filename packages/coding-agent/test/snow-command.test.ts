/**
 * `/snow` — the holiday snowfall toggle and its settings write.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { createStore, initialUiState, type UiState } from "@labunbun/tui";
import { type AppCommandContext, appCommandTable, handleAppCommand } from "../src/interactive.ts";
import { writeUserSettingsPatch } from "../src/user-settings.ts";

function makeCtx(snow = false, home = mkdtempSync(join(tmpdir(), "lbb-snow-"))) {
	const store = createStore<UiState>({ ...initialUiState(false, false, "", snow) });
	const faux = fauxProvider([{ text: "n/a" }]);
	const session = new AgentSession({ model: FAUX_MODEL, deps: { streamFn: faux.streamFn } });
	const ctx = {
		getSession: () => session,
		handle: {
			store,
			setSnow: (on: boolean) => store.set((s) => (s.snow === on ? s : { ...s, snow: on })),
		},
		home,
		cwd: process.cwd(),
		settings: {},
		loadedSettings: { settings: {}, sources: {}, perSource: {}, ignoredKeys: [] },
		costTracker: { state: { totalCostUSD: 0, totalDurationMs: 0, modelsUsage: {} } },
		baseRules: [],
		sessionRules: [],
		commands: [],
		compaction: () => ({}),
		mcpConnections: [],
		mcpConfig: {},
		pendingMcpApprovals: [],
		sessionStore: () => undefined,
		theme: { theme: { name: "dark" }, available: ["dark"], problems: [] },
		hotSwapSession: async () => {},
		switchModel: () => false,
	} as unknown as AppCommandContext;
	return { ctx, store, home };
}

function infoTexts(store: { get: () => UiState }): string {
	return store
		.get()
		.entries.filter((e) => e.kind === "info")
		.map((e) => (e as { text: string }).text)
		.join("\n");
}

function savedSettings(home: string): Record<string, unknown> | null {
	try {
		return JSON.parse(readFileSync(join(home, ".labunbun", "settings.json"), "utf8"));
	} catch {
		return null;
	}
}

describe("/snow command", () => {
	test("is listed in the app command table", () => {
		expect(appCommandTable().find(([name]) => name === "/snow")?.[1]).toContain("on|off");
	});

	test("no argument toggles, and the store follows immediately", () => {
		const { ctx, store } = makeCtx();
		expect(handleAppCommand("/snow", ctx)).toBe(true);
		expect(store.get().snow).toBe(true);
		expect(infoTexts(store)).toContain("Snow on");

		handleAppCommand("/snow", ctx);
		expect(store.get().snow).toBe(false);
		expect(infoTexts(store)).toContain("Snow off");
	});

	test("on and off are absolute, not toggles", () => {
		const { ctx, store } = makeCtx();
		handleAppCommand("/snow on", ctx);
		handleAppCommand("/snow on", ctx);
		expect(store.get().snow).toBe(true);
		handleAppCommand("/snow off", ctx);
		handleAppCommand("/snow off", ctx);
		expect(store.get().snow).toBe(false);
	});

	test("the choice is written to the user's settings, merged with what was there", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-snow-"));
		const { ctx, store } = makeCtx(false, home);
		writeUserSettingsPatch({ theme: "christmas" }, home);
		handleAppCommand("/snow on", ctx);

		expect(savedSettings(home)).toEqual({ theme: "christmas", snow: true });
		expect(store.get().snow).toBe(true);
		expect(ctx.settings.snow).toBe(true);
	});

	test("a nonsense argument changes nothing and says the usage", () => {
		const { ctx, store } = makeCtx();
		expect(handleAppCommand("/snow sideways", ctx)).toBe(true);
		expect(store.get().snow).toBe(false);
		expect(infoTexts(store)).toContain("Usage: /snow [on|off]");
	});

	test("an unwritable settings file still applies the effect, and says so", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-snow-"));
		mkdirSync(join(home, ".labunbun", "settings.json"), { recursive: true });
		const { ctx, store } = makeCtx(false, home);
		handleAppCommand("/snow on", ctx);
		expect(store.get().snow).toBe(true);
		expect(infoTexts(store)).toContain("not saved");
	});
});
