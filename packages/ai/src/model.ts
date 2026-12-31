/**
 * Model registry — a small hand-written catalog of well-known models plus
 * user-defined OpenAI-compatible providers from settings. No generated
 * mega-catalog; users extend via `registerOpenAICompatibleProvider`.
 */
import type { ApiId, CustomProviderApiId, Model, ModelPricing, ThinkingLevel } from "./types.ts";

const ANTHROPIC_BASE = "https://api.anthropic.com";
/** Kimi's international host; the China host serves the same ids under its own keys. */
const KIMI_BASE = "https://api.moonshot.ai/v1";
/** Kimi's China host. Same ids as the international host, billed in CNY, different keys. */
const KIMI_CN_BASE = "https://api.moonshot.cn/v1";
/**
 * The Kimi Code membership's two hosts. Keys come from the Kimi Code console,
 * not the open platform, and each region's key only works on its own host.
 * `/coding/v1` is the OpenAI-compatible prefix; the Anthropic wire uses the
 * same prefix without `/v1`, the gateway pair's rule applied to this vendor.
 */
const KIMI_CODE_BASE = "https://api.kimi.ai/coding/v1";
const KIMI_CODE_CN_BASE = "https://api.kimi.com/coding/v1";
/** Google's OpenAI-compatibility shim, which its docs still call beta. */
const GOOGLE_OPENAI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai/";
/** OpenAI's own host — the API this client's compat adapter was written against. */
const OPENAI_BASE = "https://api.openai.com/v1";
/**
 * The ChatGPT subscription backend — the same vendor's models behind the
 * subscription door, at the endpoint the codex client uses. Its wire is the
 * Responses wire with structural adjustments; see `providers/chatgpt-responses.ts`.
 */
const CHATGPT_CODEX_BASE = "https://chatgpt.com/backend-api/codex";
/**
 * The Gemini subscription backend — the vendor's models behind the Code Assist
 * door, at the host its own client calls. The `/v1internal` method namespace is
 * part of the path the adapter builds, so the base stops at the host; see
 * `providers/gemini-code-assist.ts`.
 */
const CODE_ASSIST_BASE = "https://cloudcode-pa.googleapis.com";
/** Z.AI's international host. */
const GLM_BASE = "https://api.z.ai/api/paas/v4";
/** DeepSeek's OpenAI-compatible host. */
const DEEPSEEK_BASE = "https://api.deepseek.com/v1";
/** MiniMax's international host; `/chat/completions` on it is OpenAI's wire. */
const MINIMAX_BASE = "https://api.minimax.io/v1";
/** Mistral's own host; `/chat/completions` on it is OpenAI's wire. */
const MISTRAL_BASE = "https://api.mistral.ai/v1";
/**
 * Tencent TokenHub's Guangzhou host, the official API for the Hy generation.
 * The international host is `tokenhub-intl.tencentmaas.com`; a key bought there
 * names it through `TENCENT_BASE_URL`. `/v1` is the OpenAI-compatible prefix.
 */
const TOKENHUB_BASE = "https://tokenhub.tencentmaas.com/v1";
/** Xiaomi MiMo's pay-as-you-go host; `/v1` is OpenAI's wire. */
const MIMO_BASE = "https://api.xiaomimimo.com/v1";
/** Meta's Model API host; `/v1` is OpenAI's wire. `api.llama.com` was retired. */
const META_BASE = "https://api.meta.ai/v1";
/**
 * Alibaba Cloud Model Studio (Bailian) China host. `/compatible-mode/v1` is the
 * OpenAI-compatible prefix; the international host is `dashscope-intl.aliyuncs.com`
 * and a key issued there can move this provider with `ALIBABA_BASE_URL`.
 */
const ALIBABA_BASE = "https://dashscope.aliyuncs.com/compatible-mode/v1";
/**
 * Volcengine Ark's Beijing host. `/api/v3` is the OpenAI-compatible prefix the
 * Ark SDKs and OpenAI clients use; endpoint ids and model ids are accepted here.
 */
const VOLCENGINE_BASE = "https://ark.cn-beijing.volces.com/api/v3";
/**
 * SiliconFlow's China host. `/v1` is OpenAI's wire; the international host is
 * `api.siliconflow.com/v1` and is reachable through `SILICONFLOW_BASE_URL`.
 */
const SILICONFLOW_BASE = "https://api.siliconflow.cn/v1";
/** Ollama's cloud host. `/v1` is OpenAI's wire; the native catalog API sits at the root. */
const OLLAMA_CLOUD_BASE = "https://ollama.com/v1";
/** The local daemon's default address; a user who moved it sets `OLLAMA_BASE_URL`. */
const OLLAMA_LOCAL_BASE = "http://localhost:11434/v1";
/** OpenRouter's host. One wire, OpenAI's — the `/v1` stays for the same reason the Zen pair's does. */
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
// The gateway's two plans, on two wires each. The two spellings of one plan differ
// only by a path prefix, and the difference is the SDK's, not a convenience: the
// Anthropic client appends `/v1/messages` to whatever base it is given, so it
// needs the prefix *stripped*, while the OpenAI client appends
// `/chat/completions` and needs it *kept*. The unversioned pair is therefore not
// a typo to be tidied up — it is the value the Anthropic wire has to be given.
/** The Zen plan, pay-as-you-go, on the Anthropic wire. */
const OPENCODE_ZEN_BASE = "https://opencode.ai/zen";
/** The Go plan, the $10/month subscription, on the Anthropic wire. */
const OPENCODE_GO_BASE = "https://opencode.ai/zen/go";
/** The same two, for the OpenAI-compatible wire. */
const OPENCODE_ZEN_OAI_BASE = "https://opencode.ai/zen/v1";
const OPENCODE_GO_OAI_BASE = "https://opencode.ai/zen/go/v1";

// Long-form design notes: docs/dev/ai-layer.md
/**
 * Providers that are a route to a model rather than a home for one: the four
 * gateway ids, both Ollama hosts, and OpenRouter. Each serves models other
 * vendors make, so a bare id only they carry resolves to nothing and gets the
 * "offered by" hint instead of a silent route. OpenRouter's rows spell the
 * vendor's own name first, so they are also the case where the refused id
 * itself contains a slash — the hint's first use on a multi-part spelling.
 */
const GATEWAY_PROVIDERS = new Set([
	"opencode-zen",
	"opencode-go",
	"opencode-zen-oai",
	"opencode-go-oai",
	"ollama",
	"ollama-cloud",
	"openrouter",
]);

/** 10 * 1.25 is 1.25, but 0.1 * 3 leaves floating-point dust in a price table. */
function roundPrice(usd: number): number {
	return Number(usd.toFixed(4));
}

// Long-form design notes: docs/dev/ai-layer.md
/** Cache prices derived from the input rate; the read multiplier is a parameter. */
function anthropicPricing(input: number, output: number, cacheReadMultiplier = 0.1): ModelPricing {
	return {
		input,
		output,
		cacheRead: roundPrice(input * cacheReadMultiplier),
		cacheWrite: roundPrice(input * 1.25),
		// Anthropic prices a one-hour write at twice the input rate against 1.25x
		// for the default five-minute one; the catalog bills the bucket at that
		// rate wherever a usage record reports one.
		cacheWrite1h: roundPrice(input * 2),
	};
}

/**
 * OpenAI's cache channel: a per-model read rate, which every current row happens
 * to publish as a tenth of input, and a write OpenAI documents once as a rule
 * rather than per model. The read is passed in and the write derived — the rule
 * is the part that would silently rot, since a wrong write price is invisible
 * until a cached session is billed.
 */
function openAIPricing(input: number, output: number, cacheRead: number): ModelPricing {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: roundPrice(input * 1.25),
	};
}

// Long-form design notes: docs/dev/ai-layer.md
/** A row on the Anthropic wire, for a host that is not Anthropic's. */
function anthropicCompatModel(
	provider: string,
	baseUrl: string,
	apiKeyEnv: string,
	apiKeyEnvFallbacks: string[] | undefined,
	id: string,
	name: string,
	opts: {
		contextWindow: number;
		maxOutputTokens: number;
		reasoning?: boolean;
		thinkingMode?: "adaptive" | "extended";
		/**
		 * The levels this row takes, when that is a proper subset of the session's.
		 * The effort dial above `high` (xhigh, max) is sent only to a row that
		 * names the rung: leaving the field off is read as "nothing above high
		 * has been confirmed", and the request falls back to `high` rather than
		 * gamble the vendor's acceptance. See `adaptiveEffort` in the adapter.
		 */
		reasoningEfforts?: readonly Exclude<ThinkingLevel, "off">[];
		pricing: ModelPricing;
	},
): Model {
	const pricing =
		id.startsWith("claude-") && opts.pricing.cacheWrite1h === undefined
			? { ...opts.pricing, cacheWrite1h: roundPrice(opts.pricing.input * 2) }
			: opts.pricing;
	return {
		id,
		name,
		api: "anthropic-messages",
		provider,
		baseUrl,
		apiKeyEnv,
		// Omitted rather than empty when there is none, so "no other variable works"
		// and "this row never had a second name" stay distinguishable.
		...(apiKeyEnvFallbacks ? { apiKeyEnvFallbacks } : {}),
		contextWindow: opts.contextWindow,
		maxOutputTokens: opts.maxOutputTokens,
		reasoning: opts.reasoning ?? true,
		...(opts.thinkingMode ? { thinkingMode: opts.thinkingMode } : {}),
		...(opts.reasoningEfforts ? { reasoningEfforts: opts.reasoningEfforts } : {}),
		pricing,
	};
}

function anthropicModel(
	id: string,
	name: string,
	opts: {
		contextWindow: number;
		maxOutputTokens: number;
		reasoning?: boolean;
		thinkingMode?: "adaptive" | "extended";
		thinkingBlockBinding?: boolean;
		/** The levels this row takes, when that is a proper subset; see `anthropicCompatModel`. */
		reasoningEfforts?: readonly Exclude<ThinkingLevel, "off">[];
		pricing: ModelPricing;
	},
): Model {
	return {
		...anthropicCompatModel(
			"anthropic",
			ANTHROPIC_BASE,
			"ANTHROPIC_API_KEY",
			// Proxies and gateways in front of the Anthropic API commonly issue the
			// credential as ANTHROPIC_AUTH_TOKEN instead.
			["ANTHROPIC_AUTH_TOKEN"],
			id,
			name,
			opts,
		),
		...(opts.thinkingBlockBinding ? { thinkingBlockBinding: true } : {}),
	};
}

// Long-form design notes: docs/dev/ai-layer.md
/** One model on one wrapped wire; all four share this body. */
function openAIModel(
	api: "openai-completions" | "openai-responses" | "chatgpt-responses" | "gemini-code-assist",
	provider: string,
	baseUrl: string,
	apiKeyEnv: string | undefined,
	id: string,
	name: string,
	opts: {
		contextWindow: number;
		maxOutputTokens: number;
		reasoning?: boolean;
		apiKeyEnvFallbacks?: string[];
		/**
		 * Omitted rather than defaulted, for the reason `reasoning` cannot carry:
		 * absent says "this model never said", which is a different claim from "this
		 * model takes whatever the session asked for". A row that guesses the second
		 * about the first sends a `reasoning_effort` that costs the request its
		 * tools. See {@link Model.toolReasoningEffort}.
		 */
		toolReasoningEffort?: "low" | "medium" | "high" | "none";
		/**
		 * The efforts this model accepts, when it accepts a proper subset of ours.
		 * See {@link Model.reasoningEfforts} for why the omission is the operation
		 * rather than a rounding: a level the row does not list is a value this model
		 * rejects, and substituting the nearest one it does accept would be a guess
		 * about what the session wanted made on the user's behalf.
		 */
		reasoningEfforts?: readonly Exclude<ThinkingLevel, "off">[];
		/**
		 * The lite wire shape, off the subscription catalog's own flag. See
		 * {@link Model.responsesLite}.
		 */
		responsesLite?: boolean;
		toolCalling?: false;
		pricing: ModelPricing;
	},
): Model {
	return {
		id,
		name,
		api,
		provider,
		baseUrl,
		// Omitted when there is none: a subscription row has no variable that
		// carries its credential, and naming one anyway would invent a way in
		// that does not exist.
		...(apiKeyEnv ? { apiKeyEnv } : {}),
		// Omitted rather than empty when there is none, so "no other variable works"
		// and "this model never said" stay distinguishable.
		...(opts.apiKeyEnvFallbacks ? { apiKeyEnvFallbacks: opts.apiKeyEnvFallbacks } : {}),
		...(opts.toolReasoningEffort ? { toolReasoningEffort: opts.toolReasoningEffort } : {}),
		...(opts.reasoningEfforts ? { reasoningEfforts: opts.reasoningEfforts } : {}),
		...(opts.responsesLite === true ? { responsesLite: true as const } : {}),
		...(opts.toolCalling === false ? { toolCalling: false as const } : {}),
		contextWindow: opts.contextWindow,
		maxOutputTokens: opts.maxOutputTokens,
		reasoning: opts.reasoning ?? false,
		pricing: opts.pricing,
	};
}

/** A model on OpenAI's Chat Completions wire — the one every compat provider speaks. */
function openAICompatModel(
	provider: string,
	baseUrl: string,
	apiKeyEnv: string,
	id: string,
	name: string,
	opts: Parameters<typeof openAIModel>[6],
): Model {
	return openAIModel("openai-completions", provider, baseUrl, apiKeyEnv, id, name, opts);
}

// Long-form design notes: docs/dev/ai-layer.md
/**
 * A model behind the ChatGPT subscription, off the codex backend's own catalog.
 * There is no `apiKeyEnv`, and the absence is the statement: the only way in is
 * the OAuth grant the login flow mints. Prices are zero for the reason
 * ollama-cloud's are — the plan is a subscription and no per-token rate exists
 * to transcribe — and `maxOutputTokens` carries the window because the catalog
 * publishes no output cap of its own.
 */
