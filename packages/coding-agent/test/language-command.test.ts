import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "@labunbun/agent";
import { FAUX_MODEL, fauxProvider } from "@labunbun/ai";
import { createStore, getLocale, initialUiState, setLocale, type UiState } from "@labunbun/tui";
import { type AppCommandContext, appCommandTable, handleAppCommand } from "../src/interactive.ts";

afterEach(() => {
	setLocale("en");
});

function makeCtx(home = mkdtempSync(join(tmpdir(), "lbb-language-"))) {
	const store = createStore<UiState>(initialUiState());
	const faux = fauxProvider([{ text: "n/a" }]);
	const session = new AgentSession({ model: FAUX_MODEL, deps: { streamFn: faux.streamFn } });
	const changes: string[] = [];
	const ctx = {
		getSession: () => session,
		handle: { store },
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
		setLanguage: (language: string) => {
			changes.push(language);
			ctx.settings.language = language;
			setLocale(language);
		},
		hotSwapSession: async () => {},
		switchModel: () => false,
	} as unknown as AppCommandContext;
	return { ctx, store, home, changes };
}

function infoTexts(store: { get: () => UiState }): string {
	return store
		.get()
		.entries.filter((entry) => entry.kind === "info")
		.map((entry) => (entry as { text: string }).text)
		.join("\n");
}

function savedSettings(home: string): Record<string, unknown> | null {
	try {
		return JSON.parse(readFileSync(join(home, ".labunbun", "settings.json"), "utf8"));
	} catch {
		return null;
	}
}

describe("/language command", () => {
	test("is listed in the app command table and keeps its command name English", () => {
		expect(appCommandTable().find(([name]) => name === "/language")?.[1]).toContain("[en|zh-CN]");
	});

	test("no argument reports the current language and the available choices", () => {
		const { ctx, store } = makeCtx();
		expect(handleAppCommand("/language", ctx)).toBe(true);
		const text = infoTexts(store);
		expect(text).toContain("Language: English (en)");
		expect(text).toContain("简体中文 (zh-CN)");
	});

	test("switching to Chinese updates the locale, message and settings file", () => {
		const { ctx, store, home, changes } = makeCtx();
		handleAppCommand("/language zh-CN", ctx);
		expect(getLocale()).toBe("zh-CN");
		expect(changes).toEqual(["zh-CN"]);
		expect(ctx.settings.language).toBe("zh-CN");
		expect(savedSettings(home)).toMatchObject({ language: "zh-CN" });
		expect(infoTexts(store)).toContain("当前语言：简体中文（zh-CN）");
	});

	test("aliases such as 中文 persist the canonical locale code", () => {
		const { ctx, home } = makeCtx();
		handleAppCommand("/language 中文", ctx);
		expect(getLocale()).toBe("zh-CN");
		expect(savedSettings(home)).toMatchObject({ language: "zh-CN" });
	});

	test("an unknown language leaves the locale and file alone", () => {
		const { ctx, store, home } = makeCtx();
		handleAppCommand("/language klingon", ctx);
		expect(getLocale()).toBe("en");
		expect(savedSettings(home)).toBeNull();
		expect(infoTexts(store)).toContain('Unknown language "klingon"');
	});

	test("an unwritable settings file still applies the locale and says it was not saved", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-language-"));
		mkdirSync(join(home, ".labunbun", "settings.json"), { recursive: true });
		const { ctx, store } = makeCtx(home);
		handleAppCommand("/language zh-CN", ctx);
		expect(getLocale()).toBe("zh-CN");
		expect(infoTexts(store)).toContain("未保存");
	});
});
