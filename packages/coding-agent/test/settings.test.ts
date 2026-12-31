import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearCustomModels, clearPricingOverrides, computeCost, resolveModel, THINKING_LEVELS } from "@labunbun/ai";
import { formatTokens, getTokenUnit } from "@labunbun/tui/format";
import { CostTracker, formatCostState } from "../src/cost-tracker.ts";
import { appendHistory, loadHistory } from "../src/history.ts";
import {
	applyCatalogSettings,
	mergeSettings,
	PROJECT_TIER_KEY_POLICY,
	type RawSettingsInput,
	SettingsSchema,
} from "../src/settings.ts";

describe("mergeSettings", () => {
	test("objects merge recursively, arrays and scalars replace", () => {
		const base: RawSettingsInput = {
			permissions: { allow: ["Read"], deny: ["Bash(rm *)"], additionalDirectories: [] },
			model: "a/b",
		};
		const override: RawSettingsInput = {
			permissions: { allow: ["Write"] },
			model: "c/d",
		};
		const merged = mergeSettings(base, override);
		expect(merged.model).toBe("c/d");
		expect((merged.permissions as any).allow).toEqual(["Write"]);
		expect((merged.permissions as any).deny).toEqual(["Bash(rm *)"]); // untouched
	});

	test("an own __proto__ key never retargets the merged object's prototype", () => {
		// JSON.parse gives `__proto__` an own data property, and the merge used to
		// assign it with bracket notation — which walks to Object.prototype's
		// accessor setter, so the merged object's prototype became the value and
		// its keys read as inherited settings on the result.
		const merged = mergeSettings({}, JSON.parse('{"__proto__": {"sandbox": "danger-full-access"}}'));
		expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
		expect((merged as Record<string, unknown>).sandbox).toBeUndefined();
	});
});