function chatGptModel(
	id: string,
	name: string,
	opts: {
		contextWindow: number;
		maxOutputTokens: number;
		responsesLite?: boolean;
	},
): Model {
	return openAIModel("chatgpt-responses", "chatgpt", CHATGPT_CODEX_BASE, undefined, id, name, {
		contextWindow: opts.contextWindow,
		maxOutputTokens: opts.maxOutputTokens,
		reasoning: true,
		// The catalog's levels run low through ultra — `minimal` is ours, not
		// this backend's, so the accepted subset starts at low.
		reasoningEfforts: ["low", "medium", "high"],
		...(opts.responsesLite === true ? { responsesLite: true as const } : {}),
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

// Long-form design notes: docs/dev/ai-layer.md
/**
 * A model behind the Gemini subscription (Code Assist), off the catalog the
 * backend's own client serves. There is no `apiKeyEnv`, and the absence is the
 * statement: the only way in is the OAuth grant the login flow mints. Prices
 * are zero for the same reason the ChatGPT rows' are — the plan is a
 * subscription and no per-token rate exists to transcribe — and
 * `maxOutputTokens` carries the window because the catalog publishes no output
 * cap of its own. Every row reasons, in the family's own shape: a budget for
 * the 2.5 one, a level for everything after it.
 */
function geminiCodeAssistModel(
	id: string,
	name: string,
	opts: { contextWindow: number; maxOutputTokens: number },
): Model {
	return openAIModel("gemini-code-assist", "gemini", CODE_ASSIST_BASE, undefined, id, name, {
		contextWindow: opts.contextWindow,
		maxOutputTokens: opts.maxOutputTokens,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

// Long-form design notes: docs/dev/ai-layer.md
/** A model on OpenAI's Responses wire. */
function openAIResponsesModel(
	provider: string,
	baseUrl: string,
	apiKeyEnv: string,
	id: string,
	name: string,
	opts: Parameters<typeof openAIModel>[6],
): Model {
	return openAIModel("openai-responses", provider, baseUrl, apiKeyEnv, id, name, opts);
}

// Long-form design notes: docs/dev/ai-layer.md
/** One model on one gateway plan: id, name, limits, price, and the per-wire flags. */
type GatewayModel = readonly [
	id: string,
	name: string,
	contextWindow: number,
	maxOutputTokens: number,
	pricing: ModelPricing,
	toolReasoningEffort?: "none",
	/**
	 * `false` for a model whose function calling is published on an endpoint other
	 * than the one this table registers it against. Only the OpenAI rows read it —
	 * the Anthropic rows below are the same models on a different wire, where the
	 * question does not arise in the same form.
	 */
	toolCalling?: false,
];

const OPENCODE_ZEN_MODELS: GatewayModel[] = [
	["big-pickle", "Big Pickle", 200_000, 32_000, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
	["claude-fable-5", "Claude Fable 5", 1_000_000, 128_000, { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }],
	[
		"claude-fable-5-1",
		"Claude Fable 5.1",
		1_000_000,
		128_000,
		{ input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
	],
	// Added 2026-11-09, the day it shipped. Zen's listing serves it and
	// models.dev prices it, both at the vendor's own figures. No Go twin: the Go
	// listing carries no Claude id at all.
	[
		"claude-fable-5-2",
		"Claude Fable 5.2",
		1_000_000,
		128_000,
		{ input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
	],
	["claude-haiku-4-5", "Claude Haiku 4.5", 200_000, 64_000, { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }],
	// Added 2026-10-08, the day after it shipped. Same sourcing as the
	// `claude-sonnet-5-5` row below — the gateway lists it and models.dev prices
	// it — and the same figures as the vendor page's 100k-and-under band, which
	// is the band models.dev's Zen entry states before its own `tiers` step. No
	// Go twin: the Go listing carries no Claude id at all, so both Go tables
	// stay silent even though models.dev prices the model on the Go plan too.
	[
		"claude-haiku-5-5",
		"Claude Haiku 5.5",
		1_000_000,
		128_000,
		{ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
	],
	["claude-opus-4-5", "Claude Opus 4.5", 200_000, 64_000, { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
	[
		"claude-opus-4-6",
		"Claude Opus 4.6",
		1_000_000,
		128_000,
		{ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	],
	[
		"claude-opus-4-7",
		"Claude Opus 4.7",
		1_000_000,
		128_000,
		{ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	],
	[
		"claude-opus-4-8",
		"Claude Opus 4.8",
		1_000_000,
		128_000,
		{ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	],
	["claude-opus-5", "Claude Opus 5", 1_000_000, 128_000, { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
	["claude-opus-5-5", "Claude Opus 5.5", 1_000_000, 128_000, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
	["claude-opus-5-6", "Claude Opus 5.6", 1_000_000, 128_000, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
	["claude-sonnet-4", "Claude Sonnet 4", 1_000_000, 64_000, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
	[
		"claude-sonnet-4-5",
		"Claude Sonnet 4.5",
		1_000_000,
		64_000,
		{ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	],
	[
		"claude-sonnet-4-6",
		"Claude Sonnet 4.6",
		1_000_000,
		64_000,
		{ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	],
	["claude-sonnet-5", "Claude Sonnet 5", 1_000_000, 128_000, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
	// Added 2026-09-29, the day after it shipped. The gateway lists it and
	// models.dev prices it at the same figures as its own predecessor, which is
	// also the vendor's — three sources agreeing is why this row is a copy rather
	// than a derivation. It is the first row here added on a re-check of the
	// listing rather than on the 09-28 sweep the rest of the table was taken on.
	[
		"claude-sonnet-5-5",
		"Claude Sonnet 5.5",
		1_000_000,
		128_000,
		{ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
	],
	[
		"claude-sonnet-5-6",
		"Claude Sonnet 5.6",
		1_000_000,
		128_000,
		{ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	],
	[
		"deepseek-v4-flash",
		"DeepSeek V4 Flash",
		1_000_000,
		384_000,
		{ input: 0.14, output: 0.28, cacheRead: 0.028, cacheWrite: 0 },
	],
	[
		"deepseek-v4-flash-vision-exp",
		"DeepSeek V4 Flash Vision Exp",
		1_000_000,
		384_000,
		{ input: 0.14, output: 0.28, cacheRead: 0.028, cacheWrite: 0 },
	],
	[
		"deepseek-v4-pro",
		"DeepSeek V4 Pro",
		1_000_000,
		384_000,
		{ input: 1.74, output: 3.84, cacheRead: 0.145, cacheWrite: 0 },
	],
	[
		"deepseek-v4.1-flash",
		"DeepSeek V4.1 Flash",
		1_000_000,
		384_000,
		{ input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
	],
	["exo-free", "Exo Free", 1_048_576, 131_072, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
	["fledge-alpha-free", "Fledge Alpha Free", 1_048_576, 131_072, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
	["gemini-3-flash", "Gemini 3 Flash", 1_048_576, 65_536, { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 }],
	[
		"gemini-3.1-pro",
		"Gemini 3.1 Pro Preview",
		1_048_576,
		65_536,
		{ input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
	],
	[
		"gemini-3.5-flash",
		"Gemini 3.5 Flash",
		1_048_576,
		65_536,
		{ input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 0 },
	],
	[
		"gemini-3.5-flash-lite",
		"Gemini 3.5 Flash Lite",
		1_048_576,
		65_536,
		{ input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
	],
	[
		"gemini-3.6-flash",
		"Gemini 3.6 Flash",
		1_048_576,
		65_536,
		{ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
	],
	[
		"gemini-3.7-flash",
		"Gemini 3.7 Flash",
		1_048_576,
		65_536,
		{ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
	],
	[
		"gemini-3.8-flash",
		"Gemini 3.8 Flash",
		1_048_576,
		65_536,
		{ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
	],
	["gemini-helium", "Gemini Helium", 1_048_576, 65_536, { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 }],
	["glm-5", "GLM-5", 204_800, 131_072, { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 }],
	["glm-5.1", "GLM-5.1", 204_800, 131_072, { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
	["glm-5.2", "GLM-5.2", 1_000_000, 131_072, { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
	["glm-5.3", "GLM-5.3", 1_000_000, 131_072, { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
	["glm-5.3-fast", "GLM-5.3-Fast", 1_000_000, 131_072, { input: 2.8, output: 8.8, cacheRead: 0.52, cacheWrite: 0 }],
	["glm-5.3-flash", "GLM-5.3-Flash", 1_000_000, 131_072, { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 }],
	["gpt-5", "GPT-5", 400_000, 128_000, { input: 1.07, output: 8.5, cacheRead: 0.107, cacheWrite: 0 }],
	["gpt-5-codex", "GPT-5 Codex", 400_000, 128_000, { input: 1.07, output: 8.5, cacheRead: 0.107, cacheWrite: 0 }],
	["gpt-5-nano", "GPT-5 Nano", 400_000, 128_000, { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 }],
	["gpt-5.1", "GPT-5.1", 400_000, 128_000, { input: 1.07, output: 8.5, cacheRead: 0.107, cacheWrite: 0 }],
	["gpt-5.1-codex", "GPT-5.1 Codex", 400_000, 128_000, { input: 1.07, output: 8.5, cacheRead: 0.107, cacheWrite: 0 }],
	[
		"gpt-5.1-codex-max",
		"GPT-5.1 Codex Max",
		400_000,
		128_000,
		{ input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
	],
	[
		"gpt-5.1-codex-mini",
		"GPT-5.1 Codex Mini",
		400_000,
		128_000,
		{ input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
	],
	["gpt-5.2", "GPT-5.2", 400_000, 128_000, { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 }],
	["gpt-5.2-codex", "GPT-5.2 Codex", 400_000, 128_000, { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 }],
	["gpt-5.3-codex", "GPT-5.3 Codex", 400_000, 128_000, { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 }],
	[
		"gpt-5.3-codex-spark",
		"GPT-5.3 Codex Spark",
		128_000,
		128_000,
		{ input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
	],
	["gpt-5.4", "GPT-5.4", 1_050_000, 128_000, { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 }],
	["gpt-5.4-mini", "GPT-5.4 Mini", 400_000, 128_000, { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 }],
	["gpt-5.4-nano", "GPT-5.4 Nano", 400_000, 128_000, { input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 }],
	["gpt-5.4-pro", "GPT-5.4 Pro", 1_050_000, 128_000, { input: 30, output: 180, cacheRead: 30, cacheWrite: 0 }],
	["gpt-5.5", "GPT-5.5", 1_050_000, 128_000, { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 }],
	["gpt-5.5-pro", "GPT-5.5 Pro", 1_050_000, 128_000, { input: 30, output: 180, cacheRead: 30, cacheWrite: 0 }],
	["gpt-5.6-luna", "GPT-5.6 Luna", 1_050_000, 128_000, { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 }],
	["gpt-5.6-sol", "GPT-5.6 Sol", 1_050_000, 128_000, { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }],
	[
		"gpt-5.6-terra",
		"GPT-5.6 Terra",
		1_050_000,
		128_000,
		{ input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 },
	],
	["gpt-6-astra", "GPT-6 Astra", 1_050_000, 128_000, { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }],
	[
		"gpt-6-luna",
		"GPT-6 Luna",
		1_050_000,
		128_000,
		{ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
		"none",
	],
	["gpt-6-sol", "GPT-6 Sol", 1_050_000, 128_000, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, "none"],
	// Sorts after `gpt-6-sol` ("-" before "."); no `toolReasoningEffort`; the one gateway row with `toolCalling: false`.
	// Long-form design notes: docs/dev/ai-layer.md
	[
		"gpt-6.1-sol",
		"GPT-6.1 Sol",
		1_050_000,
		128_000,
		{ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		undefined,
		false,
	],
	["gpt-6.2-astra", "GPT-6.2 Astra", 1_050_000, 128_000, { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }],
	["gpt-6.2-sol", "GPT-6.2 Sol", 1_050_000, 128_000, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
	["gpt-6.3-astra", "GPT-6.3 Astra", 1_050_000, 128_000, { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }],
	["grok-4.5", "Grok 4.5", 500_000, 500_000, { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 }],
	["grok-4.6", "Grok 4.6", 500_000, 500_000, { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 }],
	["grok-4.7", "Grok 4.7", 500_000, 500_000, { input: 1.4, output: 4.2, cacheRead: 0.35, cacheWrite: 0 }],
	["grok-build-0.1", "Grok Build 0.1", 256_000, 256_000, { input: 1, output: 2, cacheRead: 0.2, cacheWrite: 0 }],
	["kimi-k2.5", "Kimi K2.5", 262_144, 65_536, { input: 0.6, output: 3, cacheRead: 0.08, cacheWrite: 0 }],
	["kimi-k2.6", "Kimi K2.6", 262_144, 65_536, { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 }],
	["kimi-k2.7-code", "Kimi K2.7 Code", 262_144, 262_144, { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 }],
	["kimi-k3", "Kimi K3", 1_048_576, 131_072, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }],
	[
		"kimi-k3.1-pro-fast",
		"Kimi K3.1 Pro Fast",
		1_048_576,
		131_072,
		{ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 4 },
	],
	[
		"ling-3.0-flash-fin-free",
		"Ling 3.0 Flash Fin Free",
		262_144,
		32_768,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	["ling-3.1-flash-free", "Ling 3.1 Flash Free", 262_144, 32_768, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
	[
		"longcat-2.5-preview-free",
		"LongCat 2.5 Preview Free",
		1_000_000,
		131_072,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	[
		"mimo-v2.6-flash-free",
		"MiMo-V2.6-Flash Free",
		200_000,
		32_000,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	["minimax-m2.5", "MiniMax-M2.5", 204_800, 131_072, { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 }],
	["minimax-m2.7", "MiniMax-M2.7", 204_800, 131_072, { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 }],
	["minimax-m3", "MiniMax-M3", 512_000, 128_000, { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 }],
	[
		"mistral-large-4",
		"Mistral Large 4",
		524_288,
		262_144,
		{ input: 0.68, output: 2.09, cacheRead: 0.07, cacheWrite: 0 },
	],
	[
		"muse-ember-1.1",
		"Muse Ember 1.1",
		1_048_576,
		270_000,
		{ input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
	],
	[
		"muse-spark-1.2",
		"Muse Spark 1.2",
		1_048_576,
		131_072,
		{ input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
	],
	[
		"muse-spark-1.2-contributor-free",
		"Muse Spark 1.2 Free",
		1_048_576,
		131_072,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	[
		"muse-spark-1.3",
		"Muse Spark 1.3",
		1_048_576,
		131_072,
		{ input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
	],
	[
		"muse-spark-1.3-contributor-free",
		"Muse Spark 1.3 Free",
		1_048_576,
		131_072,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	[
		"nemotron-3-ultra-free",
		"Nemotron 3 Ultra Free",
		1_000_000,
		128_000,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	[
		"nemotron-3.5-lightning-free",
		"Nemotron 3.5 Lightning Free",
		262_144,
		262_144,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	["qwen3.5-plus", "Qwen3.5 Plus", 262_144, 65_536, { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 }],
	["qwen3.6-plus", "Qwen3.6 Plus", 262_144, 65_536, { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.625 }],
	[
		"qwen3.8-flash",
		"Qwen3.8 Flash",
		1_000_000,
		131_072,
		{ input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 },
	],
	["qwen3.8-max", "Qwen3.8 Max", 262_144, 131_072, { input: 2, output: 6, cacheRead: 0.25, cacheWrite: 2.5 }],
	["space-bunny-free", "Space Bunny Free", 1_048_576, 524_288, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
];
const OPENCODE_GO_MODELS: GatewayModel[] = [
	[
		"deepseek-v4-flash",
		"DeepSeek V4 Flash",
		1_000_000,
		384_000,
		{ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
	],
	[
		"deepseek-v4-flash-vision-exp",
		"DeepSeek V4 Flash Vision Exp",
		1_000_000,
		384_000,
		{ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
	],
	[
		"deepseek-v4-pro",
		"DeepSeek V4 Pro",
		1_000_000,
		384_000,
		{ input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 },
	],
	[
		"deepseek-v4.1-flash",
		"DeepSeek V4.1 Flash",
		1_000_000,
		384_000,
		{ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
	],
	["glm-5.2", "GLM-5.2", 1_000_000, 131_072, { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
	["glm-5.3", "GLM-5.3", 1_000_000, 131_072, { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
	["glm-5.3-fast", "GLM-5.3-Fast", 1_000_000, 131_072, { input: 2.8, output: 8.8, cacheRead: 0.52, cacheWrite: 0 }],
	["glm-5.3-flash", "GLM-5.3-Flash", 1_000_000, 131_072, { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 }],
	["glm-5.4", "GLM-5.4", 1_000_000, 131_072, { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
	["gpt-5.6-luna", "GPT-5.6 Luna", 1_050_000, 128_000, { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 }],
	[
		"gpt-6-luna",
		"GPT-6 Luna",
		1_050_000,
		128_000,
		{ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
		"none",
	],
	["grok-4.5", "Grok 4.5", 500_000, 500_000, { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 }],
	["grok-4.6", "Grok 4.6", 500_000, 500_000, { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 }],
	["grok-4.7", "Grok 4.7", 500_000, 500_000, { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 }],
	["hy3", "Hy3", 256_000, 128_000, { input: 0.14, output: 0.58, cacheRead: 0.035, cacheWrite: 0 }],
	// GA on 2026-11-05 alongside the first-party rows: Go's listing serves it,
	// and models.dev prices it at TokenHub's own USD figures. Preview and GA
	// differ only in the window, as the first-party pair does.
	["hy4", "Hy4", 1_048_576, 65_536, { input: 0.834, output: 2.501, cacheRead: 0.042, cacheWrite: 0 }],
	["hy4-preview", "Hy4 preview", 1_024_000, 64_000, { input: 0.834, output: 2.501, cacheRead: 0.042, cacheWrite: 0 }],
	["kimi-k2.6", "Kimi K2.6", 262_144, 65_536, { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 }],
	["kimi-k2.7-code", "Kimi K2.7 Code", 262_144, 262_144, { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 }],
	["kimi-k3", "Kimi K3", 1_048_576, 131_072, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }],
	// Added 2026-10-24, the day it shipped: Go's listing serves it and models.dev prices it at the vendor's figures ($2/$10 with a $0.20 read and a $2 write), on the same 1M window and 131k default output as the first-party row.
	["kimi-k3.1-pro", "Kimi K3.1 Pro", 1_048_576, 131_072, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 }],
	[
		"kimi-k3.1-pro-fast",
		"Kimi K3.1 Pro Fast",
		1_048_576,
		131_072,
		{ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 4 },
	],
	[
		"kimi-k3.2-flash",
		"Kimi K3.2 Flash",
		1_048_576,
		131_072,
		{ input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
	],
	["longcat-2.0", "LongCat-2.0", 1_000_000, 131_072, { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }],
	[
		"longcat-2.5-preview-free",
		"LongCat 2.5 Preview Free",
		1_000_000,
		131_072,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	],
	["mimo-v2.5", "MiMo V2.5", 1_000_000, 128_000, { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 }],
	[
		"mimo-v2.5-pro",
		"MiMo V2.5 Pro",
		1_048_576,
		128_000,
		{ input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
	],
	[
		"mimo-v2.6-flash",
		"MiMo-V2.6-Flash",
		1_048_576,
		131_072,
		{ input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
	],
	[
		"mimo-v2.6-pro",
		"MiMo-V2.6-Pro",
		1_048_576,
		131_072,
		{ input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
	],
	["minimax-m2.7", "MiniMax-M2.7", 204_800, 131_072, { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375 }],
	["minimax-m3", "MiniMax-M3", 1_000_000, 131_072, { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 }],
	["minimax-m4", "MiniMax-M4", 1_000_000, 262_144, { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 }],
	[
		"muse-ember-1.1",
		"Muse Ember 1.1",
		1_048_576,
		270_000,
		{ input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
	],
	[
		"muse-spark-1.2-contributor",
		"Muse Spark 1.2 Contributor",
		1_048_576,
		131_072,
		{ input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
	],
	[
		"muse-spark-1.3-contributor",
		"Muse Spark 1.3 Contributor",
		1_048_576,
		131_072,
		{ input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
	],
	// Zen's entry for this id states a 262,144 window where Go's states a
	// million, so each plan's row carries the figure its own catalogue states —
	// the header's "neither is ever filled in from the other" rule, applied to a
	// window rather than a price, because nothing here tells which figure the
	// model itself takes.
	["qwen3.6-plus", "Qwen3.6 Plus", 1_000_000, 65_536, { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.625 }],
	["qwen3.7-max", "Qwen3.7 Max", 1_000_000, 65_536, { input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 3.125 }],
	["qwen3.7-plus", "Qwen3.7 Plus", 1_000_000, 65_536, { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0.5 }],
	[
		"qwen3.8-flash",
		"Qwen3.8 Flash",
		1_000_000,
		131_072,
		{ input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 },
	],
	["qwen3.8-max", "Qwen3.8 Max", 1_000_000, 131_072, { input: 2, output: 6, cacheRead: 0.25, cacheWrite: 2.5 }],
	// Renamed and repriced since the sweep, checked 2026-10-08: the Go listing serves `space-bunny`, this row carried the free variant.
	// Long-form design notes: docs/dev/ai-layer.md
	["space-bunny", "Space Bunny", 1_048_576, 524_288, { input: 0.15, output: 0.6, cacheRead: 0.03, cacheWrite: 0 }],
];

// Long-form design notes: docs/dev/ai-layer.md
/** Where the money numbers come from: vendor pages, sweep dates, and the gateway exception. */
const BUILT_IN_MODELS: Model[] = [
	// Anthropic. 1M window from 4.6 on; adaptive thinking from 4.7 on (Haiku 4.5 stays on `extended`); every row states `thinkingMode`.
	// Long-form design notes: docs/dev/ai-layer.md
	// The 5.6 pair, released 2026-12-21: $4/$20 and $2/$10 with the 0.05x cache-read
	// regime, adaptive thinking always on, the full five-level effort ladder and the
	// same thinking-block conversation check as the 5.2 rows. Checked on release day.
	anthropicModel("claude-opus-5-6", "Claude Opus 5.6", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		thinkingBlockBinding: true,
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
		pricing: anthropicPricing(4, 20, 0.05),
	}),
	anthropicModel("claude-sonnet-5-6", "Claude Sonnet 5.6", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		thinkingBlockBinding: true,
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
		pricing: anthropicPricing(2, 10, 0.05),
	}),
	anthropicModel("claude-opus-5-5", "Claude Opus 5.5", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		// One of the models whose thinking blocks are checked against the
		// conversation that produced them; see `thinkingBlockBinding`.
		thinkingBlockBinding: true,
		// The 0.05x cache-read regime, between the 0.025x rows below and the
		// standard tenth everywhere else.
		pricing: anthropicPricing(4, 20, 0.05),
	}),
	// The 5.2 pair, checked 2026-11-09, the day it shipped. The prefix check now
	// runs on every account, not only those created after a date, so both rows
	// are flagged and both opt into dropping a block instead of failing the
	// request. Their pages are also the first to name all five effort rungs,
	// which is what `reasoningEfforts` is for.
	// Long-form design notes: docs/dev/ai-layer.md
	anthropicModel("claude-fable-5-2", "Claude Fable 5.2", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		thinkingBlockBinding: true,
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
		// Still the 0.025x regime, on the lower $8/$40 base.
		pricing: anthropicPricing(8, 40, 0.025),
	}),
	anthropicModel("claude-mythos-5-2", "Claude Mythos 5.2", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		thinkingBlockBinding: true,
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
		pricing: anthropicPricing(8, 40, 0.025),
	}),
	anthropicModel("claude-fable-5-1", "Claude Fable 5.1", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		thinkingBlockBinding: true,
		// One of the rows whose cache reads are not a tenth of input.
		pricing: anthropicPricing(10, 50, 0.025),
	}),
	// The check has returned an error on every Mythos 5.1 account since the
	// 5.2 notes were published, which is why this row is flagged too.
	anthropicModel("claude-mythos-5-1", "Claude Mythos 5.1", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		thinkingBlockBinding: true,
		pricing: anthropicPricing(10, 50, 0.025),
	}),
	// Fable 5 is legacy — still served, and still what a settings file may name.
	anthropicModel("claude-fable-5", "Claude Fable 5", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(10, 50),
	}),
	anthropicModel("claude-mythos-5", "Claude Mythos 5", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(10, 50),
	}),
	anthropicModel("claude-opus-5", "Claude Opus 5", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(5, 25),
	}),
	// The 4.6-generation rows: legacy, still served, and what a settings file
	// written before the 5 series names. Opus held its $5/$25 across the
	// generation; Sonnet 4.6 is still at the $3/$15 that Sonnet 5 cut to $2/$10.
	anthropicModel("claude-opus-4-8", "Claude Opus 4.8", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(5, 25),
	}),
	anthropicModel("claude-opus-4-7", "Claude Opus 4.7", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(5, 25),
	}),
	// The 4.6 pair is the one place the regime is a choice: both shapes are
	// accepted, `enabled` is deprecated, and the vendor's guidance is adaptive.
	anthropicModel("claude-opus-4-6", "Claude Opus 4.6", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(5, 25),
	}),
	// Sonnet 5.5, checked 2026-09-29: runs the thought-block check (default for accounts created on or after 2026-08-31); price unchanged from Sonnet 5.
	// Long-form design notes: docs/dev/ai-layer.md
	anthropicModel("claude-sonnet-5-5", "Claude Sonnet 5.5", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		// The third model that runs the prefix check. See `thinkingBlockBinding`.
		thinkingBlockBinding: true,
		pricing: anthropicPricing(2, 10),
	}),
	anthropicModel("claude-sonnet-5", "Claude Sonnet 5", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(2, 10),
	}),
	anthropicModel("claude-sonnet-4-6", "Claude Sonnet 4.6", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		pricing: anthropicPricing(3, 15),
	}),
	// A Haiku in name only: 1M/128K window, adaptive thinking, and the first Anthropic prompt-length band, $0.10/$0.50 at 100k input or under.
	// Long-form design notes: docs/dev/ai-layer.md
	anthropicModel("claude-haiku-5-5", "Claude Haiku 5.5", {
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		thinkingMode: "adaptive",
		// The fourth model that runs the prefix check. See `thinkingBlockBinding`.
		thinkingBlockBinding: true,
		pricing: anthropicPricing(0.1, 0.5),
	}),
	// The only row on the other regime: Haiku 4.5 rejects `adaptive` and is the
	// last model with a user-set thinking budget.
	anthropicModel("claude-haiku-4-5", "Claude Haiku 4.5", {
		contextWindow: 200_000,
		maxOutputTokens: 64_000,
		thinkingMode: "extended",
		pricing: anthropicPricing(1, 5),
	}),
	// The OpenAI-compatible half: `reasoning` is true only where "medium" is a documented value; DeepSeek carries peak rates.
	// Long-form design notes: docs/dev/ai-layer.md
	// DeepSeek's 2026-12-14 update of the flash row; window and output cap from the
	// updated listing, with the same peak rates the table pins.
	openAICompatModel("deepseek", DEEPSEEK_BASE, "DEEPSEEK_API_KEY", "deepseek-flash", "DeepSeek V4.1 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 393_216,
		reasoning: true,
		pricing: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
	}),
	openAICompatModel("deepseek", DEEPSEEK_BASE, "DEEPSEEK_API_KEY", "deepseek-v4-pro", "DeepSeek V4 Pro", {
		contextWindow: 1_000_000,
		maxOutputTokens: 384_000,
		reasoning: true,
		pricing: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
	}),
	// Kimi (Moonshot), international host; the China host is the `kimi-cn` block below; K2.x, K3 and K3.1 publish no output cap, only the "window minus prompt" rule.
	// K3.1 Pro entered on 2026-10-24, the day it shipped: the vendor's price table states 2/10 with 0.2 reads and a 2 write at the default five-minute tier,
	// the highspeed twin 4/20 with the same read and a 4 write, and both carry the family's 1M window and 131k default output. It always thinks (low/high/max,
	// default max), so `reasoning` stays false: "medium" is not a value this vendor takes.
	// Long-form design notes: docs/dev/ai-layer.md
	openAICompatModel("kimi", KIMI_BASE, "KIMI_API_KEY", "kimi-k3.1-pro", "Kimi K3.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["MOONSHOT_API_KEY"],
		pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
	}),
	openAICompatModel("kimi", KIMI_BASE, "KIMI_API_KEY", "kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["MOONSHOT_API_KEY"],
		pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
	}),
	openAICompatModel("kimi", KIMI_BASE, "KIMI_API_KEY", "kimi-k3", "Kimi K3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["MOONSHOT_API_KEY"],
		pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	}),
	openAICompatModel("kimi", KIMI_BASE, "KIMI_API_KEY", "kimi-k2.7-code", "Kimi K2.7 Code", {
		contextWindow: 262_144,
		maxOutputTokens: 32_768,
		apiKeyEnvFallbacks: ["MOONSHOT_API_KEY"],
		pricing: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 },
	}),
	openAICompatModel("kimi", KIMI_BASE, "KIMI_API_KEY", "kimi-k2.7-code-highspeed", "Kimi K2.7 Code HighSpeed", {
		contextWindow: 262_144,
		maxOutputTokens: 32_768,
		apiKeyEnvFallbacks: ["MOONSHOT_API_KEY"],
		pricing: { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 0 },
	}),
	openAICompatModel("kimi", KIMI_BASE, "KIMI_API_KEY", "kimi-k2.6", "Kimi K2.6", {
		contextWindow: 262_144,
		maxOutputTokens: 32_768,
		apiKeyEnvFallbacks: ["MOONSHOT_API_KEY"],
		pricing: { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 },
	}),
	// GLM (Z.AI). 5.4 leads the family on a 1M window and 131k output at the same
	// price as 5.3; 4.7 is the same price as 4.6 with a thinking mode that cannot
	// be turned off.
	openAICompatModel("glm", GLM_BASE, "GLM_API_KEY", "glm-5.4", "GLM-5.4", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	}),
	openAICompatModel("glm", GLM_BASE, "GLM_API_KEY", "glm-5.3", "GLM-5.3", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	}),
	openAICompatModel("glm", GLM_BASE, "GLM_API_KEY", "glm-5.3-flash", "GLM-5.3-Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
	}),
	// The 5.3 generation's answer to the 4.7 tier's FlashX, on the same 1M window the
	// rest of the 5.3 family carries. Where the 4.7 pair leaves a wide gap between
	// its tiers (4.7 at $0.60, 4.7-FlashX at $0.07), the 5.3 gap is narrow: 2.5x down
	// to the FlashX, against 9.3x down to the Flash. The cached rate holds the whole
	// family at about a fifth of input (0.075/0.37, next to 0.03/0.15 and 0.26/1.4).
	openAICompatModel("glm", GLM_BASE, "GLM_API_KEY", "glm-5.3-flashx", "GLM-5.3-FlashX", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.37, output: 1.25, cacheRead: 0.075, cacheWrite: 0 },
	}),
	openAICompatModel("glm", GLM_BASE, "GLM_API_KEY", "glm-4.7", "GLM-4.7", {
		contextWindow: 200_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
	}),
	openAICompatModel("glm", GLM_BASE, "GLM_API_KEY", "glm-4.7-flashx", "GLM-4.7-FlashX", {
		contextWindow: 200_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.07, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
	}),
	openAICompatModel("glm", GLM_BASE, "GLM_API_KEY", "glm-4.6", "GLM-4.6", {
		contextWindow: 200_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
	}),
	// OpenAI itself: the compat wire is OpenAI's, so only rows are needed; `gpt-5.3-codex` is absent on purpose, and `gpt-6.1-sol` halves one channel only.
	// Long-form design notes: docs/dev/ai-layer.md
	openAIResponsesModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6.1-sol", "GPT-6.1 Sol", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		// Published as supporting neither `minimal` nor `none`. Left off
		// `toolReasoningEffort` because that field is a statement about Chat
		// Completions — it exists to name the one effort at which a *different*
		// model keeps its tools on that wire, a constraint that does not exist
		// here. On Responses nothing forces an effort for tools, so the row
		// carries what this model does accept and the adapter omits the rest.
		reasoningEfforts: ["low", "medium", "high"],
		pricing: openAIPricing(2, 10, 0.1),
	}),
	// Base band; above a 272k-token prompt the vendor charges 2/7.5/0.1. Tools go through Responses, as on
	// `gpt-6.1-sol`. Published with `none` through `max` but not `minimal`; the row names the three levels the
	// Responses `reasoningEfforts` field can express. The vendor publishes no cache-write price, so it follows
	// `openAIPricing`'s 1.25x rule like every other first-party row.
	openAIResponsesModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6.1-terra", "GPT-6.1 Terra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		reasoningEfforts: ["low", "medium", "high"],
		pricing: openAIPricing(1, 5, 0.05),
	}),
	// GPT-6.2 Astra and Sol, released 2026-11-17. Both publish Chat Completions
	// and Responses, but tool calling is documented on Responses only, so both
	// rows use the Responses wire. Base bands 8/40/0.4 and 2/10/0.1; above a
	// 272k-token prompt input and cache double and output is 1.5x. The API
	// accepts low through max and rejects `none`.
	openAIResponsesModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6.2-astra", "GPT-6.2 Astra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
		pricing: openAIPricing(8, 40, 0.4),
	}),
	openAIResponsesModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6.2-sol", "GPT-6.2 Sol", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
		pricing: openAIPricing(2, 10, 0.1),
	}),
	// GPT-6.3 Astra, released 2026-12-11: both Responses and Chat Completions are
	// published, and this row keeps the compat wire of its gpt-6-astra sibling.
	// Base band 8/40/0.4; above a 272k-token prompt the vendor charges 16/60/0.8.
	openAICompatModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6.3-astra", "GPT-6.3 Astra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		pricing: openAIPricing(8, 40, 0.4),
	}),
	openAICompatModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6-astra", "GPT-6 Astra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		pricing: openAIPricing(10, 50, 1),
	}),
	// Sol and Luna are a price cut of the 5.6 tier, not a new family; both need `reasoning_effort: "none"` for tools on Chat Completions.
	// Long-form design notes: docs/dev/ai-layer.md
	openAICompatModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6-sol", "GPT-6 Sol", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		toolReasoningEffort: "none",
		pricing: openAIPricing(2, 10, 0.2),
	}),
	openAICompatModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-6-luna", "GPT-6 Luna", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		toolReasoningEffort: "none",
		pricing: openAIPricing(0.1, 0.5, 0.01),
	}),
	openAICompatModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-5.6-sol", "GPT-5.6 Sol", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		pricing: openAIPricing(4, 20, 0.4),
	}),
	openAICompatModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-5.6-terra", "GPT-5.6 Terra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		pricing: openAIPricing(2, 12, 0.2),
	}),
	openAICompatModel("openai", OPENAI_BASE, "OPENAI_API_KEY", "gpt-5.6-luna", "GPT-5.6 Luna", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: true,
		pricing: openAIPricing(0.2, 1.2, 0.02),
	}),
	// The ChatGPT subscription: the same vendor's models behind the subscription
	// door, off the backend's own catalog. The seven lite rows wrap their tools
	// in the request frame; GPT-5.5 does not. The catalog's three hidden slugs
	// (two daybreak variants, the auto-review model) are not registered, and the
	// max context ceiling its rows publish beyond 272k is for its own compaction
	// to spend, not a window this client may fill.
	chatGptModel("gpt-6.3-astra", "GPT-6.3 Astra", {
		contextWindow: 272_000,
		maxOutputTokens: 272_000,
		responsesLite: true,
	}),
	chatGptModel("gpt-6-astra", "GPT-6 Astra", { contextWindow: 272_000, maxOutputTokens: 272_000, responsesLite: true }),
	chatGptModel("gpt-6.1-sol", "GPT-6.1 Sol", { contextWindow: 272_000, maxOutputTokens: 272_000, responsesLite: true }),
	chatGptModel("gpt-6-sol", "GPT-6 Sol", { contextWindow: 272_000, maxOutputTokens: 272_000, responsesLite: true }),
	chatGptModel("gpt-6-luna", "GPT-6 Luna", { contextWindow: 272_000, maxOutputTokens: 272_000, responsesLite: true }),
	chatGptModel("gpt-5.6-sol", "GPT-5.6 Sol", { contextWindow: 272_000, maxOutputTokens: 272_000, responsesLite: true }),
	chatGptModel("gpt-5.6-terra", "GPT-5.6 Terra", {
		contextWindow: 272_000,
		maxOutputTokens: 272_000,
		responsesLite: true,
	}),
	chatGptModel("gpt-5.6-luna", "GPT-5.6 Luna", {
		contextWindow: 272_000,
		maxOutputTokens: 272_000,
		responsesLite: true,
	}),
	chatGptModel("gpt-5.5", "GPT-5.5", { contextWindow: 272_000, maxOutputTokens: 272_000 }),
	// Google, over its OpenAI-compatibility endpoint — which its docs still call
	// beta and which drops parameters it does not recognise, so these rows promise
	// a little less than a native integration would. The key page takes either
	// GEMINI_API_KEY or GOOGLE_API_KEY and gives GOOGLE_API_KEY precedence when
	// both are set — the order the rows below declare. 4 Carbon is the strongest
	// reasoning Gemini 4 — its page names complex software engineering, scientific
	// reasoning and cyber defense — 4 Argon its efficient frontier sibling, and 4
	// Hydrogen the fast execution model beside them, and Helium the high-volume
	// everyday row. Carbon and Argon state thinking at low/medium/high, Hydrogen
	// adds xhigh, Helium adds minimal. Carbon and Argon's promotional rates
	// doubled on 2026-12-01 to 4/20/0.2; Hydrogen and Helium carry flat
	// 1.50/7.50/0.075 cards. All four meter implicit caching only, so the write
	// channel is a structural zero; the output cap is the 65,536-token
	// synchronous segment, since the longer decode belongs to the background API
	// these rows do not speak. 3.8 Flash is the Flash Hydrogen succeeds and 3.1
	// Pro the only published Pro-tier Gemini 3; the Flash row carries the price
	// in force today, which its page says roughly doubles on 2027-01-01.
	openAICompatModel("google", GOOGLE_OPENAI_BASE, "GOOGLE_API_KEY", "gemini-4-carbon", "Gemini 4 Carbon", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		reasoning: true,
		apiKeyEnvFallbacks: ["GEMINI_API_KEY"],
		pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	}),
	openAICompatModel("google", GOOGLE_OPENAI_BASE, "GOOGLE_API_KEY", "gemini-4-argon", "Gemini 4 Argon", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		reasoning: true,
		apiKeyEnvFallbacks: ["GEMINI_API_KEY"],
		pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	}),
	openAICompatModel("google", GOOGLE_OPENAI_BASE, "GOOGLE_API_KEY", "gemini-4-hydrogen", "Gemini 4 Hydrogen", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		reasoning: true,
		apiKeyEnvFallbacks: ["GEMINI_API_KEY"],
		pricing: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	}),
	// Gemini Helium, released 2026-12-18: the fast, efficient model for high-volume
	// workloads and parallel subagents, at the same 1M/64k limits and flat
	// 1.50/7.50/0.075 rates as Hydrogen, with five thinking levels.
	openAICompatModel("google", GOOGLE_OPENAI_BASE, "GOOGLE_API_KEY", "gemini-helium", "Gemini Helium", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		reasoning: true,
		apiKeyEnvFallbacks: ["GEMINI_API_KEY"],
		pricing: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	}),
	openAICompatModel("google", GOOGLE_OPENAI_BASE, "GOOGLE_API_KEY", "gemini-3.8-flash", "Gemini 3.8 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		reasoning: true,
		apiKeyEnvFallbacks: ["GEMINI_API_KEY"],
		pricing: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
	}),
	openAICompatModel("google", GOOGLE_OPENAI_BASE, "GOOGLE_API_KEY", "gemini-3.1-pro-preview", "Gemini 3.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["GEMINI_API_KEY"],
		pricing: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
	}),
	// The Gemini subscription: the same vendor's models behind the Code Assist
	// door, off the id list its own client serves. Placed after the Google block
	// for the reason the ChatGPT block sits after the OpenAI one: a bare id both
	// catalogs carry must answer at the public API first, and only an id the
	// subscription alone serves routes there bare. The windows are the only
	// limits the catalog states — 1,048,576 across the Gemini rows and 256,000
	// for the two Gemma ones — and no output cap is stated anywhere, so the
	// output column carries the window.
	geminiCodeAssistModel("gemini-3.1-pro-preview", "Gemini 3.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemini-3.1-pro-preview-customtools", "Gemini 3.1 Pro (Custom Tools)", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemini-3-pro-preview", "Gemini 3 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemini-3-flash-preview", "Gemini 3 Flash Preview", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemini-3.5-flash", "Gemini 3.5 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemini-3.8-flash", "Gemini 3.8 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemini-2.5-pro", "Gemini 2.5 Pro", { contextWindow: 1_048_576, maxOutputTokens: 1_048_576 }),
	geminiCodeAssistModel("gemini-3-flash", "Gemini 3 Flash", { contextWindow: 1_048_576, maxOutputTokens: 1_048_576 }),
	geminiCodeAssistModel("gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
	}),
	geminiCodeAssistModel("gemma-4-31b-it", "Gemma 4 31B IT", { contextWindow: 256_000, maxOutputTokens: 256_000 }),
	geminiCodeAssistModel("gemma-4-26b-a4b-it", "Gemma 4 26B A4B IT", {
		contextWindow: 256_000,
		maxOutputTokens: 256_000,
	}),
	// MiniMax: seven rows; `maxOutputTokens` carries the window and both consumers clamp it; M4 and M3 have no cache-write rate, and 512k/tier premiums apply.
	// Long-form design notes: docs/dev/ai-layer.md
	// MiniMax M4 (2026-12-03) and M4-Highspeed (2026-12-14), on the existing
	// OpenAI-compatible host. The models are natively multimodal, always think,
	// and accept low/medium/high/xhigh/max effort; models.dev prices the pair at
	// 0.80/3.10/0.05 and 1.60/6.20/0.10 with a zero write channel. MiniMax states
	// no output cap, so the window fills the output column as it does below.
	openAICompatModel("minimax", MINIMAX_BASE, "MINIMAX_API_KEY", "minimax-m4", "minimax-M4", {
		contextWindow: 1_000_000,
		maxOutputTokens: 1_000_000,
		reasoning: true,
		pricing: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
	}),
	openAICompatModel("minimax", MINIMAX_BASE, "MINIMAX_API_KEY", "minimax-m4-highspeed", "minimax-M4-Highspeed", {
		contextWindow: 1_000_000,
		maxOutputTokens: 1_000_000,
		reasoning: true,
		pricing: { input: 1.6, output: 6.2, cacheRead: 0.1, cacheWrite: 0 },
	}),
	openAICompatModel("minimax", MINIMAX_BASE, "MINIMAX_API_KEY", "minimax-m3", "minimax-M3", {
		contextWindow: 1_000_000,
		maxOutputTokens: 1_000_000,
		pricing: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
	}),
	openAICompatModel("minimax", MINIMAX_BASE, "MINIMAX_API_KEY", "minimax-m2.7", "minimax-M2.7", {
		contextWindow: 204_800,
		maxOutputTokens: 204_800,
		pricing: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375 },
	}),
	openAICompatModel("minimax", MINIMAX_BASE, "MINIMAX_API_KEY", "minimax-m2.7-highspeed", "minimax-M2.7-highspeed", {
		contextWindow: 204_800,
		maxOutputTokens: 204_800,
		pricing: { input: 0.6, output: 2.4, cacheRead: 0.06, cacheWrite: 0.375 },
	}),
	openAICompatModel("minimax", MINIMAX_BASE, "MINIMAX_API_KEY", "minimax-m2.5", "minimax-M2.5", {
		contextWindow: 204_800,
		maxOutputTokens: 204_800,
		pricing: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
	}),
	openAICompatModel("minimax", MINIMAX_BASE, "MINIMAX_API_KEY", "minimax-m2.5-highspeed", "minimax-M2.5-highspeed", {
		contextWindow: 204_800,
		maxOutputTokens: 204_800,
		pricing: { input: 0.6, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375 },
	}),
	// M2.1 and M2 are absent on purpose (two generations behind); Mistral rows without a
	// published output cap carry the window in the output column, while the 5-series
	// rows state their own 256k cap and the Large 4 card price.
	// Long-form design notes: docs/dev/ai-layer.md
	openAICompatModel("mistral", MISTRAL_BASE, "MISTRAL_API_KEY", "mistral-5-flash", "Mistral 5 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 256_000,
		pricing: { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 },
	}),
	openAICompatModel("mistral", MISTRAL_BASE, "MISTRAL_API_KEY", "mistral-5-nano", "Mistral 5 Nano", {
		contextWindow: 1_048_576,
		maxOutputTokens: 256_000,
		pricing: { input: 0.105, output: 0.3, cacheRead: 0.0125, cacheWrite: 0 },
	}),
	openAICompatModel("mistral", MISTRAL_BASE, "MISTRAL_API_KEY", "mistral-large-4", "Mistral Large 4", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
		pricing: { input: 0.68, output: 2.09, cacheRead: 0.07, cacheWrite: 0 },
	}),
	openAICompatModel("mistral", MISTRAL_BASE, "MISTRAL_API_KEY", "mistral-large-2512", "Mistral Large 3", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		pricing: { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0 },
	}),
	openAICompatModel("mistral", MISTRAL_BASE, "MISTRAL_API_KEY", "mistral-medium-3-5", "Mistral Medium 3.5", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		pricing: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
	}),
	openAICompatModel("mistral", MISTRAL_BASE, "MISTRAL_API_KEY", "mistral-small-2603", "Mistral Small 4", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		pricing: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
	}),
	openAICompatModel("mistral", MISTRAL_BASE, "MISTRAL_API_KEY", "codestral-2508", "Codestral", {
		contextWindow: 131_072,
		maxOutputTokens: 131_072,
		pricing: { input: 0.3, output: 0.9, cacheRead: 0.03, cacheWrite: 0 },
	}),
	// Tencent TokenHub, the official API for the Hy generation. `hy4` is the GA
	// row and `hy4-preview` its 1,024,000-window predecessor; `hy3` is the
	// generation before them. TokenHub bills Guangzhou in CNY and publishes USD
	// figures for the international host, which is what these rows carry; a key
	// from another region names its host through `TENCENT_BASE_URL`. The
	// documented effort vocabulary for `hy4` is `none`/`high`, so `reasoning`
	// stays false — asking for `medium` is a value the endpoint may not take,
	// and `/think high` still sends the one it does. TokenHub also resells other
	// vendors' models; those rows are not here, because this provider id is meant
	// to mean Tencent's own models rather than become a second gateway.
	// Long-form design notes: docs/dev/ai-layer.md
	openAICompatModel("tencent", TOKENHUB_BASE, "TENCENT_API_KEY", "hy4", "Hy4", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["TOKENHUB_API_KEY"],
		pricing: { input: 0.834, output: 2.501, cacheRead: 0.042, cacheWrite: 0 },
	}),
	openAICompatModel("tencent", TOKENHUB_BASE, "TENCENT_API_KEY", "hy4-preview", "Hy4 preview", {
		contextWindow: 1_024_000,
		maxOutputTokens: 64_000,
		apiKeyEnvFallbacks: ["TOKENHUB_API_KEY"],
		pricing: { input: 0.834, output: 2.501, cacheRead: 0.042, cacheWrite: 0 },
	}),
	openAICompatModel("tencent", TOKENHUB_BASE, "TENCENT_API_KEY", "hy3", "Hy3", {
		contextWindow: 256_000,
		maxOutputTokens: 128_000,
		apiKeyEnvFallbacks: ["TOKENHUB_API_KEY"],
		pricing: { input: 0.14, output: 0.58, cacheRead: 0.035, cacheWrite: 0 },
	}),
	// Xiaomi MiMo, pay-as-you-go. Both V2.6 rows carry the family's 1M window and
	// 131k output cap; V2.5 retired on 2026-10-21 and is absent on purpose. The
	// official docs' sample names `MIMO_API_KEY`, and `XIAOMI_API_KEY` is the
	// convention much of the ecosystem uses, so both are accepted. The vendor
	// documents a thinking switch but no effort levels, so `reasoning` is false
	// and the request leaves the model at its own default.
	openAICompatModel("xiaomi", MIMO_BASE, "MIMO_API_KEY", "mimo-v2.6-flash", "MiMo-V2.6-Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["XIAOMI_API_KEY"],
		pricing: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
	}),
	openAICompatModel("xiaomi", MIMO_BASE, "MIMO_API_KEY", "mimo-v2.6-pro", "MiMo-V2.6-Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["XIAOMI_API_KEY"],
		pricing: { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 },
	}),
	// Kimi's China platform. Same six ids as the international rows above, with
	// the same default output caps; the platform bills in CNY and its keys do not
	// work on the international host. The USD figures are the international
	// list prices, which is the only USD price this vendor publishes — a session
	// on the China host is billed in CNY, and a declared `pricing` override is
	// how a user pins the exchange rate they actually pay.
	openAICompatModel("kimi-cn", KIMI_CN_BASE, "KIMI_CN_API_KEY", "kimi-k3.1-pro", "Kimi K3.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
	}),
	openAICompatModel("kimi-cn", KIMI_CN_BASE, "KIMI_CN_API_KEY", "kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
	}),
	openAICompatModel("kimi-cn", KIMI_CN_BASE, "KIMI_CN_API_KEY", "kimi-k3", "Kimi K3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	}),
	openAICompatModel("kimi-cn", KIMI_CN_BASE, "KIMI_CN_API_KEY", "kimi-k2.7-code", "Kimi K2.7 Code", {
		contextWindow: 262_144,
		maxOutputTokens: 32_768,
		pricing: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 },
	}),
	openAICompatModel(
		"kimi-cn",
		KIMI_CN_BASE,
		"KIMI_CN_API_KEY",
		"kimi-k2.7-code-highspeed",
		"Kimi K2.7 Code HighSpeed",
		{
			contextWindow: 262_144,
			maxOutputTokens: 32_768,
			pricing: { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 0 },
		},
	),
	openAICompatModel("kimi-cn", KIMI_CN_BASE, "KIMI_CN_API_KEY", "kimi-k2.6", "Kimi K2.6", {
		contextWindow: 262_144,
		maxOutputTokens: 32_768,
		pricing: { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 },
	}),
	// Kimi Code Plan, the membership rather than the open platform. Two regions,
	// two hosts, keys that do not cross. Every row is priced at zero for the
	// subscription reason the ChatGPT, Gemini and Ollama Cloud rows state: the
	// plan bills a membership and no per-token rate exists to transcribe. The
	// effort vocabulary is low/high/max, so `reasoning` is false for the reason
	// the first-party Kimi rows give. `kimi-for-coding` is the K2.8 Preview id
	// the plan's own model list serves.
	openAICompatModel("kimi-code", KIMI_CODE_BASE, "KIMI_CODE_API_KEY", "kimi-for-coding", "Kimi for Coding", {
		contextWindow: 1_048_576,
		maxOutputTokens: 32_768,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel(
		"kimi-code",
		KIMI_CODE_BASE,
		"KIMI_CODE_API_KEY",
		"kimi-for-coding-highspeed",
		"Kimi for Coding Highspeed",
		{
			contextWindow: 262_144,
			maxOutputTokens: 32_768,
			pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	),
	openAICompatModel("kimi-code", KIMI_CODE_BASE, "KIMI_CODE_API_KEY", "k3", "Kimi K3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("kimi-code", KIMI_CODE_BASE, "KIMI_CODE_API_KEY", "k3-256k", "Kimi K3 256K", {
		contextWindow: 262_144,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("kimi-code", KIMI_CODE_BASE, "KIMI_CODE_API_KEY", "k3.1-pro", "Kimi K3.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("kimi-code", KIMI_CODE_BASE, "KIMI_CODE_API_KEY", "k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("kimi-code", KIMI_CODE_BASE, "KIMI_CODE_API_KEY", "k3.2-flash", "Kimi K3.2 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("kimi-code-cn", KIMI_CODE_CN_BASE, "KIMI_CODE_CN_API_KEY", "kimi-for-coding", "Kimi for Coding", {
		contextWindow: 1_048_576,
		maxOutputTokens: 32_768,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel(
		"kimi-code-cn",
		KIMI_CODE_CN_BASE,
		"KIMI_CODE_CN_API_KEY",
		"kimi-for-coding-highspeed",
		"Kimi for Coding Highspeed",
		{
			contextWindow: 262_144,
			maxOutputTokens: 32_768,
			pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	),
	openAICompatModel("kimi-code-cn", KIMI_CODE_CN_BASE, "KIMI_CODE_CN_API_KEY", "k3", "Kimi K3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("kimi-code-cn", KIMI_CODE_CN_BASE, "KIMI_CODE_CN_API_KEY", "k3-256k", "Kimi K3 256K", {
		contextWindow: 262_144,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("kimi-code-cn", KIMI_CODE_CN_BASE, "KIMI_CODE_CN_API_KEY", "k3.1-pro", "Kimi K3.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel(
		"kimi-code-cn",
		KIMI_CODE_CN_BASE,
		"KIMI_CODE_CN_API_KEY",
		"k3.1-pro-highspeed",
		"Kimi K3.1 Pro Highspeed",
		{
			contextWindow: 1_048_576,
			maxOutputTokens: 131_072,
			pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	),
	openAICompatModel("kimi-code-cn", KIMI_CODE_CN_BASE, "KIMI_CODE_CN_API_KEY", "k3.2-flash", "Kimi K3.2 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	// Meta's Model API, the official home of the Muse family since `api.llama.com`
	// retired on 2026-07-06. The vendor's own sample reads `MODEL_API_KEY`; the
	// shorter `META_API_KEY` leads because it names the vendor the way every other
	// row here does, and the docs' name is the fallback. Every id carries the
	// family's 1M window and 131k output cap. The contributor tiers trade training
	// access for the lower rate and exist only for 1.2 and 1.3. No cache-write
	// rate is published, so that channel is a real zero. `reasoning: true`: the
	// model page states an effort vocabulary that includes `medium`, which is the
	// condition every other row in this table is held to.
	// Muse Ember 1.1, released 2026-12-08: the efficient reasoning row of the
	// family, with a 524k output cap and the contributor tiers' lower rate.
	openAICompatModel("meta", META_BASE, "META_API_KEY", "muse-ember-1.1", "Muse Ember 1.1", {
		contextWindow: 1_048_576,
		maxOutputTokens: 524_288,
		reasoning: true,
		apiKeyEnvFallbacks: ["MODEL_API_KEY"],
		pricing: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
	}),
	openAICompatModel("meta", META_BASE, "META_API_KEY", "muse-spark-1.1", "Muse Spark 1.1", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		reasoning: true,
		apiKeyEnvFallbacks: ["MODEL_API_KEY"],
		pricing: { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
	}),
	openAICompatModel("meta", META_BASE, "META_API_KEY", "muse-spark-1.2", "Muse Spark 1.2", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		reasoning: true,
		apiKeyEnvFallbacks: ["MODEL_API_KEY"],
		pricing: { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
	}),
	openAICompatModel("meta", META_BASE, "META_API_KEY", "muse-spark-1.2-contributor", "Muse Spark 1.2 Contributor", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		reasoning: true,
		apiKeyEnvFallbacks: ["MODEL_API_KEY"],
		pricing: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
	}),
	openAICompatModel("meta", META_BASE, "META_API_KEY", "muse-spark-1.3", "Muse Spark 1.3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		reasoning: true,
		apiKeyEnvFallbacks: ["MODEL_API_KEY"],
		pricing: { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
	}),
	openAICompatModel("meta", META_BASE, "META_API_KEY", "muse-spark-1.3-contributor", "Muse Spark 1.3 Contributor", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		reasoning: true,
		apiKeyEnvFallbacks: ["MODEL_API_KEY"],
		pricing: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
	}),
	openAICompatModel("meta", META_BASE, "META_API_KEY", "muse-wonder-1.0", "Muse Wonder 1.0", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		reasoning: true,
		apiKeyEnvFallbacks: ["MODEL_API_KEY"],
		pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	}),
	// Alibaba Cloud Model Studio (Bailian), the official Qwen API. The provider
	// stays on the China host; the prices are the vendor's published USD list
	// rates for the international host (the China host bills in CNY, and a
	// declared pricing override pins the exchange rate actually paid). The
	// list covers the current Qwen 3.5 through Qwen 4 chat, coder and VL rows.
	// The OpenAI-compatible wire exposes a thinking switch, but the vendor does
	// not state that it accepts our low/medium/high effort vocabulary, so every
	// row leaves `reasoning` false and sends nothing by default; `/think` still
	// sends a level the user names. The family table owns the prompt profile by
	// model id, and the provider fallback is `qwen` for rows whose id carries no
	// word.
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen4-max", "Qwen4 Max", {
		contextWindow: 1_000_000,
		maxOutputTokens: 262_144,
		pricing: { input: 1.413, output: 4.24, cacheRead: 0.071, cacheWrite: 1.767 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen4-35b-a3b", "Qwen4 35B-A3B", {
		contextWindow: 1_000_000,
		maxOutputTokens: 262_144,
		pricing: { input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0.075 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.8-max", "Qwen3.8 Max", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 2, output: 6, cacheRead: 0.25, cacheWrite: 2.5 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.8-flash", "Qwen3.8 Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.113, output: 0.382, cacheRead: 0.014, cacheWrite: 0.177 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.8-omni-flash", "Qwen3.8 Omni Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.7-max", "Qwen3.7 Max", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 3.125 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.7-plus", "Qwen3.7 Plus", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.276, output: 1.101, cacheRead: 0.056, cacheWrite: 0.344 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.7-flash", "Qwen3.7 Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 131_072,
		pricing: { input: 0.03, output: 0.13, cacheRead: 0.006, cacheWrite: 0.0375 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.6-plus", "Qwen3.6 Plus", {
		contextWindow: 1_000_000,
		maxOutputTokens: 65_536,
		pricing: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.625 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.6-flash", "Qwen3.6 Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 65_536,
		pricing: { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.3125 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.6-27b", "Qwen3.6 27B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		pricing: { input: 0.6, output: 3.6, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.6-35b-a3b", "Qwen3.6 35B-A3B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		pricing: { input: 0.375, output: 2.25, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.5-plus", "Qwen3.5 Plus", {
		contextWindow: 1_000_000,
		maxOutputTokens: 65_536,
		pricing: { input: 0.4, output: 2.4, cacheRead: 0, cacheWrite: 0.5 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.5-flash", "Qwen3.5 Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 65_536,
		pricing: { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.125 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.5-27b", "Qwen3.5 27B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		pricing: { input: 0.3, output: 2.4, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.5-35b-a3b", "Qwen3.5 35B-A3B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		pricing: { input: 0.25, output: 2, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.5-397b-a17b", "Qwen3.5 397B-A17B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		pricing: { input: 0.6, output: 3.6, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3.5-122b-a10b", "Qwen3.5 122B-A10B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		pricing: { input: 0.4, output: 3.2, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3-coder-flash", "Qwen3 Coder Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 65_536,
		pricing: { input: 0.3, output: 1.5, cacheRead: 0.06, cacheWrite: 0.375 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen3-vl-plus", "Qwen3-VL Plus", {
		contextWindow: 262_144,
		maxOutputTokens: 32_768,
		pricing: { input: 0.2, output: 1.6, cacheRead: 0.04, cacheWrite: 0.25 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen-plus", "Qwen Plus", {
		contextWindow: 1_000_000,
		maxOutputTokens: 32_768,
		pricing: { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0.5 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen-flash", "Qwen Flash", {
		contextWindow: 1_000_000,
		maxOutputTokens: 32_768,
		pricing: { input: 0.05, output: 0.4, cacheRead: 0.01, cacheWrite: 0.0625 },
	}),
	openAICompatModel("alibaba", ALIBABA_BASE, "DASHSCOPE_API_KEY", "qwen-max", "Qwen Max", {
		contextWindow: 32_768,
		maxOutputTokens: 8_192,
		pricing: { input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0 },
	}),
	// Volcengine Ark (火山方舟). The rows are ByteDance's own Seed/Doubao models;
	// Ark also resells DeepSeek, Kimi and GLM, but a first-party provider id
	// means the vendor's own family here, as TokenHub does. `ARK_API_KEY` is the
	// name the Ark SDKs use; `VOLCENGINE_API_KEY` is accepted as the second
	// spelling. The dated snapshots are model ids the Ark API takes directly.
	// The vendor exposes thinking controls but does not document our effort
	// vocabulary on this wire, so `reasoning` stays false.
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-2-2-turbo-261215", "Seed 2.2 Turbo", {
		contextWindow: 1_048_576,
		maxOutputTokens: 262_144,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.4477, output: 2.2382, cacheRead: 0.0224, cacheWrite: 0 },
	}),
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-evolving", "Seed Evolving", {
		contextWindow: 1_048_576,
		maxOutputTokens: 262_144,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.4477, output: 2.2382, cacheRead: 0.0224, cacheWrite: 0 },
	}),
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-2-1-pro-260915", "Seed 2.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 262_144,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.8983, output: 4.4915, cacheRead: 0.1797, cacheWrite: 0 },
	}),
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-2-1-lite-260915", "Seed 2.1 Lite", {
		contextWindow: 1_048_576,
		maxOutputTokens: 262_144,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.1198, output: 0.4042, cacheRead: 0.024, cacheWrite: 0 },
	}),
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-2-0-pro-260215", "Seed 2.0 Pro", {
		contextWindow: 262_144,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.475, output: 2.3749, cacheRead: 0.095, cacheWrite: 0 },
	}),
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-2-0-lite-260428", "Seed 2.0 Lite", {
		contextWindow: 262_144,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.0891, output: 0.5344, cacheRead: 0.0178, cacheWrite: 0 },
	}),
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-2-0-mini-260428", "Seed 2.0 Mini", {
		contextWindow: 262_144,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.0297, output: 0.2969, cacheRead: 0.0059, cacheWrite: 0 },
	}),
	openAICompatModel("volcengine", VOLCENGINE_BASE, "ARK_API_KEY", "doubao-seed-character-260628", "Seed Character", {
		contextWindow: 131_072,
		maxOutputTokens: 32_768,
		apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
		pricing: { input: 0.1188, output: 0.2969, cacheRead: 0.0238, cacheWrite: 0 },
	}),
	openAICompatModel(
		"volcengine",
		VOLCENGINE_BASE,
		"ARK_API_KEY",
		"doubao-seed-character-251128",
		"Seed Character 251128",
		{
			contextWindow: 131_072,
			maxOutputTokens: 32_768,
			apiKeyEnvFallbacks: ["VOLCENGINE_API_KEY"],
			pricing: { input: 0.1192, output: 0.2979, cacheRead: 0.0238, cacheWrite: 0 },
		},
	),
	// SiliconFlow (硅基流动). A hosted open-weights catalog rather than a model
	// vendor: the ids keep the upstream organization prefix (`Qwen/...`,
	// `deepseek-ai/...`, `zai-org/...`) because that is the id on SiliconFlow's
	// own wire; the family table reads the vendor word out of the prefix before
	// it falls back to the provider. The China host's USD-converted rates are
	// rounded to four decimals; the host publishes no cache-write rate, so that
	// channel is a real zero. `SILICONFLOW_CN_API_KEY` is accepted beside the
	// conventional `SILICONFLOW_API_KEY`. Thinking is not represented with our
	// effort vocabulary on this wire, so `reasoning` is false.
	openAICompatModel(
		"siliconflow",
		SILICONFLOW_BASE,
		"SILICONFLOW_API_KEY",
		"deepseek-ai/DeepSeek-V4-Pro",
		"DeepSeek V4 Pro",
		{
			contextWindow: 1_049_000,
			maxOutputTokens: 393_000,
			apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
			pricing: { input: 1.7934, output: 3.5867, cacheRead: 0.1494, cacheWrite: 0 },
		},
	),
	openAICompatModel(
		"siliconflow",
		SILICONFLOW_BASE,
		"SILICONFLOW_API_KEY",
		"deepseek-ai/DeepSeek-V4-Flash",
		"DeepSeek V4 Flash",
		{
			contextWindow: 1_000_000,
			maxOutputTokens: 384_000,
			apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
			pricing: { input: 0.4483, output: 1.345, cacheRead: 0.0448, cacheWrite: 0 },
		},
	),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "zai-org/GLM-5.3", "GLM-5.3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 1.1995, output: 4.1982, cacheRead: 0.2999, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "zai-org/GLM-5.3-Flash", "GLM-5.3-Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0.1199, output: 0.4198, cacheRead: 0.0345, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "zai-org/GLM-5.2", "GLM-5.2", {
		contextWindow: 1_049_000,
		maxOutputTokens: 262_000,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 1.1956, output: 4.1845, cacheRead: 0.2989, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "Qwen/Qwen3.8-27B", "Qwen3.8 27B", {
		contextWindow: 262_144,
		maxOutputTokens: 131_072,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0.4498, output: 1.7992, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "Qwen/Qwen3.6-27B", "Qwen3.6 27B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0.4498, output: 2.6988, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "Qwen/Qwen3.6-35B-A3B", "Qwen3.6 35B-A3B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0.269, output: 1.614, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "Qwen/Qwen3.5-27B", "Qwen3.5 27B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0.0897, output: 0.7173, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "Qwen/Qwen3.5-35B-A3B", "Qwen3.5 35B-A3B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0.0598, output: 0.4782, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "Qwen/Qwen3.5-9B", "Qwen3.5 9B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0.0747, output: 0.5978, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("siliconflow", SILICONFLOW_BASE, "SILICONFLOW_API_KEY", "Qwen/Qwen3.5-4B", "Qwen3.5 4B", {
		contextWindow: 262_144,
		maxOutputTokens: 65_536,
		apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel(
		"siliconflow",
		SILICONFLOW_BASE,
		"SILICONFLOW_API_KEY",
		"meituan-longcat/LongCat-2.0",
		"LongCat-2.0",
		{
			contextWindow: 1_048_576,
			maxOutputTokens: 131_072,
			apiKeyEnvFallbacks: ["SILICONFLOW_CN_API_KEY"],
			pricing: { input: 0.7497, output: 2.9987, cacheRead: 0.015, cacheWrite: 0 },
		},
	),
	// Ollama Cloud, in the host's own listing order — the one order its `tags`
	// page states, so the picker reads the way `ollama list` does. Every row is
	// priced at zero for the reason big-pickle is: the plan is a subscription,
	// and no per-token rate exists to transcribe. Each window is what the
	// model's own `show` page states; Ollama publishes no output cap, so like
	// the Mistral rows the window stands in for one. `reasoning` is read off
	// that page's thinking metadata rather than off a vendor habit: true where
	// asking "medium" lands on what the model does when nothing is asked — the
	// boolean thinking models that default on, and the gpt-oss pair whose
	// default IS medium — and false everywhere else. Gemma 4 is the row worth
	// naming: its boolean default is off, so a "medium" would switch thinking
	// on against its own default, which is exactly the mistake the flag exists
	// to prevent.
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "kimi-k3", "Kimi K3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "minimax-m3", "minimax-M3", {
		contextWindow: 512_000,
		maxOutputTokens: 512_000,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "mistral-large-4", "Mistral Large 4", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel(
		"ollama-cloud",
		OLLAMA_CLOUD_BASE,
		"OLLAMA_API_KEY",
		"deepseek-v4-pro:0813",
		"DeepSeek V4 Pro 0813",
		{
			contextWindow: 1_048_576,
			maxOutputTokens: 1_048_576,
			pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "gpt-oss:120b", "GPT-OSS 120B", {
		contextWindow: 131_072,
		maxOutputTokens: 131_072,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "kimi-k2.6", "Kimi K2.6", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "minimax-m2.7", "minimax-M2.7", {
		contextWindow: 196_608,
		maxOutputTokens: 196_608,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "nemotron-3-super", "Nemotron 3 Super", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "glm-5.2", "GLM-5.2", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "glm-5.3-flash", "GLM-5.3-Flash", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "kimi-k2.7-code", "Kimi K2.7 Code", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "nemotron-3-nano:30b", "Nemotron 3 Nano 30B", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "gemma4:31b", "Gemma 4 31B", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "glm-5.3", "GLM-5.3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 1_048_576,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "mistral-large-3:675b", "Mistral Large 3", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "nemotron-3-ultra", "Nemotron 3 Ultra", {
		contextWindow: 262_144,
		maxOutputTokens: 262_144,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	openAICompatModel("ollama-cloud", OLLAMA_CLOUD_BASE, "OLLAMA_API_KEY", "gpt-oss:20b", "GPT-OSS 20B", {
		contextWindow: 131_072,
		maxOutputTokens: 131_072,
		reasoning: true,
		pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}),
	// The gateway, last: two plans, two wires, four provider ids; `reasoning: false` everywhere (no documented thinking shape), plus the unpriced-id list.
	// Long-form design notes: docs/dev/ai-layer.md
	...OPENCODE_ZEN_MODELS.map(([id, name, contextWindow, maxOutputTokens, pricing]) =>
		anthropicCompatModel("opencode-zen", OPENCODE_ZEN_BASE, "OPENCODE_API_KEY", undefined, id, name, {
			contextWindow,
			maxOutputTokens,
			reasoning: false,
			pricing,
		}),
	),
	...OPENCODE_GO_MODELS.map(([id, name, contextWindow, maxOutputTokens, pricing]) =>
		anthropicCompatModel("opencode-go", OPENCODE_GO_BASE, "OPENCODE_API_KEY", undefined, id, name, {
			contextWindow,
			maxOutputTokens,
			reasoning: false,
			pricing,
		}),
	),
	...OPENCODE_ZEN_MODELS.map(([id, name, contextWindow, maxOutputTokens, pricing, toolReasoningEffort, toolCalling]) =>
		openAICompatModel("opencode-zen-oai", OPENCODE_ZEN_OAI_BASE, "OPENCODE_API_KEY", id, name, {
			contextWindow,
			maxOutputTokens,
			reasoning: false,
			toolReasoningEffort,
			...(toolCalling === false ? { toolCalling: false as const } : {}),
			pricing,
		}),
	),
	...OPENCODE_GO_MODELS.map(([id, name, contextWindow, maxOutputTokens, pricing, toolReasoningEffort]) =>
		openAICompatModel("opencode-go-oai", OPENCODE_GO_OAI_BASE, "OPENCODE_API_KEY", id, name, {
			contextWindow,
			maxOutputTokens,
			reasoning: false,
			toolReasoningEffort,
			pricing,
		}),
	),
	// OpenRouter, last: one host on OpenAI's wire, selling other vendors' models
	// under ids that spell the vendor first. Eighteen flagships, not a catalog — the
	// host lists hundreds, and the startup probe reads the rest out of its own
	// listing, which answers without a key while the calls these rows carry do
	// not. Swept 2026-10-12 from `https://openrouter.ai/api/v1/models`; the K3.1
	// Pro row joined on 2026-10-24, the Fable 5.2 row on 2026-11-09, and the
	// December releases on their ship dates. Cache columns are the host's own numbers, and where a row
	// differs from the vendor's own card the comment on the row says so. `reasoning: false`
	// everywhere: the listing names `reasoning_effort` among each id's accepted
	// parameters, but nothing there states what an effort maps to behind the
	// route, and a field left off leaves each model at the host's default.
	// `/think` still sends a level the user names.
	// The host's numbers equal the first-party row's, cache read included.
	openAICompatModel(
		"openrouter",
		OPENROUTER_BASE,
		"OPENROUTER_API_KEY",
		"anthropic/claude-fable-5.1",
		"Claude Fable 5.1",
		{
			contextWindow: 1_000_000,
			maxOutputTokens: 128_000,
			reasoning: false,
			pricing: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
		},
	),
	// The listing carried it on 2026-11-09, priced at the vendor's $8/$40 with
	// the host's own cache columns, which are the vendor's too.
	openAICompatModel(
		"openrouter",
		OPENROUTER_BASE,
		"OPENROUTER_API_KEY",
		"anthropic/claude-fable-5.2",
		"Claude Fable 5.2",
		{
			contextWindow: 1_000_000,
			maxOutputTokens: 128_000,
			reasoning: false,
			pricing: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
		},
	),
	// The 5.6 pair, released 2026-12-21, at the vendor's $4/$20 and $2/$10 with
	// the host's own 0.05x cache-read columns.
	openAICompatModel(
		"openrouter",
		OPENROUTER_BASE,
		"OPENROUTER_API_KEY",
		"anthropic/claude-opus-5.6",
		"Claude Opus 5.6",
		{
			contextWindow: 1_000_000,
			maxOutputTokens: 128_000,
			reasoning: false,
			pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
		},
	),
	openAICompatModel(
		"openrouter",
		OPENROUTER_BASE,
		"OPENROUTER_API_KEY",
		"anthropic/claude-sonnet-5.6",
		"Claude Sonnet 5.6",
		{
			contextWindow: 1_000_000,
			maxOutputTokens: 128_000,
			reasoning: false,
			pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		},
	),
	// The host's base is 0.15/0.6/0.003, doubled on DeepSeek's weekday peak
	// windows (01:00-04:00, 06:00-10:00 UTC); the peak band is pinned here, as
	// the first-party rows and the Zen row for this model do.
	openAICompatModel(
		"openrouter",
		OPENROUTER_BASE,
		"OPENROUTER_API_KEY",
		"deepseek/deepseek-v4.1-flash",
		"DeepSeek V4.1 Flash",
		{
			contextWindow: 1_048_576,
			maxOutputTokens: 393_216,
			reasoning: false,
			pricing: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
		},
	),
	// Base matches Google's own row; the host alone states a write rate (0.0417),
	// where the Google row's 0 stands for storage metered by the hour — a charge
	// this table cannot express.
	openAICompatModel(
		"openrouter",
		OPENROUTER_BASE,
		"OPENROUTER_API_KEY",
		"google/gemini-3.8-flash",
		"Gemini 3.8 Flash",
		{
			contextWindow: 1_048_576,
			maxOutputTokens: 65_536,
			reasoning: false,
			pricing: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.0417 },
		},
	),
	// Gemini Helium, released 2026-12-18, at the vendor's flat 1.50/7.50/0.075
	// rates with the host's zero write channel.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "google/gemini-helium", "Gemini Helium", {
		contextWindow: 1_048_576,
		maxOutputTokens: 65_536,
		reasoning: false,
		pricing: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	}),
	// Muse Ember 1.1, released 2026-12-08, at the host's own 524k output cap.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "meta/muse-ember-1.1", "Muse Ember 1.1", {
		contextWindow: 1_048_576,
		maxOutputTokens: 524_288,
		reasoning: false,
		pricing: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
	}),
	// MiniMax M4, released 2026-12-03, at the host's 1,048,576 window and its own
	// 262,144 output cap, matching the first-party 0.80/3.10/0.05 rates.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "minimax/minimax-m4", "MiniMax-M4", {
		contextWindow: 1_048_576,
		maxOutputTokens: 262_144,
		reasoning: false,
		pricing: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
	}),
	// Mistral 5, released 2026-12-17, at the host's discounted rates and its own
	// 262k output cap.
	openAICompatModel(
		"openrouter",
		OPENROUTER_BASE,
		"OPENROUTER_API_KEY",
		"mistralai/mistral-5-flash",
		"Mistral 5 Flash",
		{
			contextWindow: 1_048_576,
			maxOutputTokens: 262_144,
			reasoning: false,
			pricing: { input: 0.084, output: 0.24, cacheRead: 0.01, cacheWrite: 0 },
		},
	),
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "mistralai/mistral-5-nano", "Mistral 5 Nano", {
		contextWindow: 1_048_576,
		maxOutputTokens: 262_144,
		reasoning: false,
		pricing: { input: 0.042, output: 0.12, cacheRead: 0.005, cacheWrite: 0 },
	}),
	// The host's rate, not the vendor's: 0.73/10 against the Kimi row's 3/15, and
	// no write rate in the listing at all.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "moonshotai/kimi-k3", "Kimi K3", {
		contextWindow: 1_048_576,
		maxOutputTokens: 943_718,
		reasoning: false,
		pricing: { input: 0.73, output: 10, cacheRead: 0.55, cacheWrite: 0 },
	}),
	// The host's listing states the vendor's own figures here (2/10 with a 0.2 read) and no write rate, so the write channel is a real zero; the output cap is the host's 943,718.
	// Checked 2026-10-24, the day it shipped.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro", {
		contextWindow: 1_048_576,
		maxOutputTokens: 943_718,
		reasoning: false,
		pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
	}),
	// Base band; above a 272k-token prompt the host charges 4/15/0.2/5. The
	// first-party row is Responses-only — here the host's listing accepts `tools`
	// on this wire, and the host is the party these calls reach.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "openai/gpt-6.1-sol", "GPT-6.1 Sol", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: false,
		pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	}),
	// Base band; above a 272k-token prompt the host charges 2/7.5/0.1/2.5. As with
	// `openai/gpt-6.1-sol`, the host's listing accepts `tools` on this wire.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "openai/gpt-6.1-terra", "GPT-6.1 Terra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: false,
		pricing: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
	}),
	// GPT-6.2 Astra and Sol, released 2026-11-17: the host's base bands
	// 8/40/0.4/10 and 2/10/0.1/2.5, with the same 272k long-context step as the
	// first-party rows.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "openai/gpt-6.2-astra", "GPT-6.2 Astra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: false,
		pricing: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	}),
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "openai/gpt-6.2-sol", "GPT-6.2 Sol", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: false,
		pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	}),
	// GPT-6.3 Astra, released 2026-12-11: the host's base band 8/40/0.4/10, with
	// the same 272k long-context step as the first-party row.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "openai/gpt-6.3-astra", "GPT-6.3 Astra", {
		contextWindow: 1_050_000,
		maxOutputTokens: 128_000,
		reasoning: false,
		pricing: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	}),
	// The base band; above a 200k-token prompt the host charges 4/12/1. These
	// numbers are the Go plan's, not the Zen plan's — same model, two plans, two
	// rates — while the output cap is the host's own, 450k against the plans' 500k.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "x-ai/grok-4.7", "Grok 4.7", {
		contextWindow: 500_000,
		maxOutputTokens: 450_000,
		reasoning: false,
		pricing: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
	}),
	// GLM-5.4 at the host's 1M window and 0.26 cached read beside the same
	// 1.40/4.40/0 output as the first-party row.
	openAICompatModel("openrouter", OPENROUTER_BASE, "OPENROUTER_API_KEY", "z-ai/glm-5.4", "GLM-5.4", {
		contextWindow: 1_048_576,
		maxOutputTokens: 131_072,
		reasoning: false,
		pricing: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	}),
];

