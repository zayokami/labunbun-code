import { afterEach, describe, expect, test } from "bun:test";
import {
	apiKeyEnvNames,
	applyBaseUrlOverrides,
	baseUrlEnvVar,
	clearCustomModels,
	registerOpenAICompatibleProvider,
	resolveApiKey,
	resolveModel,
} from "../src/index.ts";

const TOUCHED = [
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"DEEPSEEK_BASE_URL",
	"ACME_AI_BASE_URL",
	"KIMI_API_KEY",
	"MOONSHOT_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"ARK_API_KEY",
	"VOLCENGINE_API_KEY",
	"SILICONFLOW_API_KEY",
	"SILICONFLOW_CN_API_KEY",
];
const saved = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
	if (!saved.has(name)) saved.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

afterEach(() => {
	for (const name of TOUCHED) {
		if (!saved.has(name)) continue;
		const original = saved.get(name);
		if (original === undefined) delete process.env[name];
		else process.env[name] = original;
	}
	saved.clear();
	// `registerOpenAICompatibleProvider` writes to module-level state, and this
	// file registers one under `describe("custom providers")`. Restoring the
	// environment above is not the same thing: the `acme-ai` provider and its
	// `ACME_API_KEY` stayed in the registry for every test file Bun ran after this
	// one in the same process. It surfaced as `discovery.test.ts`'s registry
	// coverage guard naming a variable no provider ships — a red that is about
	// this file's leftovers, landing on whichever file happened to run next.
	clearCustomModels();
});

describe("baseUrlEnvVar", () => {
	test.each([
		["anthropic", "ANTHROPIC_BASE_URL"],
		["deepseek", "DEEPSEEK_BASE_URL"],
		// Provider ids are free-form, so anything not allowed in an env var name
		// becomes an underscore rather than producing an unreadable variable.
		["acme-ai", "ACME_AI_BASE_URL"],
		["acme.ai/v2", "ACME_AI_V2_BASE_URL"],
	])("%s → %s", (provider, expected) => {
		expect(baseUrlEnvVar(provider)).toBe(expected);
	});
});

describe("applyBaseUrlOverrides", () => {
	test("an override redirects the model, and absence leaves it alone", () => {
		const model = resolveModel("anthropic/claude-sonnet-5");
		if (!model) throw new Error("expected the built-in model to resolve");
		const builtIn = model.baseUrl;

		setEnv("ANTHROPIC_BASE_URL", undefined);
		expect(applyBaseUrlOverrides(model).baseUrl).toBe(builtIn);

		setEnv("ANTHROPIC_BASE_URL", "https://gateway.example/v1");
		expect(applyBaseUrlOverrides(model).baseUrl).toBe("https://gateway.example/v1");
		// resolveModel applies it too, which is what the providers actually read.
		expect(resolveModel("anthropic/claude-sonnet-5")?.baseUrl).toBe("https://gateway.example/v1");
		expect(resolveModel("claude-sonnet-5")?.baseUrl).toBe("https://gateway.example/v1");
	});

	test("a blank or whitespace override is ignored", () => {
		const model = resolveModel("anthropic/claude-sonnet-5");
		if (!model) throw new Error("expected the built-in model to resolve");
		for (const blank of ["", "   "]) {
			setEnv("ANTHROPIC_BASE_URL", blank);
			expect(applyBaseUrlOverrides(model).baseUrl).toBe(model.baseUrl);
		}
	});

	test("the override is per provider", () => {
		setEnv("ANTHROPIC_BASE_URL", "https://only-anthropic.example");
		expect(resolveModel("deepseek/deepseek-flash")?.baseUrl).not.toBe("https://only-anthropic.example");
	});

	test("does not mutate the registry entry it copies from", () => {
		setEnv("ANTHROPIC_BASE_URL", undefined);
		const before = resolveModel("anthropic/claude-opus-5")?.baseUrl;
		setEnv("ANTHROPIC_BASE_URL", "https://temporary.example");
		resolveModel("anthropic/claude-opus-5");
		setEnv("ANTHROPIC_BASE_URL", undefined);
		expect(resolveModel("anthropic/claude-opus-5")?.baseUrl).toBe(before);
	});
});

