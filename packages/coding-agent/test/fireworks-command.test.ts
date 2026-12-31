import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { createStore, initialUiState, type UiState } from "@labunbun/tui";
import { type AppCommandContext, appCommandTable, handleAppCommand } from "../src/interactive.ts";
import { writeUserSettingsPatch } from "../src/user-settings.ts";

function makeCtx(fireworks = false, home = mkdtempSync(join(tmpdir(), "lbb-fireworks-"))) {
	const store = createStore<UiState>({ ...initialUiState(false, false, "", false, fireworks) });
	const faux = fauxProvider([{ text: "n/a" }]);
	const session = new AgentSession({ model: FAUX_MODEL, deps: { streamFn: faux.streamFn } });
	const ctx = {
		getSession: () => session,
		handle: {
			store,
			setFireworks: (on: boolean) => store.set((s) => (s.fireworks === on ? s : { ...s, fireworks: on })),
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

describe("/fireworks command", () => {
	test("is listed in the app command table", () => {
		expect(appCommandTable().find(([name]) => name === "/fireworks")?.[1]).toContain("on|off");
	});

	test("no argument toggles, and the store follows immediately", () => {
		const { ctx, store } = makeCtx();
		expect(handleAppCommand("/fireworks", ctx)).toBe(true);
		expect(store.get().fireworks).toBe(true);
		expect(infoTexts(store)).toContain("Fireworks on");

		handleAppCommand("/fireworks", ctx);
		expect(store.get().fireworks).toBe(false);
		expect(infoTexts(store)).toContain("Fireworks off");
	});

	test("on and off are absolute, and the choice persists", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-fireworks-"));
		const { ctx, store } = makeCtx(false, home);
		writeUserSettingsPatch({ theme: "2027元旦" }, home);
		handleAppCommand("/fireworks on", ctx);
		handleAppCommand("/fireworks on", ctx);
		expect(store.get().fireworks).toBe(true);
		expect(savedSettings(home)).toEqual({ theme: "2027元旦", fireworks: true });
		handleAppCommand("/fireworks off", ctx);
		expect(store.get().fireworks).toBe(false);
		expect(ctx.settings.fireworks).toBe(false);
	});

	test("a nonsense argument changes nothing and says the usage", () => {
		const { ctx, store } = makeCtx();
		expect(handleAppCommand("/fireworks sideways", ctx)).toBe(true);
		expect(store.get().fireworks).toBe(false);
		expect(infoTexts(store)).toContain("Usage: /fireworks [on|off]");
	});

	test("an unwritable settings file still applies the effect, and says so", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-fireworks-"));
		mkdirSync(join(home, ".labunbun", "settings.json"), { recursive: true });
		const { ctx, store } = makeCtx(false, home);
		handleAppCommand("/fireworks on", ctx);
		expect(store.get().fireworks).toBe(true);
		expect(infoTexts(store)).toContain("not saved");
	});
});