// Long-form design notes: docs/dev/ai-layer.md
/** Ids no row carries, and the row that answers to them now. */
const RETIRED_MODEL_IDS = new Map<string, string>([
	// Anthropic, by the replacement each notice named — a 4.6-generation id or
	// later in every case. The ids whose notice named a whole group's successors
	// rather than their own (claude-2.x and claude-3-sonnet) are left out: a
	// reference that fails loudly beats one forwarded to a guess.
	["claude-3-5-sonnet-20240620", "claude-sonnet-4-6"],
	["claude-3-5-sonnet-20241022", "claude-sonnet-4-6"],
	["claude-3-7-sonnet-20250219", "claude-sonnet-4-6"],
	["claude-sonnet-4-20250514", "claude-sonnet-4-6"],
	["claude-3-opus-20240229", "claude-opus-4-8"],
	["claude-opus-4-20250514", "claude-opus-4-8"],
	["claude-opus-4-1-20250805", "claude-opus-4-8"],
	["claude-3-5-haiku-20241022", "claude-haiku-4-5"],
	["claude-3-haiku-20240307", "claude-haiku-4-5"],
	// DeepSeek retired the chat/reasoner pair on 2026-07-24; both modes live on
	// under the flash id. The two V4 flash ids are different — the API still
	// answers them as compatibility aliases, at flash prices — but they name the
	// same row, so a reference to either resolves to it.
	["deepseek-chat", "deepseek-flash"],
	["deepseek-reasoner", "deepseek-flash"],
	["deepseek-v4-flash", "deepseek-flash"],
	["deepseek-v4-flash-vision-exp", "deepseek-flash"],
	// Kimi, where the line of succession ran twice. The K2 previews and K2.5 stay
	// in the family, since K2.6 is its surviving member at the price they had;
	// the moonshot-v1 ids have no survivor to land on and follow their notice to
	// K3, a far more expensive model than the one they named.
	["kimi-k2-0711-preview", "kimi-k2.6"],
	["kimi-k2-0905-preview", "kimi-k2.6"],
	["kimi-k2-turbo-preview", "kimi-k2.6"],
	["kimi-k2-thinking", "kimi-k2.6"],
	["kimi-k2-thinking-turbo", "kimi-k2.6"],
	["kimi-k2.5", "kimi-k2.6"],
	["moonshot-v1-8k", "kimi-k3"],
	["moonshot-v1-32k", "kimi-k3"],
	["moonshot-v1-128k", "kimi-k3"],
	["moonshot-v1-auto", "kimi-k3"],
	["moonshot-v1-8k-vision-preview", "kimi-k3"],
	["moonshot-v1-32k-vision-preview", "kimi-k3"],
	["moonshot-v1-128k-vision-preview", "kimi-k3"],
	["kimi-latest", "kimi-k3"],
	["kimi-thinking-preview", "kimi-k3"],
]);