describe("resolveApiKey", () => {
	test("the primary variable wins when both are set", () => {
		const model = resolveModel("anthropic/claude-sonnet-5");
		if (!model) throw new Error("expected the built-in model to resolve");
		setEnv("ANTHROPIC_API_KEY", "primary");
		setEnv("ANTHROPIC_AUTH_TOKEN", "fallback");
		expect(resolveApiKey(model)).toBe("primary");
	});

	test("the fallback is used when the primary is unset or empty", () => {
		const model = resolveModel("anthropic/claude-sonnet-5");
		if (!model) throw new Error("expected the built-in model to resolve");
		setEnv("ANTHROPIC_API_KEY", undefined);
		setEnv("ANTHROPIC_AUTH_TOKEN", "fallback");
		expect(resolveApiKey(model)).toBe("fallback");
		// An exported-but-empty primary must not shadow a usable fallback.
		setEnv("ANTHROPIC_API_KEY", "");
		expect(resolveApiKey(model)).toBe("fallback");
	});

	test("nothing set resolves to undefined so callers can report it", () => {
		const model = resolveModel("anthropic/claude-sonnet-5");
		if (!model) throw new Error("expected the built-in model to resolve");
		setEnv("ANTHROPIC_API_KEY", undefined);
		setEnv("ANTHROPIC_AUTH_TOKEN", undefined);
		expect(resolveApiKey(model)).toBeUndefined();
	});

	test("a model without fallbacks reads only its own variable", () => {
		const model = resolveModel("deepseek/deepseek-flash");
		if (!model) throw new Error("expected the built-in model to resolve");
		expect(apiKeyEnvNames(model)).toEqual(["DEEPSEEK_API_KEY"]);
	});

	test("the Kimi rows read the vendor's own variable as well", () => {
		// Moonshot's docs name MOONSHOT_API_KEY on both platforms; KIMI_API_KEY is
		// this table's own spelling for the same key and predates the vendor
		// variable being read, so both have to work: a key exported under either
		// name is the same key.
		const model = resolveModel("kimi/kimi-k3");
		if (!model) throw new Error("expected the built-in model to resolve");
		expect(apiKeyEnvNames(model)).toEqual(["KIMI_API_KEY", "MOONSHOT_API_KEY"]);
		setEnv("KIMI_API_KEY", undefined);
		setEnv("MOONSHOT_API_KEY", "moonshot-key");
		expect(resolveApiKey(model)).toBe("moonshot-key");
		// The order is the precedence: whoever set both gets the one they set first.
		setEnv("KIMI_API_KEY", "kimi-key");
		expect(resolveApiKey(model)).toBe("kimi-key");
	});

	test("the providers added on 2026-11-05 accept the second spelling in use", () => {
		// TokenHub's own ecosystem exports `TOKENHUB_API_KEY` while LiteLLM and
		// most of the rest use `TENCENT_API_KEY`; Xiaomi's docs sample
		// `MIMO_API_KEY` while much of the ecosystem uses `XIAOMI_API_KEY`; Meta's
		// docs name `MODEL_API_KEY` while every other row here names the vendor.
		// The region-locked Kimi doors deliberately have no fallback: a key from
		// another region must not be silently tried against the wrong host.
		const expected: Array<[string, string[]]> = [
			["tencent/hy4", ["TENCENT_API_KEY", "TOKENHUB_API_KEY"]],
			["xiaomi/mimo-v2.6-pro", ["MIMO_API_KEY", "XIAOMI_API_KEY"]],
			["meta/muse-spark-1.3", ["META_API_KEY", "MODEL_API_KEY"]],
			["kimi-cn/kimi-k3", ["KIMI_CN_API_KEY"]],
			["kimi-code/k3", ["KIMI_CODE_API_KEY"]],
			["kimi-code-cn/k3", ["KIMI_CODE_CN_API_KEY"]],
		];
		for (const [reference, names] of expected) {
			const model = resolveModel(reference);
			if (!model) throw new Error(`expected ${reference} to resolve`);
			expect(apiKeyEnvNames(model)).toEqual(names);
		}
	});

	test("the new providers accept the second spelling their ecosystems use", () => {
		const expected: Array<[string, string[]]> = [
			["alibaba/qwen3.8-max", ["DASHSCOPE_API_KEY"]],
			["volcengine/doubao-seed-2-2-turbo-261215", ["ARK_API_KEY", "VOLCENGINE_API_KEY"]],
			["siliconflow/deepseek-ai/DeepSeek-V4-Pro", ["SILICONFLOW_API_KEY", "SILICONFLOW_CN_API_KEY"]],
		];
		for (const [reference, names] of expected) {
			const model = resolveModel(reference);
			if (!model) throw new Error(`expected ${reference} to resolve`);
			expect(apiKeyEnvNames(model)).toEqual(names);
		}
		const volc = resolveModel("volcengine/doubao-seed-2-2-turbo-261215");
		const sf = resolveModel("siliconflow/deepseek-ai/DeepSeek-V4-Pro");
		if (!volc || !sf) throw new Error("expected the new provider models to resolve");
		setEnv("ARK_API_KEY", undefined);
		setEnv("VOLCENGINE_API_KEY", "volc-key");
		expect(resolveApiKey(volc)).toBe("volc-key");
		setEnv("SILICONFLOW_API_KEY", undefined);
		setEnv("SILICONFLOW_CN_API_KEY", "sf-key");
		expect(resolveApiKey(sf)).toBe("sf-key");
	});

	test("the Google rows take their key from either variable, the page's precedence first", () => {
		// The key page accepts GEMINI_API_KEY or GOOGLE_API_KEY and states that
		// when both are set, GOOGLE_API_KEY takes precedence — so that is the
		// order the rows declare, and a machine carrying only the other name
		// still works through the fallback.
		for (const reference of [
			"google/gemini-4-carbon",
			"google/gemini-4-argon",
			"google/gemini-4-hydrogen",
			"google/gemini-helium",
		]) {
			const model = resolveModel(reference);
			if (!model) throw new Error(`expected ${reference} to resolve`);
			expect(apiKeyEnvNames(model)).toEqual(["GOOGLE_API_KEY", "GEMINI_API_KEY"]);
			setEnv("GOOGLE_API_KEY", undefined);
			setEnv("GEMINI_API_KEY", "gemini-key");
			expect(resolveApiKey(model)).toBe("gemini-key");
			// Both set: the page's precedence decides, not the table's habit.
			setEnv("GOOGLE_API_KEY", "google-key");
			expect(resolveApiKey(model)).toBe("google-key");
		}
	});

	test("apiKeyEnvNames lists the primary first, for error messages", () => {
		const model = resolveModel("anthropic/claude-sonnet-5");
		if (!model) throw new Error("expected the built-in model to resolve");
		expect(apiKeyEnvNames(model)).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
	});
});