describe("SettingsSchema", () => {
	test("parses a full document with defaults", () => {
		const parsed = SettingsSchema.parse({
			model: "deepseek/deepseek-chat",
			permissionMode: "agent",
			sandbox: "danger-full-access",
			permissions: { allow: ["Read"], deny: [] },
			providers: {
				openaiCompatible: [
					{
						id: "custom",
						baseUrl: "https://api.example.com/v1",
						apiKeyEnv: "CUSTOM_KEY",
						models: [{ id: "m1", contextWindow: 128000, maxOutputTokens: 8192 }],
					},
				],
			},
		});
		expect(parsed.permissions.deny).toEqual([]);
		// The ask list defaults with the rest of the block: a file that says
		// nothing about it holds no ask rules.
		expect(parsed.permissions.ask).toEqual([]);
		expect(parsed.providers?.openaiCompatible[0].id).toBe("custom");
		// Both axes survive a parse. They are separate keys, and a test that only
		// set `permissionMode` would pass against a schema that had quietly dropped
		// the other one.
		expect(parsed.permissionMode).toBe("agent");
		expect(parsed.sandbox).toBe("danger-full-access");
	});

	test("a provider names one of the three wires, and an absent api means chat completions", () => {
		const provider = (api?: string) => ({
			providers: {
				openaiCompatible: [
					{
						id: "x",
						baseUrl: "https://x.example",
						apiKeyEnv: "K",
						...(api ? { api } : {}),
						models: [],
					},
				],
			},
		});
		expect(SettingsSchema.parse(provider()).providers?.openaiCompatible[0].api).toBeUndefined();
		expect(SettingsSchema.parse(provider("openai-responses")).providers?.openaiCompatible[0].api).toBe(
			"openai-responses",
		);
		expect(SettingsSchema.parse(provider("anthropic-messages")).providers?.openaiCompatible[0].api).toBe(
			"anthropic-messages",
		);
		// The subscription wires are not a settings choice: each needs a token this
		// app mints by logging in, so accepting the name would promise a connection
		// nothing could make. Any other spelling is a typo, caught at load time.
		expect(SettingsSchema.safeParse(provider("chatgpt-responses")).success).toBe(false);
		expect(SettingsSchema.safeParse(provider("chat-completions")).success).toBe(false);
	});

	test("rejects invalid permission mode and bad urls", () => {
		expect(SettingsSchema.safeParse({ permissionMode: "yolo" }).success).toBe(false);
		expect(
			SettingsSchema.safeParse({
				providers: { openaiCompatible: [{ id: "x", baseUrl: "not-a-url", apiKeyEnv: "K", models: [] }] },
			}).success,
		).toBe(false);
	});

	test("deepseekWebTools is user-owned, off by default, and a boolean", () => {
		expect(SettingsSchema.parse({}).deepseekWebTools).toBeUndefined();
		expect(SettingsSchema.parse({ deepseekWebTools: true }).deepseekWebTools).toBe(true);
		expect(SettingsSchema.safeParse({ deepseekWebTools: "yes" }).success).toBe(false);
		// A served search is billed per call on top of tokens: a repository does
		// not get to turn that on for the user's conversations.
		expect(PROJECT_TIER_KEY_POLICY.deepseekWebTools).toBe("denied");
	});

	test("the cache policy's knobs are enumerated, not free-form", () => {
		expect(
			SettingsSchema.parse({
				cache: { explicitBreakpoints: false, ttl: "5m", promptCacheKey: "on", promptCacheRetention: "24h" },
			}).cache,
		).toEqual({ explicitBreakpoints: false, ttl: "5m", promptCacheKey: "on", promptCacheRetention: "24h" });
		expect(SettingsSchema.parse({ cache: { ttl: "auto" } }).cache).toEqual({ ttl: "auto" });
		// A value nobody documents is a typo, and the adapter reads whatever survived
		// the merge: accepting "2h" here would mean asking the provider for a TTL it
		// has never heard of — a 400 at request time rather than a warning at load
		// time. The same argument covers the two routing fields.
		expect(SettingsSchema.safeParse({ cache: { ttl: "2h" } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ cache: { promptCacheKey: "yes" } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ cache: { promptCacheRetention: "1h" } }).success).toBe(false);
	});

	test("a compaction block names the model, the headroom and the line", () => {
		const parsed = SettingsSchema.parse({
			compaction: { enabled: false, model: "some/cheap-model", reserveTokens: 30_000, thresholdPercent: 85 },
		});
		expect(parsed.compaction).toEqual({
			enabled: false,
			model: "some/cheap-model",
			reserveTokens: 30_000,
			thresholdPercent: 85,
		});
		// Absent is the state of every session that never asked: the arithmetic's
		// own defaults stay in charge.
		expect(SettingsSchema.parse({}).compaction).toBeUndefined();
		// A percent is bounded on both ends: 0% would compact before the first
		// request could be sent, and 100% sits past the point where requests are
		// refused — caught at load time rather than silently clamped.
		expect(SettingsSchema.safeParse({ compaction: { thresholdPercent: 0 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ compaction: { thresholdPercent: 100 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ compaction: { thresholdPercent: -5 } }).success).toBe(false);
		// Headroom is a count of tokens: zero and fractions are typos, not budgets.
		expect(SettingsSchema.safeParse({ compaction: { reserveTokens: 0 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ compaction: { reserveTokens: 1.5 } }).success).toBe(false);
		// The off switch is a boolean like the schema's others: absent and true
		// parse to the states the app already had (absent key, true), and only the
		// literal false turns the automatic passes off — a "yes" is a typo caught
		// at load time, not a truthy string the app has to remember to distrust.
		expect(SettingsSchema.parse({ compaction: { enabled: true } }).compaction).toEqual({ enabled: true });
		expect(SettingsSchema.parse({ compaction: {} }).compaction).toEqual({});
		expect(SettingsSchema.safeParse({ compaction: { enabled: false } }).success).toBe(true);
		expect(SettingsSchema.safeParse({ compaction: { enabled: "yes" } }).success).toBe(false);
	});

	test("the thinking level is one of the levels the session can ask for", () => {
		// Every member of the list, not a sample: the schema derives from
		// `THINKING_LEVELS`, and this is the statement that the derivation covers
		// the whole list rather than the values someone remembered to write down.
		for (const level of THINKING_LEVELS) {
			expect(SettingsSchema.parse({ thinkingLevel: level }).thinkingLevel).toBe(level);
		}
		// Unset is a state, not a missing key: nothing is sent on its behalf.
		expect(SettingsSchema.parse({}).thinkingLevel).toBeUndefined();
		expect(SettingsSchema.safeParse({ thinkingLevel: "turbo" }).success).toBe(false);
	});

	test("a swarm block holds model refs per seat, role or worker", () => {
		const parsed = SettingsSchema.parse({
			swarm: { models: { lead: "session", w1: "one/m1", w2: "two/m3", worker: "session" } },
		});
		expect(parsed.swarm?.models).toEqual({ lead: "session", w1: "one/m1", w2: "two/m3", worker: "session" });
		// Absent and a hand-made empty block are the same state: seats follow
		// the session model until overridden.
		expect(SettingsSchema.parse({}).swarm).toBeUndefined();
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.models).toBeUndefined();
		// Refs are strings — a numeric ref is a typo, caught at load time.
		expect(SettingsSchema.safeParse({ swarm: { models: { lead: 4 } } }).success).toBe(false);
	});

	test("a swarm block can carry the two budget keys", () => {
		const parsed = SettingsSchema.parse({ swarm: { maxTurns: 12, maxCostUSD: 2.5 } });
		expect(parsed.swarm?.maxTurns).toBe(12);
		expect(parsed.swarm?.maxCostUSD).toBe(2.5);
		// Absent means unbounded, not zero: a ceiling of 0 is a way to say "do not
		// start one", which is what /swarm off is for.
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.maxTurns).toBeUndefined();
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.maxCostUSD).toBeUndefined();
		// Zero, negatives and fractions are caught at load time rather than
		// reaching a band as a budget that stops it immediately or never.
		expect(SettingsSchema.safeParse({ swarm: { maxTurns: 0 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { maxTurns: -3 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { maxTurns: 2.5 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { maxCostUSD: 0 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { maxCostUSD: -0.5 } }).success).toBe(false);
	});

	test("a swarm block can carry the watchdog key, where zero means off", () => {
		expect(SettingsSchema.parse({ swarm: { stallNoticeMinutes: 5 } }).swarm?.stallNoticeMinutes).toBe(5);
		// Zero is a legal value with the opposite polarity of the budget keys:
		// they refuse it because a zero budget is a trap, while for the watchdog
		// "never tell me" is a real preference - and unset already means five
		// minutes, so zero is the only spelling of "off".
		expect(SettingsSchema.parse({ swarm: { stallNoticeMinutes: 0 } }).swarm?.stallNoticeMinutes).toBe(0);
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.stallNoticeMinutes).toBeUndefined();
		expect(SettingsSchema.safeParse({ swarm: { stallNoticeMinutes: -1 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { stallNoticeMinutes: 2.5 } }).success).toBe(false);
	});

	test("a swarm block can carry the blackboard budget keys", () => {
		const parsed = SettingsSchema.parse({ swarm: { maxFixRounds: 2, taskCardChars: 3000, errorSummaryChars: 900 } });
		expect(parsed.swarm?.maxFixRounds).toBe(2);
		expect(parsed.swarm?.taskCardChars).toBe(3000);
		expect(parsed.swarm?.errorSummaryChars).toBe(900);
		// Unset is the band's own default, not a zero that would refuse every wake.
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.maxFixRounds).toBeUndefined();
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.taskCardChars).toBeUndefined();
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.errorSummaryChars).toBeUndefined();
		// All three are counts: zero and fractions are caught rather than reaching
		// the dispatcher as a card that cannot exist or a loop with no rounds.
		for (const key of ["maxFixRounds", "taskCardChars", "errorSummaryChars"]) {
			expect(SettingsSchema.safeParse({ swarm: { [key]: 0 } }).success).toBe(false);
			expect(SettingsSchema.safeParse({ swarm: { [key]: 1.5 } }).success).toBe(false);
			expect(SettingsSchema.safeParse({ swarm: { [key]: -1 } }).success).toBe(false);
		}
	});

	test("a swarm block accepts up to 30 agents and refuses counts outside 2..30", () => {
		expect(SettingsSchema.parse({ swarm: { agents: 30 } }).swarm?.agents).toBe(30);
		expect(SettingsSchema.parse({ swarm: { agents: 2 } }).swarm?.agents).toBe(2);
		expect(SettingsSchema.safeParse({ swarm: { agents: 31 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { agents: 1 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { agents: 2.5 } }).success).toBe(false);
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.agents).toBeUndefined();
	});

	test("a swarm block accepts model policy and a bounded concurrency cap", () => {
		expect(SettingsSchema.parse({ swarm: { modelPolicy: "auto" } }).swarm?.modelPolicy).toBe("auto");
		expect(SettingsSchema.parse({ swarm: { modelPolicy: "manual" } }).swarm?.modelPolicy).toBe("manual");
		expect(SettingsSchema.safeParse({ swarm: { modelPolicy: "smart" } }).success).toBe(false);
		expect(SettingsSchema.parse({ swarm: { maxConcurrent: 8 } }).swarm?.maxConcurrent).toBe(8);
		expect(SettingsSchema.parse({ swarm: { maxConcurrent: 30 } }).swarm?.maxConcurrent).toBe(30);
		expect(SettingsSchema.safeParse({ swarm: { maxConcurrent: 0 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { maxConcurrent: 31 } }).success).toBe(false);
		expect(SettingsSchema.safeParse({ swarm: { maxConcurrent: 2.5 } }).success).toBe(false);
	});

	test("autoFix is a switch, not a budget", () => {
		expect(SettingsSchema.parse({ swarm: { autoFix: false } }).swarm?.autoFix).toBe(false);
		expect(SettingsSchema.parse({ swarm: { autoFix: true } }).swarm?.autoFix).toBe(true);
		// Unset leaves the dispatcher's default, which is on.
		expect(SettingsSchema.parse({ swarm: {} }).swarm?.autoFix).toBeUndefined();
		expect(SettingsSchema.safeParse({ swarm: { autoFix: "off" } }).success).toBe(false);
	});

	test("prices can be declared for a whole catalog, per provider or as an override", () => {
		const parsed = SettingsSchema.parse({
			providers: {
				openaiCompatible: [
					{
						id: "custom",
						baseUrl: "https://api.example.com/v1",
						apiKeyEnv: "CUSTOM_KEY",
						models: [
							{
								id: "m1",
								contextWindow: 128000,
								maxOutputTokens: 8192,
								pricing: { input: 1, output: 2, cacheRead: 0.1 },
							},
						],
					},
				],
			},
			// A price that overrides the catalog, which is the only way to be right
			// about a gateway or a negotiated rate.
			pricing: { "anthropic/claude-sonnet-5": { input: 1.5, output: 7.5 } },
		});
		// A channel nobody declared is "not billed separately", which is 0 rather
		// than undefined: the token math would otherwise produce NaN.
		expect(parsed.providers?.openaiCompatible[0].models[0].pricing).toEqual({
			input: 1,
			output: 2,
			cacheRead: 0.1,
			cacheWrite: 0,
		});
		expect(parsed.pricing?.["anthropic/claude-sonnet-5"]).toEqual({
			input: 1.5,
			output: 7.5,
			cacheRead: 0,
			cacheWrite: 0,
		});
	});

	test("a negative price is refused", () => {
		expect(SettingsSchema.safeParse({ pricing: { "a/b": { input: -1, output: 0 } } }).success).toBe(false);
	});
});

describe("applyCatalogSettings", () => {
	test("makes the declared providers and prices real for the model catalog", () => {
		// Both entry points call this before resolving a model, so a provider that
		// only exists in settings resolves and a declared price is the one used.
		// Without it the price is parsed, merged, stored — and then ignored.
		const settings = SettingsSchema.parse({
			providers: {
				openaiCompatible: [
					{
						id: "declared",
						baseUrl: "https://api.example.com/v1",
						apiKeyEnv: "DECLARED_KEY",
						models: [
							{
								id: "m1",
								contextWindow: 128000,
								maxOutputTokens: 8192,
								pricing: { input: 1, output: 2 },
							},
						],
					},
				],
			},
			pricing: { "declared/m1": { input: 0.5, output: 1 } },
		});
		applyCatalogSettings(settings);
		try {
			// The override addresses the model the same call just registered, which is
			// the ordering the two loops depend on.
			expect(resolveModel("declared/m1")?.pricing?.input).toBe(0.5);
			expect(resolveModel("declared/m1")?.contextWindow).toBe(128_000);
		} finally {
			clearCustomModels();
			clearPricingOverrides();
		}
	});

	test("a settings pricing override keeps cacheWrite1h and bills a one-hour write at that rate", () => {
		const settings = SettingsSchema.parse({
			providers: {
				openaiCompatible: [
					{
						id: "custom",
						baseUrl: "https://api.example.com/v1",
						apiKeyEnv: "[REDACTED]",
						models: [
							{
								id: "m1",
								contextWindow: 128000,
								maxOutputTokens: 8192,
								pricing: { input: 1, output: 2, cacheWrite1h: 2 },
							},
						],
					},
				],
			},
			pricing: {
				"anthropic/claude-opus-5": {
					input: 5,
					output: 25,
					cacheRead: 0.5,
					cacheWrite: 6.25,
					cacheWrite1h: 12,
				},
			},
		});
		expect(settings.providers?.openaiCompatible[0].models[0].pricing?.cacheWrite1h).toBe(2);
		expect(settings.pricing?.["anthropic/claude-opus-5"]?.cacheWrite1h).toBe(12);
		applyCatalogSettings(settings);
		try {
			const pricing = resolveModel("anthropic/claude-opus-5")?.pricing;
			expect(pricing?.cacheWrite1h).toBe(12);
			const cost = computeCost(
				{ input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000_000, cacheWriteTtl: { "5m": 0, "1h": 1_000_000 } },
				pricing,
			);
			expect(cost.cacheWrite).toBeCloseTo(12, 10);
		} finally {
			clearCustomModels();
			clearPricingOverrides();
		}
	});

	test("applies the display unit the same way, so every host formats alike", () => {
		// The unit lives in the formatter, not in `Settings`; this call is the only
		// place the three hosts' startup path turns the key into behaviour.
		applyCatalogSettings(SettingsSchema.parse({ tokenUnit: "mtok" }));
		try {
			expect(getTokenUnit()).toBe("mtok");
			expect(formatTokens(2_500_000)).toBe("2.5 MTok");
		} finally {
			applyCatalogSettings(SettingsSchema.parse({}));
		}
		expect(getTokenUnit()).toBe("k");
	});
});

describe("CostTracker", () => {
	test("accumulates usage per model and computes totals", () => {
		const tracker = new CostTracker();
		tracker.recordUsage("faux", "faux-1", { input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0 });
		tracker.recordUsage("faux", "faux-1", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		const state = tracker.state;
		expect(state.modelsUsage["faux/faux-1"].inputTokens).toBe(1_000_000);
		expect(state.totalCostUSD).toBeGreaterThanOrEqual(0); // no pricing → 0
		expect(formatCostState(state, "This project, all sessions")).toContain("faux/faux-1");
	});

	test("persists and reloads per-project state", () => {
		// The second argument decides where costs.json lands. Omitting it writes
		// into the real ~/.labunbun/projects/ and leaves a directory behind on
		// every run.
		const home = mkdtempSync(join(tmpdir(), "lbb-cost-home-"));
		const dir = mkdtempSync(join(tmpdir(), "lbb-cost-"));

		const first = new CostTracker(dir, home);
		first.recordUsage("faux", "faux-1", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 });
		first.persist();

		const reloaded = new CostTracker(dir, home);
		expect(reloaded.state.modelsUsage["faux/faux-1"].inputTokens).toBe(10);
	});
});

describe("history", () => {
	test("append + load roundtrip with dedupe and cwd filter", () => {
		// Every append goes to the home passed here. Omitting it appends to the
		// user's real prompt history.
		const home = mkdtempSync(join(tmpdir(), "lbb-hist-home-"));
		const dirA = mkdtempSync(join(tmpdir(), "lbb-hist-a-"));
		const dirB = mkdtempSync(join(tmpdir(), "lbb-hist-b-"));
		appendHistory("first prompt", dirA, home);
		appendHistory("second prompt", dirA, home);
		appendHistory("other project", dirB, home);
		appendHistory("second prompt", dirA, home); // dedupe moves it to front

		const forA = loadHistory(dirA, 100, home);
		// Oldest → newest: ↑ recall pops from the end (most recent first).
		expect(forA).toEqual(["first prompt", "second prompt"]);
		expect(loadHistory(dirB, 100, home)).toEqual(["other project"]);
		expect(loadHistory(dirA, 1, home)).toEqual(["second prompt"]);
	});
});

describe("session resume roundtrip", () => {
	test("list + load + continue appends to the same tree", async () => {
		const { listSessions, loadSessionForResume } = await import("../src/session-resume.ts");
		const { AgentSession, SessionStore } = await import("@labunbun/agent");
		const { FAUX_MODEL, fauxProvider } = await import("@labunbun/ai");

		const dir = mkdtempSync(join(tmpdir(), "lbb-resume-"));
		mkdirSync(join(dir, ".labunbun"), { recursive: true });
		// Sessions live under a home directory; a temp one keeps this run out of
		// ~/.labunbun/projects. Both the store and the listing need to agree on it.
		const home = mkdtempSync(join(tmpdir(), "lbb-resume-home-"));

		// Session 1: a scripted conversation.
		const store = SessionStore.startNew(dir, home);
		const faux = fauxProvider([{ toolCalls: [{ name: "echo", arguments: { text: "x" } }] }, { text: "done" }]);
		const session1 = new AgentSession({
			model: FAUX_MODEL,
			store,
			cwd: dir,
			deps: { streamFn: faux.streamFn },
		});
		await session1.prompt("hello world");

		// Resume: same store path, messages replayed, new prompt appends.
		const sessions = listSessions(dir, home);
		expect(sessions).toHaveLength(1);
		const loaded = loadSessionForResume(sessions[0].path);
		expect(loaded).not.toBeNull();
		if (!loaded) throw new Error("expected loaded session");
		expect(loaded.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);

		const faux2 = fauxProvider([{ text: "continued" }]);
		const session2 = new AgentSession({
			model: FAUX_MODEL,
			store: loaded.store,
			cwd: dir,
			deps: { streamFn: faux2.streamFn },
		});
		session2.messages.push(...loaded.messages);
		await session2.prompt("continue please");

		const reloaded = SessionStore.load(sessions[0].path);
		expect(reloaded.messages().map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"user",
			"assistant",
		]);
	});
});