const customModels = new Map<string, Model>();

/**
 * Prices declared in settings, by reference. The built-in table is a dated
 * snapshot of public list prices, and nobody's bill is the list price — a
 * gateway, a negotiated rate or a repriced model all make it wrong. A bare model
 * id applies to every provider serving it, the same way `resolveModel` reads a
 * bare id.
 */
const pricingOverrides = new Map<string, ModelPricing>();

export function setPricingOverride(reference: string, pricing: ModelPricing): void {
	pricingOverrides.set(reference, pricing);
}

export function clearPricingOverrides(): void {
	pricingOverrides.clear();
}

function withPricingOverride(model: Model): Model {
	const override = pricingOverrides.get(`${model.provider}/${model.id}`) ?? pricingOverrides.get(model.id);
	return override ? { ...model, pricing: override } : model;
}

/**
 * A provider from the settings file. The name is historical: the entry started
 * as an OpenAI-compatible endpoint and now names one of three wires, so a
 * spec without `api` still means the chat-completions one.
 */
export interface OpenAICompatibleProviderSpec {
	/** Provider key used in "provider/model" references. */
	id: string;
	baseUrl: string;
	/** Environment variable holding the API key. */
	apiKeyEnv: string;
	/** The wire this endpoint speaks; omitted means `openai-completions`. */
	api?: CustomProviderApiId;
	models: Array<{
		id: string;
		name?: string;
		contextWindow: number;
		maxOutputTokens: number;
		reasoning?: boolean;
		/** USD per million tokens; omitted means tokens are counted but not costed. */
		pricing?: ModelPricing;
	}>;
}