describe("custom providers", () => {
	test("a registered provider honours its own base URL override", () => {
		registerOpenAICompatibleProvider({
			id: "acme-ai",
			baseUrl: "https://acme.example/v1",
			apiKeyEnv: "ACME_API_KEY",
			models: [{ id: "acme-1", contextWindow: 128_000, maxOutputTokens: 8_000 }],
		});
		setEnv("ACME_AI_BASE_URL", "https://acme-proxy.example/v1");
		expect(resolveModel("acme-ai/acme-1")?.baseUrl).toBe("https://acme-proxy.example/v1");
	});

	test("the spec chooses the wire, and an omitted api keeps chat completions", () => {
		registerOpenAICompatibleProvider({
			id: "wired",
			baseUrl: "https://wired.example",
			apiKeyEnv: "WIRED_API_KEY",
			api: "anthropic-messages",
			models: [{ id: "m", contextWindow: 128_000, maxOutputTokens: 8_000 }],
		});
		registerOpenAICompatibleProvider({
			id: "defaulted",
			baseUrl: "https://defaulted.example",
			apiKeyEnv: "DEFAULTED_API_KEY",
			models: [{ id: "m", contextWindow: 128_000, maxOutputTokens: 8_000 }],
		});
		expect(resolveModel("wired/m")?.api).toBe("anthropic-messages");
		// Every provider written before the choice existed has no `api`, and the
		// chat-completions wire is what those files have always run on.
		expect(resolveModel("defaulted/m")?.api).toBe("openai-completions");
	});
});