/** Register user-defined providers (from settings). */
export function registerOpenAICompatibleProvider(spec: OpenAICompatibleProviderSpec): void {
	const api = spec.api ?? ("openai-completions" satisfies ApiId);
	for (const m of spec.models) {
		customModels.set(`${spec.id}/${m.id}`, {
			id: m.id,
			name: m.name ?? m.id,
			api,
			provider: spec.id,
			baseUrl: spec.baseUrl,
			apiKeyEnv: spec.apiKeyEnv,
			contextWindow: m.contextWindow,
			maxOutputTokens: m.maxOutputTokens,
			reasoning: m.reasoning ?? false,
			pricing: m.pricing,
		});
	}
}

export function clearCustomModels(): void {
	customModels.clear();
}

/**
 * Providers whose catalog exists only in their own answer, keyed by provider.
 * No row can be written down ahead of time because nobody but the daemon knows
 * what is pulled. The entry below is a template, not a model: it is never
 * listed in `/model` and never resolves. It exists so the discovery probe and
 * `synthesizeModel` have the provider's wire and base URL to speak with.
 */
const dynamicProviders = new Map<string, Model>([
	[
		"ollama",
		{
			id: "local",
			name: "Ollama (local)",
			api: "openai-completions",
			provider: "ollama",
			baseUrl: OLLAMA_LOCAL_BASE,
			// No `apiKeyEnv`, and the absence is the statement: the local daemon
			// wants no key, which `missingApiKey` reads as nothing to miss.
			contextWindow: 0,
			maxOutputTokens: 0,
			reasoning: false,
			// The user's own hardware; there is no rate to transcribe.
			pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	],
]);

/** The template per provider whose catalog only discovery can state. */
export function dynamicProviderTemplates(): Model[] {
	return [...dynamicProviders.values()];
}

/**
 * A model a provider listed about itself. Only `id` is guaranteed: Anthropic's
 * models endpoint also reports a display name, a context window and an output
 * cap, Kimi's reports a window, and the rest report ids and nothing else.
 */
export interface DiscoveredModel {
	id: string;
	displayName?: string;
	contextWindow?: number;
	maxOutputTokens?: number;
	/**
	 * Whether the provider stated that this model thinks — Ollama's `show`
	 * reports it as a capability. Absent when the listing said nothing, which is
	 * not the same claim as `false`.
	 */
	reasoning?: boolean;
}

// Long-form design notes: docs/dev/ai-layer.md
/** What the providers said they serve, filled in once at startup. */
const providerCatalogue = new Map<string, Set<string>>();

// Long-form design notes: docs/dev/ai-layer.md
/** Limits a provider stated for an id, keyed "provider/id"; they beat the table. */
const liveLimits = new Map<string, { contextWindow?: number; maxOutputTokens?: number }>();

/** Models discovery added because a vendor serves one the table has never heard of. */
const discoveredModels = new Map<string, Model>();

/**
 * Conservative defaults for a model the provider listed without a window or
 * output cap. The row is still offered because the provider's own listing is
 * the authority on which ids exist; the picker marks the limits as assumed so
 * the number is not mistaken for a published fact.
 */
export const ASSUMED_DISCOVERED_CONTEXT_WINDOW = 32_768;
export const ASSUMED_DISCOVERED_MAX_OUTPUT_TOKENS = 8_192;

// Long-form design notes: docs/dev/ai-layer.md
/** Build a row from what the provider said; stated limits win, missing ones are assumed. */
function synthesizeModel(provider: string, discovered: DiscoveredModel): Model | undefined {
	const template =
		[...BUILT_IN_MODELS, ...customModels.values()].find((model) => model.provider === provider) ??
		dynamicProviders.get(provider);
	if (!template) return undefined;
	const assumed = discovered.contextWindow === undefined || discovered.maxOutputTokens === undefined;
	return {
		...template,
		id: discovered.id,
		name: discovered.displayName ?? discovered.id,
		contextWindow: discovered.contextWindow ?? ASSUMED_DISCOVERED_CONTEXT_WINDOW,
		maxOutputTokens: discovered.maxOutputTokens ?? ASSUMED_DISCOVERED_MAX_OUTPUT_TOKENS,
		...(assumed ? { limitsAssumed: true as const } : {}),
		// What the listing itself said about thinking, when it said anything; the
		// template's own flag stands otherwise, the way its wire and host do.
		...(discovered.reasoning !== undefined ? { reasoning: discovered.reasoning } : {}),
		pricing: undefined,
	};
}

// Long-form design notes: docs/dev/ai-layer.md
/** Record what one provider reported it serves; returns the ids gained and lost. */
export function setProviderCatalogue(
	provider: string,
	models: DiscoveredModel[],
	options?: { complete?: boolean },
): { added: string[]; dropped: string[] } {
	const prefix = `${provider}/`;
	const known = new Set(
		[...BUILT_IN_MODELS, ...customModels.values()]
			.filter((model) => model.provider === provider)
			.map((model) => model.id),
	);
	const before = new Set(
		[...discoveredModels.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)),
	);

	// Replace rather than merge: this is what the provider serves now.
	for (const key of [...liveLimits.keys()]) {
		if (key.startsWith(prefix)) liveLimits.delete(key);
	}
	for (const key of [...discoveredModels.keys()]) {
		if (key.startsWith(prefix)) discoveredModels.delete(key);
	}

	const ids = new Set<string>();
	const added: string[] = [];
	for (const model of models) {
		ids.add(model.id);
		// Either limit on its own is worth recording. The both-limits rule lives in
		// synthesizeModel, and it is about adding a row, not correcting one.
		const limits: { contextWindow?: number; maxOutputTokens?: number } = {};
		if (model.contextWindow !== undefined) limits.contextWindow = model.contextWindow;
		if (model.maxOutputTokens !== undefined) limits.maxOutputTokens = model.maxOutputTokens;
		if (limits.contextWindow !== undefined || limits.maxOutputTokens !== undefined) {
			liveLimits.set(prefix + model.id, limits);
		}
		if (known.has(model.id)) continue;
		// A previously discovered row is rebuilt from this answer rather than
		// skipped: a refreshing listing can change a model's stated limits or
		// name, and skipping it would also delete it from the catalog because the
		// old discovered row was cleared above.
		const synthesized = synthesizeModel(provider, model);
		if (!synthesized) continue;
		discoveredModels.set(prefix + model.id, synthesized);
		if (!before.has(model.id)) added.push(model.id);
	}

	// Only a complete, non-empty listing may hide anything.
	const hiding = options?.complete === true && ids.size > 0;
	if (hiding) providerCatalogue.set(provider, ids);
	else providerCatalogue.delete(provider);
	const dropped = hiding ? [...known, ...before].filter((id) => !ids.has(id)) : [];
	return { added, dropped };
}

/** Undo discovery, for tests that need to start from the table alone. */
export function clearDiscovery(): void {
	providerCatalogue.clear();
	liveLimits.clear();
	discoveredModels.clear();
}

function withLiveLimits(model: Model): Model {
	const limits = liveLimits.get(`${model.provider}/${model.id}`);
	if (!limits) return model;
	// Like the price override above: the stored entry names only the limits the
	// listing actually stated, which is what lets the table's other number stand.
	// The store is the only writer, so that is the invariant to keep.
	return { ...model, ...limits };
}

// Long-form design notes: docs/dev/ai-layer.md
/** Everything this process knows, including models a provider no longer lists. */
export function allModels(): Model[] {
	const models = [...BUILT_IN_MODELS, ...customModels.values(), ...discoveredModels.values()];
	if (liveLimits.size === 0 && pricingOverrides.size === 0) return models;
	return models.map(withLiveLimits).map(withPricingOverride);
}

/**
 * The models a user may choose: everything known, minus what a provider's own
 * listing has disowned. An enumeration — the `/model` picker — rather than a
 * lookup; `allModels` is what resolution is built on.
 */
export function listModels(): Model[] {
	const models = allModels();
	if (providerCatalogue.size === 0) return models;
	return models.filter((model) => providerCatalogue.get(model.provider)?.has(model.id) ?? true);
}

/**
 * Environment variable that overrides a provider's base URL, e.g.
 * `ANTHROPIC_BASE_URL` for the anthropic provider.
 */
export function baseUrlEnvVar(provider: string): string {
	return `${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BASE_URL`;
}

// Long-form design notes: docs/dev/ai-layer.md
/** Gateway providers that sell this bare id, for a "no such model, but it is here" hint. */
export function gatewayProvidersFor(reference: string): string[] {
	if (resolveModel(reference)) return [];
	return [
		...new Set(
			allModels()
				.filter((m) => m.id === reference)
				.map((m) => m.provider),
		),
	].filter((p) => GATEWAY_PROVIDERS.has(p));
}

/**
 * Point a model at a proxy or gateway via `<PROVIDER>_BASE_URL`.
 *
 * Applied on the `resolveModel` path so every consumer sees the redirected
 * URL: both provider adapters already build their client from `model.baseUrl`,
 * so nothing downstream needs to know an override happened.
 */
export function applyBaseUrlOverrides(model: Model): Model {
	const override = process.env[baseUrlEnvVar(model.provider)]?.trim();
	if (!override) return model;
	return { ...model, baseUrl: override };
}

/**
 * The API key for a model: `apiKeyEnv` first, then `apiKeyEnvFallbacks` in
 * order. Returns undefined when none of them is set, so callers can tell
 * "missing" apart from "empty" — and when the row names no variable at all,
 * which is a provider that takes requests without one.
 */
export function resolveApiKey(model: Model): string | undefined {
	for (const name of apiKeyEnvNames(model)) {
		const value = process.env[name];
		if (value) return value;
	}
	return undefined;
}

/** Env var names a model will accept its key from, in precedence order. */
export function apiKeyEnvNames(model: Model): string[] {
	return [model.apiKeyEnv, ...(model.apiKeyEnvFallbacks ?? [])].filter((name) => name !== undefined);
}

// Long-form design notes: docs/dev/ai-layer.md
/** A model whose key the environment does not hold; raised before a request is built. */
export class MissingApiKeyError extends Error {
	readonly provider: string;
	readonly envNames: string[];

	constructor(model: Model) {
		const envNames = apiKeyEnvNames(model);
		super(`Missing API key for ${model.provider}: set ${envNames.join(" or ")} in your environment.`);
		this.name = "MissingApiKeyError";
		this.provider = model.provider;
		this.envNames = envNames;
	}
}

// Long-form design notes: docs/dev/ai-layer.md
/** Resolve a `provider/model` or bare id reference; retired ids are tried once more. */
export function resolveModel(reference: string): Model | undefined {
	// A bare id means the vendor that makes the model, and only that vendor: a retired bare id stays retired, and an id no vendor carries resolves to nothing rather than to the gateway.
	// Long-form design notes: docs/dev/ai-layer.md
	if (!reference.includes("/")) {
		if (RETIRED_MODEL_IDS.has(reference)) return lookupReplacement(reference);
		const bare = lookupModel(reference);
		return bare && !GATEWAY_PROVIDERS.has(bare.provider) ? bare : undefined;
	}
	return lookupModel(reference) ?? lookupReplacement(reference);
}

function lookupModel(reference: string): Model | undefined {
	const slash = reference.indexOf("/");
	if (slash > 0) {
		const provider = reference.slice(0, slash);
		const id = reference.slice(slash + 1);
		const match = allModels().find((m) => m.provider === provider && m.id === id);
		return match ? applyBaseUrlOverrides(match) : undefined;
	}
	const matches = allModels().filter((m) => m.id === reference);
	return matches.length > 0 ? applyBaseUrlOverrides(matches[0]) : undefined;
}

/**
 * The model a retired id means now. A provider-qualified reference only counts
 * when it names the provider that serves the replacement: `deepseek/deepseek-chat`
 * is the id this table retired, while `gateway/deepseek-chat` is a model somebody
 * else may still be serving, and answering it with ours would be a guess.
 */
function lookupReplacement(reference: string): Model | undefined {
	const slash = reference.indexOf("/");
	const replacement = RETIRED_MODEL_IDS.get(slash > 0 ? reference.slice(slash + 1) : reference);
	if (!replacement) return undefined;
	const model = lookupModel(replacement);
	if (model && slash > 0 && model.provider !== reference.slice(0, slash)) return undefined;
	return model;
}
