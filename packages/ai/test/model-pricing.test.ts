/**
 * Prices on the model catalog.
 *
 * A catalog entry without a price is not a neutral omission: cost tracking
 * looks the price up and silently reports zero, so an unpriced model reads as a
 * free one. The Anthropic numbers are held to the published table; the
 * overridable path is held to precedence, because the point of declaring a price
 * is that it wins.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	clearCustomModels,
	clearDiscovery,
	clearPricingOverrides,
	gatewayProvidersFor,
	listModels,
	registerOpenAICompatibleProvider,
	resolveModel,
	setPricingOverride,
} from "../src/model.ts";
import { computeCost } from "../src/pricing.ts";

afterEach(() => {
	clearCustomModels();
	clearPricingOverrides();
});

/**
 * `<PROVIDER>_BASE_URL` redirects a model at resolve time, so a developer who runs
 * the app through a gateway has the whole catalog answering somewhere else. The
 * host test below reads resolved models, so every one of these is borrowed for
 * the duration — this file otherwise asserts the shipped table, and inheriting
 * the machine's configuration would make a developer's proxy a test failure. All
 * twenty-three, not just the one that happened to be set: the point is that no
 * machine can change the answer.
 *
 * The `finally` is the whole restore path, and deliberately not an `afterEach`
 * alongside the two lines above: `restoreEnv` only puts back what this function
 * borrowed, and this function always empties the map, so a hook calling it would
 * run against an empty map every time — a second mechanism that can only ever be
 * a no-op, which is one more thing to believe is load-bearing.
 */
const BASE_URL_VARS = [
	"ANTHROPIC_BASE_URL",
	"DEEPSEEK_BASE_URL",
	"KIMI_BASE_URL",
	"KIMI_CN_BASE_URL",
	"KIMI_CODE_BASE_URL",
	"KIMI_CODE_CN_BASE_URL",
	"GLM_BASE_URL",
	"OPENAI_BASE_URL",
	"CHATGPT_BASE_URL",
	"GEMINI_BASE_URL",
	"GOOGLE_BASE_URL",
	"MINIMAX_BASE_URL",
	"MISTRAL_BASE_URL",
	"TENCENT_BASE_URL",
	"MIMO_BASE_URL",
	"META_BASE_URL",
	"ALIBABA_BASE_URL",
	"VOLCENGINE_BASE_URL",
	"SILICONFLOW_BASE_URL",
	"OPENCODE_ZEN_BASE_URL",
	"OPENCODE_GO_BASE_URL",
	"OPENCODE_ZEN_OAI_BASE_URL",
	"OPENCODE_GO_OAI_BASE_URL",
	"OPENROUTER_BASE_URL",
	// Ollama's two roots are one pair: only the cloud one redirects a row this
	// file asserts, but the local daemon's variable redirects the same provider
	// family, and a borrowed pair is one line here rather than a debugging
	// session the day a local row appears.
	"OLLAMA_CLOUD_BASE_URL",
	"OLLAMA_BASE_URL",
];
const savedEnv = new Map<string, string | undefined>();

function restoreEnv(): void {
	for (const [name, original] of savedEnv) {
		if (original === undefined) delete process.env[name];
		else process.env[name] = original;
	}
	savedEnv.clear();
}

function withoutBaseUrlOverrides<T>(body: () => T): T {
	for (const name of BASE_URL_VARS) {
		if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
		delete process.env[name];
	}
	try {
		return body();
	} finally {
		restoreEnv();
	}
}

/** The catalog as shipped. Named rather than read off `listModels()`, which also
 * carries whatever custom providers other test files registered. */
const BUILT_IN_REFS = [
	"anthropic/claude-opus-5-6",
	"anthropic/claude-sonnet-5-6",
	"anthropic/claude-opus-5-5",
	"anthropic/claude-fable-5-2",
	"anthropic/claude-mythos-5-2",
	"anthropic/claude-fable-5-1",
	"anthropic/claude-mythos-5-1",
	"anthropic/claude-fable-5",
	"anthropic/claude-mythos-5",
	"anthropic/claude-opus-5",
	"anthropic/claude-opus-4-8",
	"anthropic/claude-opus-4-7",
	"anthropic/claude-opus-4-6",
	"anthropic/claude-sonnet-5-5",
	"anthropic/claude-sonnet-5",
	"anthropic/claude-sonnet-4-6",
	"anthropic/claude-haiku-5-5",
	"anthropic/claude-haiku-4-5",
	"deepseek/deepseek-flash",
	"deepseek/deepseek-v4-pro",
	"kimi/kimi-k3.1-pro",
	"kimi/kimi-k3.1-pro-highspeed",
	"kimi/kimi-k3",
	"kimi/kimi-k2.7-code",
	"kimi/kimi-k2.7-code-highspeed",
	"kimi/kimi-k2.6",
	"glm/glm-5.4",
	"glm/glm-5.3",
	"glm/glm-5.3-flash",
	"glm/glm-5.3-flashx",
	"glm/glm-4.7",
	"glm/glm-4.7-flashx",
	"glm/glm-4.6",
	"openai/gpt-6.1-sol",
	"openai/gpt-6.1-terra",
	"openai/gpt-6.2-astra",
	"openai/gpt-6.2-sol",
	"openai/gpt-6.3-astra",
	"openai/gpt-6-astra",
	"openai/gpt-6-sol",
	"openai/gpt-6-luna",
	"openai/gpt-5.6-sol",
	"openai/gpt-5.6-terra",
	"openai/gpt-5.6-luna",
	"chatgpt/gpt-6.3-astra",
	"chatgpt/gpt-6-astra",
	"chatgpt/gpt-6.1-sol",
	"chatgpt/gpt-6-sol",
	"chatgpt/gpt-6-luna",
	"chatgpt/gpt-5.6-sol",
	"chatgpt/gpt-5.6-terra",
	"chatgpt/gpt-5.6-luna",
	"chatgpt/gpt-5.5",
	"google/gemini-4-carbon",
	"google/gemini-4-argon",
	"google/gemini-4-hydrogen",
	"google/gemini-helium",
	"google/gemini-3.8-flash",
	"google/gemini-3.1-pro-preview",
	"gemini/gemini-3.1-pro-preview",
	"gemini/gemini-3.1-pro-preview-customtools",
	"gemini/gemini-3-pro-preview",
	"gemini/gemini-3-flash-preview",
	"gemini/gemini-3.5-flash",
	"gemini/gemini-3.8-flash",
	"gemini/gemini-2.5-pro",
	"gemini/gemini-3-flash",
	"gemini/gemini-3.1-flash-lite",
	"gemini/gemini-3.5-flash-lite",
	"gemini/gemma-4-31b-it",
	"gemini/gemma-4-26b-a4b-it",
	"minimax/minimax-m4",
	"minimax/minimax-m4-highspeed",
	"minimax/minimax-m3",
	"minimax/minimax-m2.7",
	"minimax/minimax-m2.7-highspeed",
	"minimax/minimax-m2.5",
	"minimax/minimax-m2.5-highspeed",
	"mistral/mistral-5-flash",
	"mistral/mistral-5-nano",
	"mistral/mistral-large-4",
	"mistral/mistral-large-2512",
	"mistral/mistral-medium-3-5",
	"mistral/mistral-small-2603",
	"mistral/codestral-2508",
	// Tencent TokenHub (Hunyuan's hy generation), Xiaomi MiMo, Kimi's China and
	// Code hosts, and Meta's Model API. Added 2026-11-05; the block order is the
	// order `BUILT_IN_MODELS` carries, which is the list's only rule.
	"tencent/hy4",
	"tencent/hy4-preview",
	"tencent/hy3",
	"xiaomi/mimo-v2.6-flash",
	"xiaomi/mimo-v2.6-pro",
	"kimi-cn/kimi-k3.1-pro",
	"kimi-cn/kimi-k3.1-pro-highspeed",
	"kimi-cn/kimi-k3",
	"kimi-cn/kimi-k2.7-code",
	"kimi-cn/kimi-k2.7-code-highspeed",
	"kimi-cn/kimi-k2.6",
	"kimi-code/kimi-for-coding",
	"kimi-code/kimi-for-coding-highspeed",
	"kimi-code/k3",
	"kimi-code/k3-256k",
	"kimi-code/k3.1-pro",
	"kimi-code/k3.1-pro-highspeed",
	"kimi-code/k3.2-flash",
	"kimi-code-cn/kimi-for-coding",
	"kimi-code-cn/kimi-for-coding-highspeed",
	"kimi-code-cn/k3",
	"kimi-code-cn/k3-256k",
	"kimi-code-cn/k3.1-pro",
	"kimi-code-cn/k3.1-pro-highspeed",
	"kimi-code-cn/k3.2-flash",
	"meta/muse-ember-1.1",
	"meta/muse-spark-1.1",
	"meta/muse-spark-1.2",
	"meta/muse-spark-1.2-contributor",
	"meta/muse-spark-1.3",
	"meta/muse-spark-1.3-contributor",
	"meta/muse-wonder-1.0",
	// Alibaba Cloud Model Studio (Bailian), Volcengine Ark, and SiliconFlow.
	// Added 2026-12-26; the block order is the order `BUILT_IN_MODELS` carries,
	// which is the list's only rule. Alibaba serves the Qwen family, Ark serves
	// ByteDance's Seed/Doubao family, and SiliconFlow hosts upstream open-weights
	// ids with their organization prefix intact.
	"alibaba/qwen4-max",
	"alibaba/qwen4-35b-a3b",
	"alibaba/qwen3.8-max",
	"alibaba/qwen3.8-flash",
	"alibaba/qwen3.8-omni-flash",
	"alibaba/qwen3.7-max",
	"alibaba/qwen3.7-plus",
	"alibaba/qwen3.7-flash",
	"alibaba/qwen3.6-plus",
	"alibaba/qwen3.6-flash",
	"alibaba/qwen3.6-27b",
	"alibaba/qwen3.6-35b-a3b",
	"alibaba/qwen3.5-plus",
	"alibaba/qwen3.5-flash",
	"alibaba/qwen3.5-27b",
	"alibaba/qwen3.5-35b-a3b",
	"alibaba/qwen3.5-397b-a17b",
	"alibaba/qwen3.5-122b-a10b",
	"alibaba/qwen3-coder-flash",
	"alibaba/qwen3-vl-plus",
	"alibaba/qwen-plus",
	"alibaba/qwen-flash",
	"alibaba/qwen-max",
	"volcengine/doubao-seed-2-2-turbo-261215",
	"volcengine/doubao-seed-evolving",
	"volcengine/doubao-seed-2-1-pro-260915",
	"volcengine/doubao-seed-2-1-lite-260915",
	"volcengine/doubao-seed-2-0-pro-260215",
	"volcengine/doubao-seed-2-0-lite-260428",
	"volcengine/doubao-seed-2-0-mini-260428",
	"volcengine/doubao-seed-character-260628",
	"volcengine/doubao-seed-character-251128",
	"siliconflow/deepseek-ai/DeepSeek-V4-Pro",
	"siliconflow/deepseek-ai/DeepSeek-V4-Flash",
	"siliconflow/zai-org/GLM-5.3",
	"siliconflow/zai-org/GLM-5.3-Flash",
	"siliconflow/zai-org/GLM-5.2",
	"siliconflow/Qwen/Qwen3.8-27B",
	"siliconflow/Qwen/Qwen3.6-27B",
	"siliconflow/Qwen/Qwen3.6-35B-A3B",
	"siliconflow/Qwen/Qwen3.5-27B",
	"siliconflow/Qwen/Qwen3.5-35B-A3B",
	"siliconflow/Qwen/Qwen3.5-9B",
	"siliconflow/Qwen/Qwen3.5-4B",
	"siliconflow/meituan-longcat/LongCat-2.0",
	// Ollama Cloud: the host's own listing order, swept 2026-10-12 from its
	// `tags` endpoint. A subscription plan, so every row is priced at zero —
	// nobody is billed per token — and none of them states an output cap, so
	// the window stands in for one, as the Mistral rows do.
	"ollama-cloud/kimi-k3",
	"ollama-cloud/minimax-m3",
	"ollama-cloud/mistral-large-4",
	"ollama-cloud/deepseek-v4-pro:0813",
	"ollama-cloud/deepseek-v4.1-flash",
	"ollama-cloud/gpt-oss:120b",
	"ollama-cloud/kimi-k2.6",
	"ollama-cloud/minimax-m2.7",
	"ollama-cloud/nemotron-3-super",
	"ollama-cloud/glm-5.2",
	"ollama-cloud/glm-5.3-flash",
	"ollama-cloud/kimi-k2.7-code",
	"ollama-cloud/nemotron-3-nano:30b",
	"ollama-cloud/gemma4:31b",
	"ollama-cloud/glm-5.3",
	"ollama-cloud/mistral-large-3:675b",
	"ollama-cloud/nemotron-3-ultra",
	"ollama-cloud/gpt-oss:20b",
	// The gateway: 95 Zen rows and 41 Go rows, each on both wires — 272 references,
	// in the order `BUILT_IN_MODELS` materializes them. The two plans are separate
	// transcriptions and neither was ever filled in from the other, which the
	// pairs below show: `deepseek-v4-pro` is 1.74/3.84 on Zen and 0.66/1.98 on Go,
	// and `grok-4.7` runs the other way at 1.4/4.2 against 2/6. Swept 2026-09-28
	// from models.dev, filtered against the gateway's own model listing, plus
	// `claude-sonnet-5-5` added 2026-09-29 on a re-check of both halves,
	// `gpt-6.1-sol` on 2026-09-30 the same way — Zen's listing serves it and
	// models.dev prices it, Go sells no `gpt-6.1-*` id at all — and
	// `claude-haiku-5-5` on 2026-10-08, Zen-only again: the Go listing carries no
	// Claude id at all — and nine rows on the same day's full re-check of both
	// halves: Zen's `mistral-large-4`, `exo-free`, `fledge-alpha-free`,
	// `ling-3.1-flash-free` and `muse-spark-1.2-contributor-free`, Go's `grok-4.5`,
	// `kimi-k2.6`, `qwen3.6-plus` and `qwen3.7-max`. The re-check also took two ids
	// off the unpriced list — `deepseek-v4-flash-free` and `mimo-v2.5-free` were
	// named there and Zen's listing no longer serves either. `kimi-k3.1-pro` joined
	// on 2026-10-24, the day it shipped: Go's listing serves it and models.dev
	// prices it at the vendor's figures; Zen's listing does not, so the Zen tables
	// stay silent, and the highspeed twin is first-party only.
	"opencode-zen/big-pickle",
	"opencode-zen/claude-fable-5",
	"opencode-zen/claude-fable-5-1",
	"opencode-zen/claude-fable-5-2",
	"opencode-zen/claude-haiku-4-5",
	"opencode-zen/claude-haiku-5-5",
	"opencode-zen/claude-opus-4-5",
	"opencode-zen/claude-opus-4-6",
	"opencode-zen/claude-opus-4-7",
	"opencode-zen/claude-opus-4-8",
	"opencode-zen/claude-opus-5",
	"opencode-zen/claude-opus-5-5",
	"opencode-zen/claude-opus-5-6",
	"opencode-zen/claude-sonnet-4",
	"opencode-zen/claude-sonnet-4-5",
	"opencode-zen/claude-sonnet-4-6",
	"opencode-zen/claude-sonnet-5",
	"opencode-zen/claude-sonnet-5-5",
	"opencode-zen/claude-sonnet-5-6",
	"opencode-zen/deepseek-v4-flash",
	"opencode-zen/deepseek-v4-flash-vision-exp",
	"opencode-zen/deepseek-v4-pro",
	"opencode-zen/deepseek-v4.1-flash",
	"opencode-zen/exo-free",
	"opencode-zen/fledge-alpha-free",
	"opencode-zen/gemini-3-flash",
	"opencode-zen/gemini-3.1-pro",
	"opencode-zen/gemini-3.5-flash",
	"opencode-zen/gemini-3.5-flash-lite",
	"opencode-zen/gemini-3.6-flash",
	"opencode-zen/gemini-3.7-flash",
	"opencode-zen/gemini-3.8-flash",
	"opencode-zen/gemini-helium",
	"opencode-zen/glm-5",
	"opencode-zen/glm-5.1",
	"opencode-zen/glm-5.2",
	"opencode-zen/glm-5.3",
	"opencode-zen/glm-5.3-fast",
	"opencode-zen/glm-5.3-flash",
	"opencode-zen/gpt-5",
	"opencode-zen/gpt-5-codex",
	"opencode-zen/gpt-5-nano",
	"opencode-zen/gpt-5.1",
	"opencode-zen/gpt-5.1-codex",
	"opencode-zen/gpt-5.1-codex-max",
	"opencode-zen/gpt-5.1-codex-mini",
	"opencode-zen/gpt-5.2",
	"opencode-zen/gpt-5.2-codex",
	"opencode-zen/gpt-5.3-codex",
	"opencode-zen/gpt-5.3-codex-spark",
	"opencode-zen/gpt-5.4",
	"opencode-zen/gpt-5.4-mini",
	"opencode-zen/gpt-5.4-nano",
	"opencode-zen/gpt-5.4-pro",
	"opencode-zen/gpt-5.5",
	"opencode-zen/gpt-5.5-pro",
	"opencode-zen/gpt-5.6-luna",
	"opencode-zen/gpt-5.6-sol",
	"opencode-zen/gpt-5.6-terra",
	"opencode-zen/gpt-6-astra",
	"opencode-zen/gpt-6-luna",
	"opencode-zen/gpt-6-sol",
	"opencode-zen/gpt-6.1-sol",
	"opencode-zen/gpt-6.2-astra",
	"opencode-zen/gpt-6.2-sol",
	"opencode-zen/gpt-6.3-astra",
	"opencode-zen/grok-4.5",
	"opencode-zen/grok-4.6",
	"opencode-zen/grok-4.7",
	"opencode-zen/grok-build-0.1",
	"opencode-zen/kimi-k2.5",
	"opencode-zen/kimi-k2.6",
	"opencode-zen/kimi-k2.7-code",
	"opencode-zen/kimi-k3",
	"opencode-zen/kimi-k3.1-pro-fast",
	"opencode-zen/ling-3.0-flash-fin-free",
	"opencode-zen/ling-3.1-flash-free",
	"opencode-zen/longcat-2.5-preview-free",
	"opencode-zen/mimo-v2.6-flash-free",
	"opencode-zen/minimax-m2.5",
	"opencode-zen/minimax-m2.7",
	"opencode-zen/minimax-m3",
	"opencode-zen/mistral-large-4",
	"opencode-zen/muse-ember-1.1",
	"opencode-zen/muse-spark-1.2",
	"opencode-zen/muse-spark-1.2-contributor-free",
	"opencode-zen/muse-spark-1.3",
	"opencode-zen/muse-spark-1.3-contributor-free",
	"opencode-zen/nemotron-3-ultra-free",
	"opencode-zen/nemotron-3.5-lightning-free",
	"opencode-zen/qwen3.5-plus",
	"opencode-zen/qwen3.6-plus",
	"opencode-zen/qwen3.8-flash",
	"opencode-zen/qwen3.8-max",
	"opencode-zen/space-bunny-free",
	"opencode-go/deepseek-v4-flash",
	"opencode-go/deepseek-v4-flash-vision-exp",
	"opencode-go/deepseek-v4-pro",
	"opencode-go/deepseek-v4.1-flash",
	"opencode-go/glm-5.2",
	"opencode-go/glm-5.3",
	"opencode-go/glm-5.3-fast",
	"opencode-go/glm-5.3-flash",
	"opencode-go/glm-5.4",
	"opencode-go/gpt-5.6-luna",
	"opencode-go/gpt-6-luna",
	"opencode-go/grok-4.5",
	"opencode-go/grok-4.6",
	"opencode-go/grok-4.7",
	"opencode-go/hy3",
	"opencode-go/hy4",
	"opencode-go/hy4-preview",
	"opencode-go/kimi-k2.6",
	"opencode-go/kimi-k2.7-code",
	"opencode-go/kimi-k3",
	"opencode-go/kimi-k3.1-pro",
	"opencode-go/kimi-k3.1-pro-fast",
	"opencode-go/kimi-k3.2-flash",
	"opencode-go/longcat-2.0",
	"opencode-go/longcat-2.5-preview-free",
	"opencode-go/mimo-v2.5",
	"opencode-go/mimo-v2.5-pro",
	"opencode-go/mimo-v2.6-flash",
	"opencode-go/mimo-v2.6-pro",
	"opencode-go/minimax-m2.7",
	"opencode-go/minimax-m3",
	"opencode-go/minimax-m4",
	"opencode-go/muse-ember-1.1",
	"opencode-go/muse-spark-1.2-contributor",
	"opencode-go/muse-spark-1.3-contributor",
	"opencode-go/qwen3.6-plus",
	"opencode-go/qwen3.7-max",
	"opencode-go/qwen3.7-plus",
	"opencode-go/qwen3.8-flash",
	"opencode-go/qwen3.8-max",
	"opencode-go/space-bunny",
	"opencode-zen-oai/big-pickle",
	"opencode-zen-oai/claude-fable-5",
	"opencode-zen-oai/claude-fable-5-1",
	"opencode-zen-oai/claude-fable-5-2",
	"opencode-zen-oai/claude-haiku-4-5",
	"opencode-zen-oai/claude-haiku-5-5",
	"opencode-zen-oai/claude-opus-4-5",
	"opencode-zen-oai/claude-opus-4-6",
	"opencode-zen-oai/claude-opus-4-7",
	"opencode-zen-oai/claude-opus-4-8",
	"opencode-zen-oai/claude-opus-5",
	"opencode-zen-oai/claude-opus-5-5",
	"opencode-zen-oai/claude-opus-5-6",
	"opencode-zen-oai/claude-sonnet-4",
	"opencode-zen-oai/claude-sonnet-4-5",
	"opencode-zen-oai/claude-sonnet-4-6",
	"opencode-zen-oai/claude-sonnet-5",
	"opencode-zen-oai/claude-sonnet-5-5",
	"opencode-zen-oai/claude-sonnet-5-6",
	"opencode-zen-oai/deepseek-v4-flash",
	"opencode-zen-oai/deepseek-v4-flash-vision-exp",
	"opencode-zen-oai/deepseek-v4-pro",
	"opencode-zen-oai/deepseek-v4.1-flash",
	"opencode-zen-oai/exo-free",
	"opencode-zen-oai/fledge-alpha-free",
	"opencode-zen-oai/gemini-3-flash",
	"opencode-zen-oai/gemini-3.1-pro",
	"opencode-zen-oai/gemini-3.5-flash",
	"opencode-zen-oai/gemini-3.5-flash-lite",
	"opencode-zen-oai/gemini-3.6-flash",
	"opencode-zen-oai/gemini-3.7-flash",
	"opencode-zen-oai/gemini-3.8-flash",
	"opencode-zen-oai/gemini-helium",
	"opencode-zen-oai/glm-5",
	"opencode-zen-oai/glm-5.1",
	"opencode-zen-oai/glm-5.2",
	"opencode-zen-oai/glm-5.3",
	"opencode-zen-oai/glm-5.3-fast",
	"opencode-zen-oai/glm-5.3-flash",
	"opencode-zen-oai/gpt-5",
	"opencode-zen-oai/gpt-5-codex",
	"opencode-zen-oai/gpt-5-nano",
	"opencode-zen-oai/gpt-5.1",
	"opencode-zen-oai/gpt-5.1-codex",
	"opencode-zen-oai/gpt-5.1-codex-max",
	"opencode-zen-oai/gpt-5.1-codex-mini",
	"opencode-zen-oai/gpt-5.2",
	"opencode-zen-oai/gpt-5.2-codex",
	"opencode-zen-oai/gpt-5.3-codex",
	"opencode-zen-oai/gpt-5.3-codex-spark",
	"opencode-zen-oai/gpt-5.4",
	"opencode-zen-oai/gpt-5.4-mini",
	"opencode-zen-oai/gpt-5.4-nano",
	"opencode-zen-oai/gpt-5.4-pro",
	"opencode-zen-oai/gpt-5.5",
	"opencode-zen-oai/gpt-5.5-pro",
	"opencode-zen-oai/gpt-5.6-luna",
	"opencode-zen-oai/gpt-5.6-sol",
	"opencode-zen-oai/gpt-5.6-terra",
	"opencode-zen-oai/gpt-6-astra",
	"opencode-zen-oai/gpt-6-luna",
	"opencode-zen-oai/gpt-6-sol",
	"opencode-zen-oai/gpt-6.1-sol",
	"opencode-zen-oai/gpt-6.2-astra",
	"opencode-zen-oai/gpt-6.2-sol",
	"opencode-zen-oai/gpt-6.3-astra",
	"opencode-zen-oai/grok-4.5",
	"opencode-zen-oai/grok-4.6",
	"opencode-zen-oai/grok-4.7",
	"opencode-zen-oai/grok-build-0.1",
	"opencode-zen-oai/kimi-k2.5",
	"opencode-zen-oai/kimi-k2.6",
	"opencode-zen-oai/kimi-k2.7-code",
	"opencode-zen-oai/kimi-k3",
	"opencode-zen-oai/kimi-k3.1-pro-fast",
	"opencode-zen-oai/ling-3.0-flash-fin-free",
	"opencode-zen-oai/ling-3.1-flash-free",
	"opencode-zen-oai/longcat-2.5-preview-free",
	"opencode-zen-oai/mimo-v2.6-flash-free",
	"opencode-zen-oai/minimax-m2.5",
	"opencode-zen-oai/minimax-m2.7",
	"opencode-zen-oai/minimax-m3",
	"opencode-zen-oai/mistral-large-4",
	"opencode-zen-oai/muse-ember-1.1",
	"opencode-zen-oai/muse-spark-1.2",
	"opencode-zen-oai/muse-spark-1.2-contributor-free",
	"opencode-zen-oai/muse-spark-1.3",
	"opencode-zen-oai/muse-spark-1.3-contributor-free",
	"opencode-zen-oai/nemotron-3-ultra-free",
	"opencode-zen-oai/nemotron-3.5-lightning-free",
	"opencode-zen-oai/qwen3.5-plus",
	"opencode-zen-oai/qwen3.6-plus",
	"opencode-zen-oai/qwen3.8-flash",
	"opencode-zen-oai/qwen3.8-max",
	"opencode-zen-oai/space-bunny-free",
	"opencode-go-oai/deepseek-v4-flash",
	"opencode-go-oai/deepseek-v4-flash-vision-exp",
	"opencode-go-oai/deepseek-v4-pro",
	"opencode-go-oai/deepseek-v4.1-flash",
	"opencode-go-oai/glm-5.2",
	"opencode-go-oai/glm-5.3",
	"opencode-go-oai/glm-5.3-fast",
	"opencode-go-oai/glm-5.3-flash",
	"opencode-go-oai/glm-5.4",
	"opencode-go-oai/gpt-5.6-luna",
	"opencode-go-oai/gpt-6-luna",
	"opencode-go-oai/grok-4.5",
	"opencode-go-oai/grok-4.6",
	"opencode-go-oai/grok-4.7",
	"opencode-go-oai/hy3",
	"opencode-go-oai/hy4",
	"opencode-go-oai/hy4-preview",
	"opencode-go-oai/kimi-k2.6",
	"opencode-go-oai/kimi-k2.7-code",
	"opencode-go-oai/kimi-k3",
	"opencode-go-oai/kimi-k3.1-pro",
	"opencode-go-oai/kimi-k3.1-pro-fast",
	"opencode-go-oai/kimi-k3.2-flash",
	"opencode-go-oai/longcat-2.0",
	"opencode-go-oai/longcat-2.5-preview-free",
	"opencode-go-oai/mimo-v2.5",
	"opencode-go-oai/mimo-v2.5-pro",
	"opencode-go-oai/mimo-v2.6-flash",
	"opencode-go-oai/mimo-v2.6-pro",
	"opencode-go-oai/minimax-m2.7",
	"opencode-go-oai/minimax-m3",
	"opencode-go-oai/minimax-m4",
	"opencode-go-oai/muse-ember-1.1",
	"opencode-go-oai/muse-spark-1.2-contributor",
	"opencode-go-oai/muse-spark-1.3-contributor",
	"opencode-go-oai/qwen3.6-plus",
	"opencode-go-oai/qwen3.7-max",
	"opencode-go-oai/qwen3.7-plus",
	"opencode-go-oai/qwen3.8-flash",
	"opencode-go-oai/qwen3.8-max",
	"opencode-go-oai/space-bunny",
	// OpenRouter's twenty, in the table's own order: the sweep described beside
	// the rows in `model.ts`.
	"openrouter/anthropic/claude-fable-5.1",
	"openrouter/anthropic/claude-fable-5.2",
	"openrouter/anthropic/claude-opus-5.6",
	"openrouter/anthropic/claude-sonnet-5.6",
	"openrouter/deepseek/deepseek-v4.1-flash",
	"openrouter/google/gemini-3.8-flash",
	"openrouter/google/gemini-helium",
	"openrouter/meta/muse-ember-1.1",
	"openrouter/minimax/minimax-m4",
	"openrouter/mistralai/mistral-5-flash",
	"openrouter/mistralai/mistral-5-nano",
	"openrouter/moonshotai/kimi-k3",
	"openrouter/moonshotai/kimi-k3.1-pro",
	"openrouter/openai/gpt-6.1-sol",
	"openrouter/openai/gpt-6.1-terra",
	"openrouter/openai/gpt-6.2-astra",
	"openrouter/openai/gpt-6.2-sol",
	"openrouter/openai/gpt-6.3-astra",
	"openrouter/x-ai/grok-4.7",
	"openrouter/z-ai/glm-5.4",
];

/**
 * The four providers that are a gateway rather than a vendor, named once because
 * four separate tests now have to carve them out. Resolved through `resolveModel`
 * and not by splitting the reference: a retired id under a bare reference resolves
 * to its replacement at some *first-party* provider, so `startsWith` would put
 * `deepseek-v4-flash` in the reseller set and quietly exempt the first-party rows
 * the carve-out exists to keep in scope.
 */
const RESELLER_PROVIDERS = new Set(["opencode-zen", "opencode-go", "opencode-zen-oai", "opencode-go-oai"]);

function isReseller(ref: string): boolean {
	return RESELLER_PROVIDERS.has(resolveModel(ref)?.provider ?? "");
}

/** A row whose output budget is its whole window, whatever that means for it. */
function isWholeWindowOutput(ref: string): boolean {
	const model = resolveModel(ref);
	return model?.maxOutputTokens === model?.contextWindow;
}

describe("the built-in catalog", () => {
	test("every row in the table is named above, in the table's own order", () => {
		// The list at the top is hand-written and every assertion in this file is
		// built on it. That is the point — a list read off `listModels()` would
		// assert the table against itself — but it is also the hole: a row added
		// to `BUILT_IN_MODELS` and not to the list makes every check here pass
		// while checking less than it did the day before, which is how the Ollama
		// Cloud rows were added before this test existed. This closes it.
		clearCustomModels();
		clearDiscovery();
		const shipped = listModels().map((model) => `${model.provider}/${model.id}`);
		expect(shipped).toEqual(BUILT_IN_REFS);
	});

	test("the new direct providers claim their bare ids before the gateways do", () => {
		expect(resolveModel("qwen3.8-max")?.provider).toBe("alibaba");
		expect(resolveModel("qwen3.6-plus")?.provider).toBe("alibaba");
		expect(resolveModel("doubao-seed-2-2-turbo-261215")?.provider).toBe("volcengine");
		expect(resolveModel("siliconflow/deepseek-ai/DeepSeek-V4-Pro")?.provider).toBe("siliconflow");
	});

	test("every model carries a price", () => {
		// An unpriced catalog entry reads as a free model: the cost tracker looks
		// the price up, finds nothing, and adds zero to a total nobody questions.
		const unpriced = BUILT_IN_REFS.filter((ref) => !resolveModel(ref)?.pricing);
		expect(unpriced).toEqual([]);
	});

	test("Anthropic prices are the published list rates", () => {
		// Opus 5.5 is the third cache-read regime and the reason the multiplier is
		// a parameter: this one reads at 0.05x, between the 0.025x pair below and
		// the tenth everywhere else. Its write rate is the standard 1.25x input.
		// Every row here also carries the one-hour bucket's write rate — 2x input —
		// which is what Anthropic charges for it against the 1.25x default.
		expect(resolveModel("anthropic/claude-opus-5-5")?.pricing).toEqual({
			input: 4,
			output: 20,
			cacheRead: 0.2,
			cacheWrite: 5,
			cacheWrite1h: 8,
		});
		// The 5.2 pair keeps the 0.025x read multiplier on a lower $8/$40 base,
		// and the standard 1.25x write and 2x one-hour write follow from it.
		expect(resolveModel("anthropic/claude-fable-5-2")?.pricing).toEqual({
			input: 8,
			output: 40,
			cacheRead: 0.2,
			cacheWrite: 10,
			cacheWrite1h: 16,
		});
		expect(resolveModel("anthropic/claude-mythos-5-2")?.pricing).toEqual({
			input: 8,
			output: 40,
			cacheRead: 0.2,
			cacheWrite: 10,
			cacheWrite1h: 16,
		});
		// Fable 5.1 is the previous Fable, and one of the models in the catalog
		// whose cache reads are billed at 0.025x input rather than 0.1x.
		expect(resolveModel("anthropic/claude-fable-5-1")?.pricing).toEqual({
			input: 10,
			output: 50,
			cacheRead: 0.25,
			cacheWrite: 12.5,
			cacheWrite1h: 20,
		});
		// Mythos 5.1 is the other, and Mythos 5 is not: the 0.025x rate followed
		// the ".1" releases, so the pair is where a copy-paste error would hide.
		// The 5.2 pair above carries the same multiplier on a different base,
		// which is exactly the kind of copy that can carry the wrong number.
		expect(resolveModel("anthropic/claude-mythos-5-1")?.pricing).toEqual({
			input: 10,
			output: 50,
			cacheRead: 0.25,
			cacheWrite: 12.5,
			cacheWrite1h: 20,
		});
		expect(resolveModel("anthropic/claude-mythos-5")?.pricing).toEqual({
			input: 10,
			output: 50,
			cacheRead: 1,
			cacheWrite: 12.5,
			cacheWrite1h: 20,
		});
		// Fable 5 is legacy — still served, still on the standard read multiplier.
		expect(resolveModel("anthropic/claude-fable-5")?.pricing).toEqual({
			input: 10,
			output: 50,
			cacheRead: 1,
			cacheWrite: 12.5,
			cacheWrite1h: 20,
		});
		expect(resolveModel("anthropic/claude-opus-5")?.pricing).toEqual({
			input: 5,
			output: 25,
			cacheRead: 0.5,
			cacheWrite: 6.25,
			cacheWrite1h: 10,
		});
		// The 4.6 generation: Opus held its price, Sonnet did not.
		expect(resolveModel("anthropic/claude-opus-4-8")?.pricing).toEqual({
			input: 5,
			output: 25,
			cacheRead: 0.5,
			cacheWrite: 6.25,
			cacheWrite1h: 10,
		});
		expect(resolveModel("anthropic/claude-sonnet-4-6")?.pricing).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 3.75,
			cacheWrite1h: 6,
		});
		// Sonnet 5.5 launched at the same four figures as the row below it, and the
		// vendor page, models.dev's `anthropic` entry and its Zen-plan entry all
		// agree — so the cache channel here is the standard tenth and the 1.25x,
		// which is what the row's `anthropicPricing(2, 10)` spells out.
		expect(resolveModel("anthropic/claude-sonnet-5-5")?.pricing).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			cacheWrite1h: 4,
		});
		// $2/$10 is the standard price, not an introductory one: the increase to
		// $3/$15 that was scheduled for 2026-09-01 was cancelled.
		expect(resolveModel("anthropic/claude-sonnet-5")?.pricing).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			cacheWrite1h: 4,
		});
		// The one Anthropic row with two bands: Haiku 5.5 is billed by prompt
		// length, and these are the 100k-and-under figures. The vendor page,
		// models.dev's `anthropic` entry and its Zen-plan entry agree on all four
		// channels at both bands — models.dev spells the upper band as a `tiers`
		// entry — and the band above is $0.50/$2.50 with $0.05 reads and $0.625
		// writes.
		expect(resolveModel("anthropic/claude-haiku-5-5")?.pricing).toEqual({
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.125,
			cacheWrite1h: 0.2,
		});
		expect(resolveModel("anthropic/claude-haiku-4-5")?.pricing).toEqual({
			input: 1,
			output: 5,
			cacheRead: 0.1,
			cacheWrite: 1.25,
			cacheWrite1h: 2,
		});
	});

	test("every Anthropic row states which thinking shape it takes", () => {
		// The one capability no row can inherit, because a wrong guess is a 400 on
		// the first request rather than a worse answer: from 4.7 on these models
		// refuse `enabled` + `budget_tokens` outright, and Haiku 4.5 is the reverse
		// — it refuses `adaptive`. The rows are listed rather than counted so that a
		// new model shows up here as a missing line instead of silently taking
		// whatever the adapter defaults to.
		const regimes = BUILT_IN_REFS.filter((ref) => ref.startsWith("anthropic/")).map((ref) => [
			ref,
			resolveModel(ref)?.thinkingMode,
		]);
		expect(regimes).toEqual([
			["anthropic/claude-opus-5-6", "adaptive"],
			["anthropic/claude-sonnet-5-6", "adaptive"],
			["anthropic/claude-opus-5-5", "adaptive"],
			["anthropic/claude-fable-5-2", "adaptive"],
			["anthropic/claude-mythos-5-2", "adaptive"],
			["anthropic/claude-fable-5-1", "adaptive"],
			["anthropic/claude-mythos-5-1", "adaptive"],
			["anthropic/claude-fable-5", "adaptive"],
			["anthropic/claude-mythos-5", "adaptive"],
			["anthropic/claude-opus-5", "adaptive"],
			["anthropic/claude-opus-4-8", "adaptive"],
			["anthropic/claude-opus-4-7", "adaptive"],
			["anthropic/claude-opus-4-6", "adaptive"],
			["anthropic/claude-sonnet-5-5", "adaptive"],
			["anthropic/claude-sonnet-5", "adaptive"],
			["anthropic/claude-sonnet-4-6", "adaptive"],
			["anthropic/claude-haiku-5-5", "adaptive"],
			["anthropic/claude-haiku-4-5", "extended"],
		]);
	});

	test("only the rows whose page names the rungs above high declare them", () => {
		// The adapter's gate sends xhigh and max only to a row whose
		// `reasoningEfforts` names the rung. The Anthropic pages name all five
		// levels and the GPT-6.2 pages publish low through max, so those rows
		// declare the full ladder and every other row stays silent. A row that
		// starts naming a top rung has to show up here, because the adapter's
		// fallback keeps the rest of the wire silent either way.
		const declared = BUILT_IN_REFS.filter((ref) => {
			const efforts = resolveModel(ref)?.reasoningEfforts;
			return efforts?.includes("xhigh") || efforts?.includes("max");
		});
		expect(declared).toEqual([
			"anthropic/claude-opus-5-6",
			"anthropic/claude-sonnet-5-6",
			"anthropic/claude-fable-5-2",
			"anthropic/claude-mythos-5-2",
			"openai/gpt-6.2-astra",
			"openai/gpt-6.2-sol",
		]);
		expect(resolveModel("anthropic/claude-fable-5-2")?.reasoningEfforts).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		// Not a vacuous pass: rows do carry declared sets — the OpenAI pair pins
		// its subset in the provider's own test — so the list above is about the
		// top rungs and not a lookup that found no field anywhere.
		expect(BUILT_IN_REFS.filter((ref) => resolveModel(ref)?.reasoningEfforts)).not.toHaveLength(0);
	});

	test("the models that check thinking-block binding are named one by one", () => {
		// The parameter the adapter sends on their behalf is one the API rejects on
		// a model that runs no such check, so this flag is not a tier. The 5.2
		// notes name Mythos 5.1 in the opposite direction from the earlier
		// reading: the check has returned an error on every Mythos 5.1 account,
		// so it is flagged beside Fable 5.1. Sonnet 5.5 runs it by account age,
		// which is a different reason from "it is the newest". Haiku 5.5 is read
		// rather than inferred: the preserved-thinking guide names it in the same
		// sentence as the others, while its own migration guide states Haiku 4.5
		// does not run the check — so the boundary falls inside the family.
		const flagged = BUILT_IN_REFS.filter((ref) => resolveModel(ref)?.thinkingBlockBinding);
		expect(flagged).toEqual([
			"anthropic/claude-opus-5-6",
			"anthropic/claude-sonnet-5-6",
			"anthropic/claude-opus-5-5",
			"anthropic/claude-fable-5-2",
			"anthropic/claude-mythos-5-2",
			"anthropic/claude-fable-5-1",
			"anthropic/claude-mythos-5-1",
			"anthropic/claude-sonnet-5-5",
			"anthropic/claude-haiku-5-5",
		]);
	});

	test("the models that need an effort of their own when tools are on are named", () => {
		// `reasoning: true` sends "medium" and `false` sends nothing, and on these
		// two rows neither is right: their pages publish function calling as
		// available only at "none" while naming "medium" as the server default, so
		// both settings of the flag lose the tools. Naming the rows is the only way
		// a fourth OpenAI model arriving next month has to decide whether to join
		// them, rather than inheriting whatever the last one did.
		//
		// Astra is the control and the reason this is a row and not a provider: it
		// is the same price tier and the same 6-generation, and its page does not
		// carry the constraint — "none" is not one of its efforts at all.
		//
		// The three gateway rows below are the same two models reached through a
		// reseller, which is the point of the constraint being a row's: the host
		// changed and it travelled anyway. They are on the OpenAI wire only. The
		// field is read in exactly one place in this repo — the OpenAI
		// compatibility adapter — so on the Anthropic wire it would be a claim
		// about a path nothing executes, and the two providers below are the
		// negative assertion for that.
		const flagged = BUILT_IN_REFS.filter((ref) => resolveModel(ref)?.toolReasoningEffort);
		expect(flagged).toEqual([
			"openai/gpt-6-sol",
			"openai/gpt-6-luna",
			"opencode-zen-oai/gpt-6-luna",
			"opencode-zen-oai/gpt-6-sol",
			"opencode-go-oai/gpt-6-luna",
		]);
		expect(resolveModel("openai/gpt-6-sol")?.toolReasoningEffort).toBe("none");
		expect(resolveModel("openai/gpt-6-astra")?.toolReasoningEffort).toBeUndefined();
		expect(resolveModel("opencode-zen-oai/gpt-6-luna")?.toolReasoningEffort).toBe("none");
		// The third reason this is a row and not a family rule, and the one where
		// guessing is not a quiet failure. Astra is same-tier, same-generation and
		// simply has no `none` in its effort set; GPT-6.1 Sol is the case that
		// looks like it should copy Sol and must not. Its page supports
		// `low`/`medium`/`high`/`xhigh`/`max` and says outright that `none` and
		// `minimal` are not supported, and it moves tool calling to the Responses
		// API entirely. So there is no value here that both exists and works:
		// `none` is rejected rather than merely ignored, and every effort it does
		// take is one it applies on its own. Asserted by id as well as by the
		// list above because the list would stay green if a *new* row inherited
		// the field from somewhere the filter could not see.
		expect(resolveModel("openai/gpt-6.1-sol")?.toolReasoningEffort).toBeUndefined();
		expect(resolveModel("opencode-zen-oai/gpt-6.1-sol")?.toolReasoningEffort).toBeUndefined();
		expect(resolveModel("opencode-zen/gpt-6.1-sol")?.toolReasoningEffort).toBeUndefined();
		// The same two models, the same wire's other half, no field — and not a
		// row that was merely forgotten, since the id is identical.
		expect(resolveModel("opencode-zen/gpt-6-luna")?.toolReasoningEffort).toBeUndefined();
		expect(resolveModel("opencode-zen/gpt-6-sol")?.toolReasoningEffort).toBeUndefined();
		expect(resolveModel("opencode-go/gpt-6-luna")?.toolReasoningEffort).toBeUndefined();
		// They still claim the default for a request with no tools on it, which is
		// the one request where the flag is the whole story.
		expect(resolveModel("openai/gpt-6-luna")?.reasoning).toBe(true);
	});

	test("a cache read is a tenth of input, except on the models that say otherwise", () => {
		// The multiplier is the rule; if a rate changes the read rate has to move
		// with it, and a hand-typed table is exactly where that goes wrong.
		const offTheRule = new Map([
			["anthropic/claude-opus-5-6", 0.05],
			["anthropic/claude-sonnet-5-6", 0.05],
			["anthropic/claude-opus-5-5", 0.05],
			["anthropic/claude-fable-5-2", 0.025],
			["anthropic/claude-mythos-5-2", 0.025],
			["anthropic/claude-fable-5-1", 0.025],
			["anthropic/claude-mythos-5-1", 0.025],
		]);
		for (const ref of BUILT_IN_REFS.filter((r) => r.startsWith("anthropic/"))) {
			const pricing = resolveModel(ref)?.pricing;
			expect(pricing?.cacheRead).toBeCloseTo((pricing?.input ?? 0) * (offTheRule.get(ref) ?? 0.1), 10);
			expect(pricing?.cacheWrite).toBeCloseTo((pricing?.input ?? 0) * 1.25, 10);
			// The second derivation on the write channel: the one-hour bucket
			// bills at 2x input, with no exceptions in this catalog.
			expect(pricing?.cacheWrite1h).toBeCloseTo((pricing?.input ?? 0) * 2, 10);
		}
		// Every exception has to be a real one, or it is a loophole in the loop.
		expect([...offTheRule.values()]).not.toContain(0.1);
	});

	test("a gateway Claude row bills a one-hour write at twice input and a five-minute write at cacheWrite", () => {
		const pricing = resolveModel("opencode-zen/claude-opus-5")?.pricing;
		expect(pricing?.cacheWrite1h).toBeCloseTo((pricing?.input ?? 0) * 2, 10);
		expect(pricing?.cacheWrite1h).toBe(10);
		const split = (oneHour: number, fiveMinutes: number) => ({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: oneHour + fiveMinutes,
			cacheWriteTtl: { "5m": fiveMinutes, "1h": oneHour },
		});
		expect(computeCost(split(1_000_000, 0), pricing).cacheWrite).toBeCloseTo(10, 10);
		expect(computeCost(split(0, 1_000_000), pricing).cacheWrite).toBeCloseTo(6.25, 10);
		expect(resolveModel("opencode-zen-oai/claude-opus-5")?.pricing?.cacheWrite1h).toBeUndefined();
		expect(resolveModel("opencode-zen/gpt-6.1-sol")?.pricing?.cacheWrite1h).toBeUndefined();
	});

	test("GPT-6.1 Sol is half of GPT-6 Sol on one channel and identical on the rest", () => {
		// The relationship, not the four numbers: the table further down pins
		// those absolutely, and a copy of Sol's row with a different name would
		// sail straight past it. What is easy to get wrong is treating a point
		// release as a re-pricing of the whole row, and getting it wrong in the
		// direction that reads as a bargain. OpenAI halved exactly one channel —
		// the cache read, $0.20 to $0.10 — and left the other three alone. The
		// write is derived from input, so it cannot move on its own, which makes
		// input and output the only two that could have.
		const sol = resolveModel("openai/gpt-6-sol")?.pricing;
		const point = resolveModel("openai/gpt-6.1-sol")?.pricing;
		expect(sol?.input).toBe(point?.input);
		expect(sol?.output).toBe(point?.output);
		expect(sol?.cacheWrite).toBe(point?.cacheWrite);
		expect(point?.cacheRead).toBe((sol?.cacheRead ?? 0) / 2);
		// So the read rate is a twentieth of input where every other OpenAI row
		// in this catalog pays a tenth — the same "do not extrapolate from the
		// family" trap as Luna's output and FlashX's read, on a row whose two
		// neighbours both look like it.
		expect((point?.cacheRead ?? 0) / (point?.input ?? 0)).toBeCloseTo(0.05, 10);
		// The reseller carries the same figure because both wires read one
		// tuple, so this also fails if the row is ever transcribed twice.
		expect(resolveModel("opencode-zen/gpt-6.1-sol")?.pricing).toEqual(point);
		expect(resolveModel("opencode-zen-oai/gpt-6.1-sol")?.pricing).toEqual(point);
	});

	test("every other vendor's row costs what its page publishes", () => {
		// The Anthropic half is pinned above; these are pinned here, and the two
		// tests together are the only thing standing between this table and a typo.
		// Relative checks do not catch one: the write rate is derived from a row's
		// own input, so a doubled input price keeps every derived number consistent.
		//
		// Three rows read oddly and are meant to. DeepSeek bills peak and off-peak
		// since 2026-08-16 and these are the peak rates — a weekday session outside
		// 01:00-04:00 and 06:00-10:00 UTC paid half. Z.AI's zero write channel is a
		// promotion ("limited-time free"), not a permanent zero. Gemini's zero is
		// structural: it meters cache *storage* hourly, a charge this table cannot
		// express, so a Gemini row is a floor and the session may be billed more.
		expect(
			BUILT_IN_REFS.filter((ref) => !ref.startsWith("anthropic/")).map((ref) => {
				const pricing = resolveModel(ref)?.pricing;
				return [ref, pricing?.input, pricing?.output, pricing?.cacheRead, pricing?.cacheWrite];
			}),
		).toEqual([
			["deepseek/deepseek-flash", 0.3, 1.2, 0.006, 0],
			["deepseek/deepseek-v4-pro", 1.32, 3.96, 0.044, 0],
			["kimi/kimi-k3.1-pro", 2, 10, 0.2, 2],
			["kimi/kimi-k3.1-pro-highspeed", 4, 20, 0.2, 4],
			["kimi/kimi-k3", 3, 15, 0.3, 3],
			["kimi/kimi-k2.7-code", 0.95, 4, 0.19, 0],
			["kimi/kimi-k2.7-code-highspeed", 1.9, 8, 0.38, 0],
			["kimi/kimi-k2.6", 0.95, 4, 0.16, 0],
			["glm/glm-5.4", 1.4, 4.4, 0.26, 0],
			["glm/glm-5.3", 1.4, 4.4, 0.26, 0],
			["glm/glm-5.3-flash", 0.15, 0.5, 0.03, 0],
			// FlashX's cached rate is its own published figure, not a fifth of input
			// worked out here — it happens to land on 0.203x, and the two rows above
			// it sit at 0.2x and 0.186x, so a derived number would have been close
			// enough to pass review while billing a cached session at the wrong rate.
			["glm/glm-5.3-flashx", 0.37, 1.25, 0.075, 0],
			["glm/glm-4.7", 0.6, 2.2, 0.11, 0],
			["glm/glm-4.7-flashx", 0.07, 0.4, 0.01, 0],
			["glm/glm-4.6", 0.6, 2.2, 0.11, 0],
			// The current regime's rates: Flash doubles on 2027-01-01, and the Pro
			// row's figures are its ≤200k tier.
			["openai/gpt-6.1-sol", 2, 10, 0.1, 2.5],
			["openai/gpt-6.1-terra", 1, 5, 0.05, 1.25],
			["openai/gpt-6.2-astra", 8, 40, 0.4, 10],
			["openai/gpt-6.2-sol", 2, 10, 0.1, 2.5],
			["openai/gpt-6.3-astra", 8, 40, 0.4, 10],
			["openai/gpt-6-astra", 10, 50, 1, 12.5],
			// Sol is half of 5.6 Sol on all three channels. Luna is not: its output
			// comes down harder than its input ($1.20 → $0.50 against $0.20 → $0.10),
			// so "half the 5.6 Luna" is wrong in the channel that costs the most.
			["openai/gpt-6-sol", 2, 10, 0.2, 2.5],
			["openai/gpt-6-luna", 0.1, 0.5, 0.01, 0.125],
			["openai/gpt-5.6-sol", 4, 20, 0.4, 5],
			["openai/gpt-5.6-terra", 2, 12, 0.2, 2.5],
			["openai/gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25],
			// The ChatGPT subscription's eight, at zero for the same structural
			// reason the Ollama Cloud rows state below: the plan bills a
			// subscription, no per-token rate exists to transcribe, and the zero
			// reads as "this table cannot price it" rather than as "free".
			["chatgpt/gpt-6.3-astra", 0, 0, 0, 0],
			["chatgpt/gpt-6-astra", 0, 0, 0, 0],
			["chatgpt/gpt-6.1-sol", 0, 0, 0, 0],
			["chatgpt/gpt-6-sol", 0, 0, 0, 0],
			["chatgpt/gpt-6-luna", 0, 0, 0, 0],
			["chatgpt/gpt-5.6-sol", 0, 0, 0, 0],
			["chatgpt/gpt-5.6-terra", 0, 0, 0, 0],
			["chatgpt/gpt-5.6-luna", 0, 0, 0, 0],
			["chatgpt/gpt-5.5", 0, 0, 0, 0],
			// Carbon and Argon's promotional card doubled on 2026-12-01 to 4/20/0.2.
			// Hydrogen and Helium carry flat 1.50/7.50/0.075 cards.
			["google/gemini-4-carbon", 4, 20, 0.2, 0],
			["google/gemini-4-argon", 4, 20, 0.2, 0],
			["google/gemini-4-hydrogen", 1.5, 7.5, 0.075, 0],
			["google/gemini-helium", 1.5, 7.5, 0.075, 0],
			["google/gemini-3.8-flash", 0.75, 3.75, 0.075, 0],
			["google/gemini-3.1-pro-preview", 2, 12, 0.2, 0],
			// The Gemini subscription's twelve, at the same structural zero the
			// ChatGPT block above states: the plan is billed as a subscription and
			// no per-token rate exists to transcribe.
			["gemini/gemini-3.1-pro-preview", 0, 0, 0, 0],
			["gemini/gemini-3.1-pro-preview-customtools", 0, 0, 0, 0],
			["gemini/gemini-3-pro-preview", 0, 0, 0, 0],
			["gemini/gemini-3-flash-preview", 0, 0, 0, 0],
			["gemini/gemini-3.5-flash", 0, 0, 0, 0],
			["gemini/gemini-3.8-flash", 0, 0, 0, 0],
			["gemini/gemini-2.5-pro", 0, 0, 0, 0],
			["gemini/gemini-3-flash", 0, 0, 0, 0],
			["gemini/gemini-3.1-flash-lite", 0, 0, 0, 0],
			["gemini/gemini-3.5-flash-lite", 0, 0, 0, 0],
			["gemini/gemma-4-31b-it", 0, 0, 0, 0],
			["gemini/gemma-4-26b-a4b-it", 0, 0, 0, 0],
			// A fourth rate regime, and the only vendor here that states a cache
			// write: M3's row is a real zero because its table lists no write rate,
			// while every M2.x row states $0.375. M3's own figures are the standard
			// tier at 512k input or under, promoted to half the struck-through list.
			["minimax/minimax-m4", 0.8, 3.1, 0.05, 0],
			["minimax/minimax-m4-highspeed", 1.6, 6.2, 0.1, 0],
			["minimax/minimax-m3", 0.3, 1.2, 0.06, 0],
			["minimax/minimax-m2.7", 0.3, 1.2, 0.06, 0.375],
			// The highspeed twins are not a like-for-like swap: input and output
			// double, the cached read does not.
			["minimax/minimax-m2.7-highspeed", 0.6, 2.4, 0.06, 0.375],
			["minimax/minimax-m2.5", 0.3, 1.2, 0.03, 0.375],
			["minimax/minimax-m2.5-highspeed", 0.6, 2.4, 0.03, 0.375],

			// Mistral's five. Two channels here rest on the vendor's own rules
			// rather than a printed figure: cached input is "billed at 10% of the
			// standard input token price" by the vendor's statement, and Large 4 is
			// running at half its struck-through list ($1.36/$2.09) while that
			// runs. Large 4 is also the one card that prints its cached rate —
			// $0.07 against a tenth of $0.68 being $0.068 — and the card wins.
			["mistral/mistral-5-flash", 0.21, 0.6, 0.025, 0],
			["mistral/mistral-5-nano", 0.105, 0.3, 0.0125, 0],
			["mistral/mistral-large-4", 0.68, 2.09, 0.07, 0],
			["mistral/mistral-large-2512", 0.5, 1.5, 0.05, 0],
			["mistral/mistral-medium-3-5", 1.5, 7.5, 0.15, 0],
			["mistral/mistral-small-2603", 0.15, 0.6, 0.015, 0],
			["mistral/codestral-2508", 0.3, 0.9, 0.03, 0],
			// TokenHub bills Guangzhou in CNY and publishes USD figures for its
			// international host; these are those figures. `hy4` and `hy4-preview`
			// differ in window, not price. Xiaomi's cache-hit rate is its own
			// published number, not a tenth of input. Kimi's China host lists the
			// same ids at CNY figures that round to these USD ones; the Code Plan's
			// rows are zero for the subscription reason the ChatGPT rows state.
			["tencent/hy4", 0.834, 2.501, 0.042, 0],
			["tencent/hy4-preview", 0.834, 2.501, 0.042, 0],
			["tencent/hy3", 0.14, 0.58, 0.035, 0],
			["xiaomi/mimo-v2.6-flash", 0.14, 0.28, 0.0028, 0],
			["xiaomi/mimo-v2.6-pro", 0.435, 0.87, 0.0036, 0],
			["kimi-cn/kimi-k3.1-pro", 2, 10, 0.2, 2],
			["kimi-cn/kimi-k3.1-pro-highspeed", 4, 20, 0.2, 4],
			["kimi-cn/kimi-k3", 3, 15, 0.3, 3],
			["kimi-cn/kimi-k2.7-code", 0.95, 4, 0.19, 0],
			["kimi-cn/kimi-k2.7-code-highspeed", 1.9, 8, 0.38, 0],
			["kimi-cn/kimi-k2.6", 0.95, 4, 0.16, 0],
			["kimi-code/kimi-for-coding", 0, 0, 0, 0],
			["kimi-code/kimi-for-coding-highspeed", 0, 0, 0, 0],
			["kimi-code/k3", 0, 0, 0, 0],
			["kimi-code/k3-256k", 0, 0, 0, 0],
			["kimi-code/k3.1-pro", 0, 0, 0, 0],
			["kimi-code/k3.1-pro-highspeed", 0, 0, 0, 0],
			["kimi-code/k3.2-flash", 0, 0, 0, 0],
			["kimi-code-cn/kimi-for-coding", 0, 0, 0, 0],
			["kimi-code-cn/kimi-for-coding-highspeed", 0, 0, 0, 0],
			["kimi-code-cn/k3", 0, 0, 0, 0],
			["kimi-code-cn/k3-256k", 0, 0, 0, 0],
			["kimi-code-cn/k3.1-pro", 0, 0, 0, 0],
			["kimi-code-cn/k3.1-pro-highspeed", 0, 0, 0, 0],
			// Meta publishes no cache-write rate; the contributor tiers are the
			// discounted rows and exist only for 1.2 and 1.3.
			["kimi-code-cn/k3.2-flash", 0, 0, 0, 0],
			["meta/muse-ember-1.1", 0.07, 0.35, 0.002, 0],
			["meta/muse-spark-1.1", 1.25, 4.25, 0.15, 0],
			["meta/muse-spark-1.2", 1.25, 4.25, 0.15, 0],
			["meta/muse-spark-1.2-contributor", 0.1, 0.2, 0.002, 0],
			["meta/muse-spark-1.3", 1.25, 4.25, 0.15, 0],
			["meta/muse-spark-1.3-contributor", 0.1, 0.2, 0.002, 0],
			["meta/muse-wonder-1.0", 4, 20, 0.2, 0],
			// Bailian's figures are the international USD list rates (the China
			// host bills in CNY); Ark's and SiliconFlow's are the China hosts'
			// USD figures rounded to four decimals. Cache-write is zero wherever
			// the host publishes no separate write rate.
			["alibaba/qwen4-max", 1.413, 4.24, 0.071, 1.767],
			["alibaba/qwen4-35b-a3b", 0.06, 0.36, 0.003, 0.075],
			["alibaba/qwen3.8-max", 2, 6, 0.25, 2.5],
			["alibaba/qwen3.8-flash", 0.113, 0.382, 0.014, 0.177],
			["alibaba/qwen3.8-omni-flash", 0.15, 0.47, 0.016, 0],
			["alibaba/qwen3.7-max", 2.5, 7.5, 0.5, 3.125],
			["alibaba/qwen3.7-plus", 0.276, 1.101, 0.056, 0.344],
			["alibaba/qwen3.7-flash", 0.03, 0.13, 0.006, 0.0375],
			["alibaba/qwen3.6-plus", 0.5, 3, 0.05, 0.625],
			["alibaba/qwen3.6-flash", 0.25, 1.5, 0.025, 0.3125],
			["alibaba/qwen3.6-27b", 0.6, 3.6, 0, 0],
			["alibaba/qwen3.6-35b-a3b", 0.375, 2.25, 0, 0],
			["alibaba/qwen3.5-plus", 0.4, 2.4, 0, 0.5],
			["alibaba/qwen3.5-flash", 0.1, 0.4, 0.01, 0.125],
			["alibaba/qwen3.5-27b", 0.3, 2.4, 0, 0],
			["alibaba/qwen3.5-35b-a3b", 0.25, 2, 0, 0],
			["alibaba/qwen3.5-397b-a17b", 0.6, 3.6, 0, 0],
			["alibaba/qwen3.5-122b-a10b", 0.4, 3.2, 0, 0],
			["alibaba/qwen3-coder-flash", 0.3, 1.5, 0.06, 0.375],
			["alibaba/qwen3-vl-plus", 0.2, 1.6, 0.04, 0.25],
			["alibaba/qwen-plus", 0.4, 1.2, 0.08, 0.5],
			["alibaba/qwen-flash", 0.05, 0.4, 0.01, 0.0625],
			["alibaba/qwen-max", 1.6, 6.4, 0.32, 0],
			["volcengine/doubao-seed-2-2-turbo-261215", 0.4477, 2.2382, 0.0224, 0],
			["volcengine/doubao-seed-evolving", 0.4477, 2.2382, 0.0224, 0],
			["volcengine/doubao-seed-2-1-pro-260915", 0.8983, 4.4915, 0.1797, 0],
			["volcengine/doubao-seed-2-1-lite-260915", 0.1198, 0.4042, 0.024, 0],
			["volcengine/doubao-seed-2-0-pro-260215", 0.475, 2.3749, 0.095, 0],
			["volcengine/doubao-seed-2-0-lite-260428", 0.0891, 0.5344, 0.0178, 0],
			["volcengine/doubao-seed-2-0-mini-260428", 0.0297, 0.2969, 0.0059, 0],
			["volcengine/doubao-seed-character-260628", 0.1188, 0.2969, 0.0238, 0],
			["volcengine/doubao-seed-character-251128", 0.1192, 0.2979, 0.0238, 0],
			["siliconflow/deepseek-ai/DeepSeek-V4-Pro", 1.7934, 3.5867, 0.1494, 0],
			["siliconflow/deepseek-ai/DeepSeek-V4-Flash", 0.4483, 1.345, 0.0448, 0],
			["siliconflow/zai-org/GLM-5.3", 1.1995, 4.1982, 0.2999, 0],
			["siliconflow/zai-org/GLM-5.3-Flash", 0.1199, 0.4198, 0.0345, 0],
			["siliconflow/zai-org/GLM-5.2", 1.1956, 4.1845, 0.2989, 0],
			["siliconflow/Qwen/Qwen3.8-27B", 0.4498, 1.7992, 0, 0],
			["siliconflow/Qwen/Qwen3.6-27B", 0.4498, 2.6988, 0, 0],
			["siliconflow/Qwen/Qwen3.6-35B-A3B", 0.269, 1.614, 0, 0],
			["siliconflow/Qwen/Qwen3.5-27B", 0.0897, 0.7173, 0, 0],
			["siliconflow/Qwen/Qwen3.5-35B-A3B", 0.0598, 0.4782, 0, 0],
			["siliconflow/Qwen/Qwen3.5-9B", 0.0747, 0.5978, 0, 0],
			["siliconflow/Qwen/Qwen3.5-4B", 0, 0, 0, 0],
			["siliconflow/meituan-longcat/LongCat-2.0", 0.7497, 2.9987, 0.015, 0],

			// Ollama Cloud, swept from the host's own listing on 2026-10-12. All
			// eighteen state zero for a structural reason rather than a promotional
			// one: the plan bills a subscription, no per-token rate exists on any
			// page of the host's to transcribe, and a zero reads as "this table
			// cannot price it" in every cost report that prints one.
			["ollama-cloud/kimi-k3", 0, 0, 0, 0],
			["ollama-cloud/minimax-m3", 0, 0, 0, 0],
			["ollama-cloud/mistral-large-4", 0, 0, 0, 0],
			["ollama-cloud/deepseek-v4-pro:0813", 0, 0, 0, 0],
			["ollama-cloud/deepseek-v4.1-flash", 0, 0, 0, 0],
			["ollama-cloud/gpt-oss:120b", 0, 0, 0, 0],
			["ollama-cloud/kimi-k2.6", 0, 0, 0, 0],
			["ollama-cloud/minimax-m2.7", 0, 0, 0, 0],
			["ollama-cloud/nemotron-3-super", 0, 0, 0, 0],
			["ollama-cloud/glm-5.2", 0, 0, 0, 0],
			["ollama-cloud/glm-5.3-flash", 0, 0, 0, 0],
			["ollama-cloud/kimi-k2.7-code", 0, 0, 0, 0],
			["ollama-cloud/nemotron-3-nano:30b", 0, 0, 0, 0],
			["ollama-cloud/gemma4:31b", 0, 0, 0, 0],
			["ollama-cloud/glm-5.3", 0, 0, 0, 0],
			["ollama-cloud/mistral-large-3:675b", 0, 0, 0, 0],
			["ollama-cloud/nemotron-3-ultra", 0, 0, 0, 0],
			["ollama-cloud/gpt-oss:20b", 0, 0, 0, 0],

			// The gateway, on the same terms and the same day. Thirty-four of these rows
			// state a cache-write rate and the rest state none, so nearly three quarters
			// of the table ends in 0 — which is the reading Gemini and MiniMax M3 already
			// take, not a claim that writing the cache is free everywhere on the gateway.
			// Nothing here is derived: `qwen3.8-flash` reads at 0.107x input beside
			// `qwen3.8-max`'s exact 0.125x, so a multiplier would be wrong on one of
			// the two and would still read as plausible.
			["opencode-zen/big-pickle", 0, 0, 0, 0],
			["opencode-zen/claude-fable-5", 10, 50, 1, 12.5],
			["opencode-zen/claude-fable-5-1", 10, 50, 0.25, 12.5],
			["opencode-zen/claude-fable-5-2", 8, 40, 0.2, 10],
			["opencode-zen/claude-haiku-4-5", 1, 5, 0.1, 1.25],
			["opencode-zen/claude-haiku-5-5", 0.1, 0.5, 0.01, 0.125],
			["opencode-zen/claude-opus-4-5", 5, 25, 0.5, 6.25],
			["opencode-zen/claude-opus-4-6", 5, 25, 0.5, 6.25],
			["opencode-zen/claude-opus-4-7", 5, 25, 0.5, 6.25],
			["opencode-zen/claude-opus-4-8", 5, 25, 0.5, 6.25],
			["opencode-zen/claude-opus-5", 5, 25, 0.5, 6.25],
			["opencode-zen/claude-opus-5-5", 4, 20, 0.2, 5],
			["opencode-zen/claude-opus-5-6", 4, 20, 0.2, 5],
			["opencode-zen/claude-sonnet-4", 3, 15, 0.3, 3.75],
			["opencode-zen/claude-sonnet-4-5", 3, 15, 0.3, 3.75],
			["opencode-zen/claude-sonnet-4-6", 3, 15, 0.3, 3.75],
			["opencode-zen/claude-sonnet-5", 2, 10, 0.2, 2.5],
			["opencode-zen/claude-sonnet-5-5", 2, 10, 0.2, 2.5],
			["opencode-zen/claude-sonnet-5-6", 2, 10, 0.1, 2.5],
			["opencode-zen/deepseek-v4-flash", 0.14, 0.28, 0.028, 0],
			["opencode-zen/deepseek-v4-flash-vision-exp", 0.14, 0.28, 0.028, 0],
			["opencode-zen/deepseek-v4-pro", 1.74, 3.84, 0.145, 0],
			["opencode-zen/deepseek-v4.1-flash", 0.3, 1.2, 0.006, 0],
			["opencode-zen/exo-free", 0, 0, 0, 0],
			["opencode-zen/fledge-alpha-free", 0, 0, 0, 0],
			["opencode-zen/gemini-3-flash", 0.5, 3, 0.05, 0],
			["opencode-zen/gemini-3.1-pro", 2, 12, 0.2, 0],
			["opencode-zen/gemini-3.5-flash", 1.5, 9, 0.15, 0],
			["opencode-zen/gemini-3.5-flash-lite", 0.3, 2.5, 0.03, 0],
			["opencode-zen/gemini-3.6-flash", 1.5, 7.5, 0.15, 0],
			["opencode-zen/gemini-3.7-flash", 1.5, 7.5, 0.15, 0],
			["opencode-zen/gemini-3.8-flash", 1.5, 7.5, 0.15, 0],
			["opencode-zen/gemini-helium", 1.5, 7.5, 0.075, 0],
			["opencode-zen/glm-5", 1, 3.2, 0.2, 0],
			["opencode-zen/glm-5.1", 1.4, 4.4, 0.26, 0],
			["opencode-zen/glm-5.2", 1.4, 4.4, 0.26, 0],
			["opencode-zen/glm-5.3", 1.4, 4.4, 0.26, 0],
			["opencode-zen/glm-5.3-fast", 2.8, 8.8, 0.52, 0],
			["opencode-zen/glm-5.3-flash", 0.15, 0.5, 0.03, 0],
			["opencode-zen/gpt-5", 1.07, 8.5, 0.107, 0],
			["opencode-zen/gpt-5-codex", 1.07, 8.5, 0.107, 0],
			["opencode-zen/gpt-5-nano", 0.05, 0.4, 0.005, 0],
			["opencode-zen/gpt-5.1", 1.07, 8.5, 0.107, 0],
			["opencode-zen/gpt-5.1-codex", 1.07, 8.5, 0.107, 0],
			["opencode-zen/gpt-5.1-codex-max", 1.25, 10, 0.125, 0],
			["opencode-zen/gpt-5.1-codex-mini", 0.25, 2, 0.025, 0],
			["opencode-zen/gpt-5.2", 1.75, 14, 0.175, 0],
			["opencode-zen/gpt-5.2-codex", 1.75, 14, 0.175, 0],
			["opencode-zen/gpt-5.3-codex", 1.75, 14, 0.175, 0],
			["opencode-zen/gpt-5.3-codex-spark", 1.75, 14, 0.175, 0],
			["opencode-zen/gpt-5.4", 2.5, 15, 0.25, 0],
			["opencode-zen/gpt-5.4-mini", 0.75, 4.5, 0.075, 0],
			["opencode-zen/gpt-5.4-nano", 0.2, 1.25, 0.02, 0],
			["opencode-zen/gpt-5.4-pro", 30, 180, 30, 0],
			["opencode-zen/gpt-5.5", 5, 30, 0.5, 0],
			["opencode-zen/gpt-5.5-pro", 30, 180, 30, 0],
			["opencode-zen/gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25],
			["opencode-zen/gpt-5.6-sol", 4, 20, 0.4, 5],
			["opencode-zen/gpt-5.6-terra", 2.5, 15, 0.25, 3.125],
			["opencode-zen/gpt-6-astra", 10, 50, 1, 12.5],
			["opencode-zen/gpt-6-luna", 0.1, 0.5, 0.01, 0.125],
			["opencode-zen/gpt-6-sol", 2, 10, 0.2, 2.5],
			["opencode-zen/gpt-6.1-sol", 2, 10, 0.1, 2.5],
			["opencode-zen/gpt-6.2-astra", 8, 40, 0.4, 10],
			["opencode-zen/gpt-6.2-sol", 2, 10, 0.1, 2.5],
			["opencode-zen/gpt-6.3-astra", 8, 40, 0.4, 10],
			["opencode-zen/grok-4.5", 2, 6, 0.3, 0],
			["opencode-zen/grok-4.6", 2, 6, 0.5, 0],
			["opencode-zen/grok-4.7", 1.4, 4.2, 0.35, 0],
			["opencode-zen/grok-build-0.1", 1, 2, 0.2, 0],
			["opencode-zen/kimi-k2.5", 0.6, 3, 0.08, 0],
			["opencode-zen/kimi-k2.6", 0.95, 4, 0.16, 0],
			["opencode-zen/kimi-k2.7-code", 0.95, 4, 0.19, 0],
			["opencode-zen/kimi-k3", 3, 15, 0.3, 0],
			["opencode-zen/kimi-k3.1-pro-fast", 4, 20, 0.4, 4],
			["opencode-zen/ling-3.0-flash-fin-free", 0, 0, 0, 0],
			["opencode-zen/ling-3.1-flash-free", 0, 0, 0, 0],
			["opencode-zen/longcat-2.5-preview-free", 0, 0, 0, 0],
			["opencode-zen/mimo-v2.6-flash-free", 0, 0, 0, 0],
			["opencode-zen/minimax-m2.5", 0.3, 1.2, 0.06, 0],
			["opencode-zen/minimax-m2.7", 0.3, 1.2, 0.06, 0],
			["opencode-zen/minimax-m3", 0.3, 1.2, 0.06, 0],
			["opencode-zen/mistral-large-4", 0.68, 2.09, 0.07, 0],
			["opencode-zen/muse-ember-1.1", 0.07, 0.35, 0.002, 0],
			["opencode-zen/muse-spark-1.2", 1.25, 4.25, 0.15, 0],
			["opencode-zen/muse-spark-1.2-contributor-free", 0, 0, 0, 0],
			["opencode-zen/muse-spark-1.3", 1.25, 4.25, 0.15, 0],
			["opencode-zen/muse-spark-1.3-contributor-free", 0, 0, 0, 0],
			["opencode-zen/nemotron-3-ultra-free", 0, 0, 0, 0],
			["opencode-zen/nemotron-3.5-lightning-free", 0, 0, 0, 0],
			["opencode-zen/qwen3.5-plus", 0.2, 1.2, 0.02, 0.25],
			["opencode-zen/qwen3.6-plus", 0.5, 3, 0.05, 0.625],
			["opencode-zen/qwen3.8-flash", 0.15, 0.47, 0.016, 0.2],
			["opencode-zen/qwen3.8-max", 2, 6, 0.25, 2.5],
			["opencode-zen/space-bunny-free", 0, 0, 0, 0],
			["opencode-go/deepseek-v4-flash", 0.15, 0.6, 0.003, 0],
			["opencode-go/deepseek-v4-flash-vision-exp", 0.15, 0.6, 0.003, 0],
			["opencode-go/deepseek-v4-pro", 0.66, 1.98, 0.022, 0],
			["opencode-go/deepseek-v4.1-flash", 0.15, 0.6, 0.003, 0],
			["opencode-go/glm-5.2", 1.4, 4.4, 0.26, 0],
			["opencode-go/glm-5.3", 1.4, 4.4, 0.26, 0],
			["opencode-go/glm-5.3-fast", 2.8, 8.8, 0.52, 0],
			["opencode-go/glm-5.3-flash", 0.15, 0.5, 0.03, 0],
			["opencode-go/glm-5.4", 1.4, 4.4, 0.26, 0],
			["opencode-go/gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25],
			["opencode-go/gpt-6-luna", 0.1, 0.5, 0.01, 0.125],
			["opencode-go/grok-4.5", 2, 6, 0.3, 0],
			["opencode-go/grok-4.6", 2, 6, 0.5, 0],
			["opencode-go/grok-4.7", 2, 6, 0.5, 0],
			["opencode-go/hy3", 0.14, 0.58, 0.035, 0],
			["opencode-go/hy4", 0.834, 2.501, 0.042, 0],
			["opencode-go/hy4-preview", 0.834, 2.501, 0.042, 0],
			["opencode-go/kimi-k2.6", 0.95, 4, 0.16, 0],
			["opencode-go/kimi-k2.7-code", 0.95, 4, 0.19, 0],
			["opencode-go/kimi-k3", 3, 15, 0.3, 0],
			["opencode-go/kimi-k3.1-pro", 2, 10, 0.2, 2],
			["opencode-go/kimi-k3.1-pro-fast", 4, 20, 0.4, 4],
			["opencode-go/kimi-k3.2-flash", 0.3, 1.2, 0.006, 0.3],
			["opencode-go/longcat-2.0", 0.3, 1.2, 0.006, 0],
			["opencode-go/longcat-2.5-preview-free", 0, 0, 0, 0],
			["opencode-go/mimo-v2.5", 0.14, 0.28, 0.0028, 0],
			["opencode-go/mimo-v2.5-pro", 0.435, 0.87, 0.003625, 0],
			["opencode-go/mimo-v2.6-flash", 0.14, 0.28, 0.0028, 0],
			["opencode-go/mimo-v2.6-pro", 0.435, 0.87, 0.003625, 0],
			["opencode-go/minimax-m2.7", 0.3, 1.2, 0.06, 0.375],
			["opencode-go/minimax-m3", 0.3, 1.2, 0.06, 0],
			["opencode-go/minimax-m4", 0.8, 3.1, 0.05, 0],
			["opencode-go/muse-ember-1.1", 0.07, 0.35, 0.002, 0],
			["opencode-go/muse-spark-1.2-contributor", 0.1, 0.2, 0.002, 0],
			["opencode-go/muse-spark-1.3-contributor", 0.1, 0.2, 0.002, 0],
			["opencode-go/qwen3.6-plus", 0.5, 3, 0.05, 0.625],
			["opencode-go/qwen3.7-max", 2.5, 7.5, 0.5, 3.125],
			["opencode-go/qwen3.7-plus", 0.4, 1.6, 0.04, 0.5],
			["opencode-go/qwen3.8-flash", 0.15, 0.47, 0.016, 0.2],
			["opencode-go/qwen3.8-max", 2, 6, 0.25, 2.5],
			["opencode-go/space-bunny", 0.15, 0.6, 0.03, 0],
			["opencode-zen-oai/big-pickle", 0, 0, 0, 0],
			["opencode-zen-oai/claude-fable-5", 10, 50, 1, 12.5],
			["opencode-zen-oai/claude-fable-5-1", 10, 50, 0.25, 12.5],
			["opencode-zen-oai/claude-fable-5-2", 8, 40, 0.2, 10],
			["opencode-zen-oai/claude-haiku-4-5", 1, 5, 0.1, 1.25],
			["opencode-zen-oai/claude-haiku-5-5", 0.1, 0.5, 0.01, 0.125],
			["opencode-zen-oai/claude-opus-4-5", 5, 25, 0.5, 6.25],
			["opencode-zen-oai/claude-opus-4-6", 5, 25, 0.5, 6.25],
			["opencode-zen-oai/claude-opus-4-7", 5, 25, 0.5, 6.25],
			["opencode-zen-oai/claude-opus-4-8", 5, 25, 0.5, 6.25],
			["opencode-zen-oai/claude-opus-5", 5, 25, 0.5, 6.25],
			["opencode-zen-oai/claude-opus-5-5", 4, 20, 0.2, 5],
			["opencode-zen-oai/claude-opus-5-6", 4, 20, 0.2, 5],
			["opencode-zen-oai/claude-sonnet-4", 3, 15, 0.3, 3.75],
			["opencode-zen-oai/claude-sonnet-4-5", 3, 15, 0.3, 3.75],
			["opencode-zen-oai/claude-sonnet-4-6", 3, 15, 0.3, 3.75],
			["opencode-zen-oai/claude-sonnet-5", 2, 10, 0.2, 2.5],
			["opencode-zen-oai/claude-sonnet-5-5", 2, 10, 0.2, 2.5],
			["opencode-zen-oai/claude-sonnet-5-6", 2, 10, 0.1, 2.5],
			["opencode-zen-oai/deepseek-v4-flash", 0.14, 0.28, 0.028, 0],
			["opencode-zen-oai/deepseek-v4-flash-vision-exp", 0.14, 0.28, 0.028, 0],
			["opencode-zen-oai/deepseek-v4-pro", 1.74, 3.84, 0.145, 0],
			["opencode-zen-oai/deepseek-v4.1-flash", 0.3, 1.2, 0.006, 0],
			["opencode-zen-oai/exo-free", 0, 0, 0, 0],
			["opencode-zen-oai/fledge-alpha-free", 0, 0, 0, 0],
			["opencode-zen-oai/gemini-3-flash", 0.5, 3, 0.05, 0],
			["opencode-zen-oai/gemini-3.1-pro", 2, 12, 0.2, 0],
			["opencode-zen-oai/gemini-3.5-flash", 1.5, 9, 0.15, 0],
			["opencode-zen-oai/gemini-3.5-flash-lite", 0.3, 2.5, 0.03, 0],
			["opencode-zen-oai/gemini-3.6-flash", 1.5, 7.5, 0.15, 0],
			["opencode-zen-oai/gemini-3.7-flash", 1.5, 7.5, 0.15, 0],
			["opencode-zen-oai/gemini-3.8-flash", 1.5, 7.5, 0.15, 0],
			["opencode-zen-oai/gemini-helium", 1.5, 7.5, 0.075, 0],
			["opencode-zen-oai/glm-5", 1, 3.2, 0.2, 0],
			["opencode-zen-oai/glm-5.1", 1.4, 4.4, 0.26, 0],
			["opencode-zen-oai/glm-5.2", 1.4, 4.4, 0.26, 0],
			["opencode-zen-oai/glm-5.3", 1.4, 4.4, 0.26, 0],
			["opencode-zen-oai/glm-5.3-fast", 2.8, 8.8, 0.52, 0],
			["opencode-zen-oai/glm-5.3-flash", 0.15, 0.5, 0.03, 0],
			["opencode-zen-oai/gpt-5", 1.07, 8.5, 0.107, 0],
			["opencode-zen-oai/gpt-5-codex", 1.07, 8.5, 0.107, 0],
			["opencode-zen-oai/gpt-5-nano", 0.05, 0.4, 0.005, 0],
			["opencode-zen-oai/gpt-5.1", 1.07, 8.5, 0.107, 0],
			["opencode-zen-oai/gpt-5.1-codex", 1.07, 8.5, 0.107, 0],
			["opencode-zen-oai/gpt-5.1-codex-max", 1.25, 10, 0.125, 0],
			["opencode-zen-oai/gpt-5.1-codex-mini", 0.25, 2, 0.025, 0],
			["opencode-zen-oai/gpt-5.2", 1.75, 14, 0.175, 0],
			["opencode-zen-oai/gpt-5.2-codex", 1.75, 14, 0.175, 0],
			["opencode-zen-oai/gpt-5.3-codex", 1.75, 14, 0.175, 0],
			["opencode-zen-oai/gpt-5.3-codex-spark", 1.75, 14, 0.175, 0],
			["opencode-zen-oai/gpt-5.4", 2.5, 15, 0.25, 0],
			["opencode-zen-oai/gpt-5.4-mini", 0.75, 4.5, 0.075, 0],
			["opencode-zen-oai/gpt-5.4-nano", 0.2, 1.25, 0.02, 0],
			["opencode-zen-oai/gpt-5.4-pro", 30, 180, 30, 0],
			["opencode-zen-oai/gpt-5.5", 5, 30, 0.5, 0],
			["opencode-zen-oai/gpt-5.5-pro", 30, 180, 30, 0],
			["opencode-zen-oai/gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25],
			["opencode-zen-oai/gpt-5.6-sol", 4, 20, 0.4, 5],
			["opencode-zen-oai/gpt-5.6-terra", 2.5, 15, 0.25, 3.125],
			["opencode-zen-oai/gpt-6-astra", 10, 50, 1, 12.5],
			["opencode-zen-oai/gpt-6-luna", 0.1, 0.5, 0.01, 0.125],
			["opencode-zen-oai/gpt-6-sol", 2, 10, 0.2, 2.5],
			["opencode-zen-oai/gpt-6.1-sol", 2, 10, 0.1, 2.5],
			["opencode-zen-oai/gpt-6.2-astra", 8, 40, 0.4, 10],
			["opencode-zen-oai/gpt-6.2-sol", 2, 10, 0.1, 2.5],
			["opencode-zen-oai/gpt-6.3-astra", 8, 40, 0.4, 10],
			["opencode-zen-oai/grok-4.5", 2, 6, 0.3, 0],
			["opencode-zen-oai/grok-4.6", 2, 6, 0.5, 0],
			["opencode-zen-oai/grok-4.7", 1.4, 4.2, 0.35, 0],
			["opencode-zen-oai/grok-build-0.1", 1, 2, 0.2, 0],
			["opencode-zen-oai/kimi-k2.5", 0.6, 3, 0.08, 0],
			["opencode-zen-oai/kimi-k2.6", 0.95, 4, 0.16, 0],
			["opencode-zen-oai/kimi-k2.7-code", 0.95, 4, 0.19, 0],
			["opencode-zen-oai/kimi-k3", 3, 15, 0.3, 0],
			["opencode-zen-oai/kimi-k3.1-pro-fast", 4, 20, 0.4, 4],
			["opencode-zen-oai/ling-3.0-flash-fin-free", 0, 0, 0, 0],
			["opencode-zen-oai/ling-3.1-flash-free", 0, 0, 0, 0],
			["opencode-zen-oai/longcat-2.5-preview-free", 0, 0, 0, 0],
			["opencode-zen-oai/mimo-v2.6-flash-free", 0, 0, 0, 0],
			["opencode-zen-oai/minimax-m2.5", 0.3, 1.2, 0.06, 0],
			["opencode-zen-oai/minimax-m2.7", 0.3, 1.2, 0.06, 0],
			["opencode-zen-oai/minimax-m3", 0.3, 1.2, 0.06, 0],
			["opencode-zen-oai/mistral-large-4", 0.68, 2.09, 0.07, 0],
			["opencode-zen-oai/muse-ember-1.1", 0.07, 0.35, 0.002, 0],
			["opencode-zen-oai/muse-spark-1.2", 1.25, 4.25, 0.15, 0],
			["opencode-zen-oai/muse-spark-1.2-contributor-free", 0, 0, 0, 0],
			["opencode-zen-oai/muse-spark-1.3", 1.25, 4.25, 0.15, 0],
			["opencode-zen-oai/muse-spark-1.3-contributor-free", 0, 0, 0, 0],
			["opencode-zen-oai/nemotron-3-ultra-free", 0, 0, 0, 0],
			["opencode-zen-oai/nemotron-3.5-lightning-free", 0, 0, 0, 0],
			["opencode-zen-oai/qwen3.5-plus", 0.2, 1.2, 0.02, 0.25],
			["opencode-zen-oai/qwen3.6-plus", 0.5, 3, 0.05, 0.625],
			["opencode-zen-oai/qwen3.8-flash", 0.15, 0.47, 0.016, 0.2],
			["opencode-zen-oai/qwen3.8-max", 2, 6, 0.25, 2.5],
			["opencode-zen-oai/space-bunny-free", 0, 0, 0, 0],
			["opencode-go-oai/deepseek-v4-flash", 0.15, 0.6, 0.003, 0],
			["opencode-go-oai/deepseek-v4-flash-vision-exp", 0.15, 0.6, 0.003, 0],
			["opencode-go-oai/deepseek-v4-pro", 0.66, 1.98, 0.022, 0],
			["opencode-go-oai/deepseek-v4.1-flash", 0.15, 0.6, 0.003, 0],
			["opencode-go-oai/glm-5.2", 1.4, 4.4, 0.26, 0],
			["opencode-go-oai/glm-5.3", 1.4, 4.4, 0.26, 0],
			["opencode-go-oai/glm-5.3-fast", 2.8, 8.8, 0.52, 0],
			["opencode-go-oai/glm-5.3-flash", 0.15, 0.5, 0.03, 0],
			["opencode-go-oai/glm-5.4", 1.4, 4.4, 0.26, 0],
			["opencode-go-oai/gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25],
			["opencode-go-oai/gpt-6-luna", 0.1, 0.5, 0.01, 0.125],
			["opencode-go-oai/grok-4.5", 2, 6, 0.3, 0],
			["opencode-go-oai/grok-4.6", 2, 6, 0.5, 0],
			["opencode-go-oai/grok-4.7", 2, 6, 0.5, 0],
			["opencode-go-oai/hy3", 0.14, 0.58, 0.035, 0],
			["opencode-go-oai/hy4", 0.834, 2.501, 0.042, 0],
			["opencode-go-oai/hy4-preview", 0.834, 2.501, 0.042, 0],
			["opencode-go-oai/kimi-k2.6", 0.95, 4, 0.16, 0],
			["opencode-go-oai/kimi-k2.7-code", 0.95, 4, 0.19, 0],
			["opencode-go-oai/kimi-k3", 3, 15, 0.3, 0],
			["opencode-go-oai/kimi-k3.1-pro", 2, 10, 0.2, 2],
			["opencode-go-oai/kimi-k3.1-pro-fast", 4, 20, 0.4, 4],
			["opencode-go-oai/kimi-k3.2-flash", 0.3, 1.2, 0.006, 0.3],
			["opencode-go-oai/longcat-2.0", 0.3, 1.2, 0.006, 0],
			["opencode-go-oai/longcat-2.5-preview-free", 0, 0, 0, 0],
			["opencode-go-oai/mimo-v2.5", 0.14, 0.28, 0.0028, 0],
			["opencode-go-oai/mimo-v2.5-pro", 0.435, 0.87, 0.003625, 0],
			["opencode-go-oai/mimo-v2.6-flash", 0.14, 0.28, 0.0028, 0],
			["opencode-go-oai/mimo-v2.6-pro", 0.435, 0.87, 0.003625, 0],
			["opencode-go-oai/minimax-m2.7", 0.3, 1.2, 0.06, 0.375],
			["opencode-go-oai/minimax-m3", 0.3, 1.2, 0.06, 0],
			["opencode-go-oai/minimax-m4", 0.8, 3.1, 0.05, 0],
			["opencode-go-oai/muse-ember-1.1", 0.07, 0.35, 0.002, 0],
			["opencode-go-oai/muse-spark-1.2-contributor", 0.1, 0.2, 0.002, 0],
			["opencode-go-oai/muse-spark-1.3-contributor", 0.1, 0.2, 0.002, 0],
			["opencode-go-oai/qwen3.6-plus", 0.5, 3, 0.05, 0.625],
			["opencode-go-oai/qwen3.7-max", 2.5, 7.5, 0.5, 3.125],
			["opencode-go-oai/qwen3.7-plus", 0.4, 1.6, 0.04, 0.5],
			["opencode-go-oai/qwen3.8-flash", 0.15, 0.47, 0.016, 0.2],
			["opencode-go-oai/qwen3.8-max", 2, 6, 0.25, 2.5],
			["opencode-go-oai/space-bunny", 0.15, 0.6, 0.03, 0],
			["openrouter/anthropic/claude-fable-5.1", 10, 50, 0.25, 12.5],
			["openrouter/anthropic/claude-fable-5.2", 8, 40, 0.2, 10],
			["openrouter/anthropic/claude-opus-5.6", 4, 20, 0.2, 5],
			["openrouter/anthropic/claude-sonnet-5.6", 2, 10, 0.1, 2.5],
			["openrouter/deepseek/deepseek-v4.1-flash", 0.3, 1.2, 0.006, 0],
			["openrouter/google/gemini-3.8-flash", 0.75, 3.75, 0.075, 0.0417],
			["openrouter/google/gemini-helium", 1.5, 7.5, 0.075, 0],
			["openrouter/meta/muse-ember-1.1", 0.07, 0.35, 0.002, 0],
			["openrouter/minimax/minimax-m4", 0.8, 3.1, 0.05, 0],
			["openrouter/mistralai/mistral-5-flash", 0.084, 0.24, 0.01, 0],
			["openrouter/mistralai/mistral-5-nano", 0.042, 0.12, 0.005, 0],
			["openrouter/moonshotai/kimi-k3", 0.73, 10, 0.55, 0],
			["openrouter/moonshotai/kimi-k3.1-pro", 2, 10, 0.2, 0],
			["openrouter/openai/gpt-6.1-sol", 2, 10, 0.1, 2.5],
			["openrouter/openai/gpt-6.1-terra", 1, 5, 0.05, 1.25],
			["openrouter/openai/gpt-6.2-astra", 8, 40, 0.4, 10],
			["openrouter/openai/gpt-6.2-sol", 2, 10, 0.1, 2.5],
			["openrouter/openai/gpt-6.3-astra", 8, 40, 0.4, 10],
			["openrouter/x-ai/grok-4.7", 2, 6, 0.5, 0],
			["openrouter/z-ai/glm-5.4", 1.4, 4.4, 0.26, 0],
		]);
	});

	test("windows and output caps are the published ones", () => {
		// Not decoration: the compaction threshold is derived from the window, so a
		// 1M model declared as 200k compacts five times too early, and an output cap
		// below the published one stops an answer the model would have finished.
		expect(
			BUILT_IN_REFS.map((ref) => {
				const model = resolveModel(ref);
				return [ref, model?.contextWindow, model?.maxOutputTokens];
			}),
		).toEqual([
			["anthropic/claude-opus-5-6", 1_000_000, 128_000],
			["anthropic/claude-sonnet-5-6", 1_000_000, 128_000],
			["anthropic/claude-opus-5-5", 1_000_000, 128_000],
			["anthropic/claude-fable-5-2", 1_000_000, 128_000],
			["anthropic/claude-mythos-5-2", 1_000_000, 128_000],
			["anthropic/claude-fable-5-1", 1_000_000, 128_000],
			["anthropic/claude-mythos-5-1", 1_000_000, 128_000],
			["anthropic/claude-fable-5", 1_000_000, 128_000],
			["anthropic/claude-mythos-5", 1_000_000, 128_000],
			["anthropic/claude-opus-5", 1_000_000, 128_000],
			["anthropic/claude-opus-4-8", 1_000_000, 128_000],
			["anthropic/claude-opus-4-7", 1_000_000, 128_000],
			["anthropic/claude-opus-4-6", 1_000_000, 128_000],
			["anthropic/claude-sonnet-5-5", 1_000_000, 128_000],
			["anthropic/claude-sonnet-5", 1_000_000, 128_000],
			["anthropic/claude-sonnet-4-6", 1_000_000, 128_000],
			["anthropic/claude-haiku-5-5", 1_000_000, 128_000],
			["anthropic/claude-haiku-4-5", 200_000, 64_000],
			["deepseek/deepseek-flash", 1_048_576, 393_216],
			["deepseek/deepseek-v4-pro", 1_000_000, 384_000],
			// K3.1's and K3's published default, not their 1M settable maximum.
			["kimi/kimi-k3.1-pro", 1_048_576, 131_072],
			["kimi/kimi-k3.1-pro-highspeed", 1_048_576, 131_072],
			["kimi/kimi-k3", 1_048_576, 131_072],
			["kimi/kimi-k2.7-code", 262_144, 32_768],
			["kimi/kimi-k2.7-code-highspeed", 262_144, 32_768],
			["kimi/kimi-k2.6", 262_144, 32_768],
			["glm/glm-5.4", 1_000_000, 131_072],
			["glm/glm-5.3", 1_000_000, 131_072],
			["glm/glm-5.3-flash", 1_000_000, 131_072],
			["glm/glm-5.3-flashx", 1_000_000, 131_072],
			["glm/glm-4.7", 200_000, 131_072],
			["glm/glm-4.7-flashx", 200_000, 131_072],
			["glm/glm-4.6", 200_000, 131_072],
			["openai/gpt-6.1-sol", 1_050_000, 128_000],
			["openai/gpt-6.1-terra", 1_050_000, 128_000],
			["openai/gpt-6.2-astra", 1_050_000, 128_000],
			["openai/gpt-6.2-sol", 1_050_000, 128_000],
			["openai/gpt-6.3-astra", 1_050_000, 128_000],
			["openai/gpt-6-astra", 1_050_000, 128_000],
			["openai/gpt-6-sol", 1_050_000, 128_000],
			["openai/gpt-6-luna", 1_050_000, 128_000],
			["openai/gpt-5.6-sol", 1_050_000, 128_000],
			["openai/gpt-5.6-terra", 1_050_000, 128_000],
			["openai/gpt-5.6-luna", 1_050_000, 128_000],
			// The subscription backend publishes a window and no output cap — its
			// catalogue's rows carry a `context_window` and nothing shaped like a
			// token limit — so the third column is the window itself, the same
			// reading as the MiniMax and Ollama rows around it.
			["chatgpt/gpt-6.3-astra", 272_000, 272_000],
			["chatgpt/gpt-6-astra", 272_000, 272_000],
			["chatgpt/gpt-6.1-sol", 272_000, 272_000],
			["chatgpt/gpt-6-sol", 272_000, 272_000],
			["chatgpt/gpt-6-luna", 272_000, 272_000],
			["chatgpt/gpt-5.6-sol", 272_000, 272_000],
			["chatgpt/gpt-5.6-terra", 272_000, 272_000],
			["chatgpt/gpt-5.6-luna", 272_000, 272_000],
			["chatgpt/gpt-5.5", 272_000, 272_000],
			["google/gemini-4-carbon", 1_048_576, 65_536],
			["google/gemini-4-argon", 1_048_576, 65_536],
			["google/gemini-4-hydrogen", 1_048_576, 65_536],
			["google/gemini-helium", 1_048_576, 65_536],
			["google/gemini-3.8-flash", 1_048_576, 65_536],
			["google/gemini-3.1-pro-preview", 1_048_576, 65_536],
			// The Gemini subscription states a window per row and no output cap
			// anywhere — 1,048,576 for every Gemini id and 256,000 for the two
			// Gemma ones — so the third column is the window, the same reading as
			// the subscription block above it.
			["gemini/gemini-3.1-pro-preview", 1_048_576, 1_048_576],
			["gemini/gemini-3.1-pro-preview-customtools", 1_048_576, 1_048_576],
			["gemini/gemini-3-pro-preview", 1_048_576, 1_048_576],
			["gemini/gemini-3-flash-preview", 1_048_576, 1_048_576],
			["gemini/gemini-3.5-flash", 1_048_576, 1_048_576],
			["gemini/gemini-3.8-flash", 1_048_576, 1_048_576],
			["gemini/gemini-2.5-pro", 1_048_576, 1_048_576],
			["gemini/gemini-3-flash", 1_048_576, 1_048_576],
			["gemini/gemini-3.1-flash-lite", 1_048_576, 1_048_576],
			["gemini/gemini-3.5-flash-lite", 1_048_576, 1_048_576],
			["gemini/gemma-4-31b-it", 256_000, 256_000],
			["gemini/gemma-4-26b-a4b-it", 256_000, 256_000],
			// MiniMax publishes a window per model and no output cap for any of
			// them, so the third column is the window itself rather than a
			// published limit. Both consumers clamp it (20k for the compaction
			// reserve, 64k for escalation), which is what makes a row that says
			// "not an output cap" safe to carry at all.
			["minimax/minimax-m4", 1_000_000, 1_000_000],
			["minimax/minimax-m4-highspeed", 1_000_000, 1_000_000],
			["minimax/minimax-m3", 1_000_000, 1_000_000],
			["minimax/minimax-m2.7", 204_800, 204_800],
			["minimax/minimax-m2.7-highspeed", 204_800, 204_800],
			["minimax/minimax-m2.5", 204_800, 204_800],
			["minimax/minimax-m2.5-highspeed", 204_800, 204_800],

			// The same stand-in for the second vendor in that situation. Mistral
			// publishes a `contextLength` and no `outputTokenLimit` on any of these
			// five cards, its reference states no default for `max_tokens`, and the
			// only bound in writing is the one MiniMax's note quotes — the prompt
			// plus `max_tokens` cannot exceed the context length. So the third
			// column is the window for all five.
			["mistral/mistral-5-flash", 1_048_576, 256_000],
			["mistral/mistral-5-nano", 1_048_576, 256_000],
			["mistral/mistral-large-4", 1_048_576, 1_048_576],
			["mistral/mistral-large-2512", 262_144, 262_144],
			["mistral/mistral-medium-3-5", 262_144, 262_144],
			["mistral/mistral-small-2603", 262_144, 262_144],
			["mistral/codestral-2508", 131_072, 131_072],
			["tencent/hy4", 1_048_576, 65_536],
			["tencent/hy4-preview", 1_024_000, 64_000],
			["tencent/hy3", 256_000, 128_000],
			["xiaomi/mimo-v2.6-flash", 1_048_576, 131_072],
			["xiaomi/mimo-v2.6-pro", 1_048_576, 131_072],
			["kimi-cn/kimi-k3.1-pro", 1_048_576, 131_072],
			["kimi-cn/kimi-k3.1-pro-highspeed", 1_048_576, 131_072],
			["kimi-cn/kimi-k3", 1_048_576, 131_072],
			["kimi-cn/kimi-k2.7-code", 262_144, 32_768],
			["kimi-cn/kimi-k2.7-code-highspeed", 262_144, 32_768],
			["kimi-cn/kimi-k2.6", 262_144, 32_768],
			["kimi-code/kimi-for-coding", 1_048_576, 32_768],
			["kimi-code/kimi-for-coding-highspeed", 262_144, 32_768],
			["kimi-code/k3", 1_048_576, 131_072],
			["kimi-code/k3-256k", 262_144, 131_072],
			["kimi-code/k3.1-pro", 1_048_576, 131_072],
			["kimi-code/k3.1-pro-highspeed", 1_048_576, 131_072],
			["kimi-code/k3.2-flash", 1_048_576, 131_072],
			["kimi-code-cn/kimi-for-coding", 1_048_576, 32_768],
			["kimi-code-cn/kimi-for-coding-highspeed", 262_144, 32_768],
			["kimi-code-cn/k3", 1_048_576, 131_072],
			["kimi-code-cn/k3-256k", 262_144, 131_072],
			["kimi-code-cn/k3.1-pro", 1_048_576, 131_072],
			["kimi-code-cn/k3.1-pro-highspeed", 1_048_576, 131_072],
			["kimi-code-cn/k3.2-flash", 1_048_576, 131_072],
			["meta/muse-ember-1.1", 1_048_576, 524_288],
			["meta/muse-spark-1.1", 1_048_576, 131_072],
			["meta/muse-spark-1.2", 1_048_576, 131_072],
			["meta/muse-spark-1.2-contributor", 1_048_576, 131_072],
			["meta/muse-spark-1.3", 1_048_576, 131_072],
			["meta/muse-spark-1.3-contributor", 1_048_576, 131_072],
			["meta/muse-wonder-1.0", 1_048_576, 131_072],
			["alibaba/qwen4-max", 1_000_000, 262_144],
			["alibaba/qwen4-35b-a3b", 1_000_000, 262_144],
			["alibaba/qwen3.8-max", 1_000_000, 131_072],
			["alibaba/qwen3.8-flash", 1_000_000, 131_072],
			["alibaba/qwen3.8-omni-flash", 1_000_000, 131_072],
			["alibaba/qwen3.7-max", 1_000_000, 131_072],
			["alibaba/qwen3.7-plus", 1_000_000, 131_072],
			["alibaba/qwen3.7-flash", 1_000_000, 131_072],
			["alibaba/qwen3.6-plus", 1_000_000, 65_536],
			["alibaba/qwen3.6-flash", 1_000_000, 65_536],
			["alibaba/qwen3.6-27b", 262_144, 65_536],
			["alibaba/qwen3.6-35b-a3b", 262_144, 65_536],
			["alibaba/qwen3.5-plus", 1_000_000, 65_536],
			["alibaba/qwen3.5-flash", 1_000_000, 65_536],
			["alibaba/qwen3.5-27b", 262_144, 65_536],
			["alibaba/qwen3.5-35b-a3b", 262_144, 65_536],
			["alibaba/qwen3.5-397b-a17b", 262_144, 65_536],
			["alibaba/qwen3.5-122b-a10b", 262_144, 65_536],
			["alibaba/qwen3-coder-flash", 1_000_000, 65_536],
			["alibaba/qwen3-vl-plus", 262_144, 32_768],
			["alibaba/qwen-plus", 1_000_000, 32_768],
			["alibaba/qwen-flash", 1_000_000, 32_768],
			["alibaba/qwen-max", 32_768, 8_192],
			["volcengine/doubao-seed-2-2-turbo-261215", 1_048_576, 262_144],
			["volcengine/doubao-seed-evolving", 1_048_576, 262_144],
			["volcengine/doubao-seed-2-1-pro-260915", 1_048_576, 262_144],
			["volcengine/doubao-seed-2-1-lite-260915", 1_048_576, 262_144],
			["volcengine/doubao-seed-2-0-pro-260215", 262_144, 131_072],
			["volcengine/doubao-seed-2-0-lite-260428", 262_144, 131_072],
			["volcengine/doubao-seed-2-0-mini-260428", 262_144, 131_072],
			["volcengine/doubao-seed-character-260628", 131_072, 32_768],
			["volcengine/doubao-seed-character-251128", 131_072, 32_768],
			["siliconflow/deepseek-ai/DeepSeek-V4-Pro", 1_049_000, 393_000],
			["siliconflow/deepseek-ai/DeepSeek-V4-Flash", 1_000_000, 384_000],
			["siliconflow/zai-org/GLM-5.3", 1_048_576, 131_072],
			["siliconflow/zai-org/GLM-5.3-Flash", 1_048_576, 131_072],
			["siliconflow/zai-org/GLM-5.2", 1_049_000, 262_000],
			["siliconflow/Qwen/Qwen3.8-27B", 262_144, 131_072],
			["siliconflow/Qwen/Qwen3.6-27B", 262_144, 65_536],
			["siliconflow/Qwen/Qwen3.6-35B-A3B", 262_144, 65_536],
			["siliconflow/Qwen/Qwen3.5-27B", 262_144, 65_536],
			["siliconflow/Qwen/Qwen3.5-35B-A3B", 262_144, 65_536],
			["siliconflow/Qwen/Qwen3.5-9B", 262_144, 65_536],
			["siliconflow/Qwen/Qwen3.5-4B", 262_144, 65_536],
			["siliconflow/meituan-longcat/LongCat-2.0", 1_048_576, 131_072],

			// Ollama Cloud: each window is what the model's own `show` page states,
			// and Ollama publishes no output cap for any of them — the third column
			// is the window itself, the same stand-in the two vendors above take.
			// `nemotron-3-nano:30b` states its key with the architecture prefix and
			// `nemotron-3-ultra` reports the bare `context_length`, which is why the
			// reader matches on the suffix.
			["ollama-cloud/kimi-k3", 1_048_576, 1_048_576],
			["ollama-cloud/minimax-m3", 512_000, 512_000],
			["ollama-cloud/mistral-large-4", 1_048_576, 1_048_576],
			["ollama-cloud/deepseek-v4-pro:0813", 1_048_576, 1_048_576],
			["ollama-cloud/deepseek-v4.1-flash", 1_048_576, 1_048_576],
			["ollama-cloud/gpt-oss:120b", 131_072, 131_072],
			["ollama-cloud/kimi-k2.6", 262_144, 262_144],
			["ollama-cloud/minimax-m2.7", 196_608, 196_608],
			["ollama-cloud/nemotron-3-super", 262_144, 262_144],
			["ollama-cloud/glm-5.2", 1_048_576, 1_048_576],
			["ollama-cloud/glm-5.3-flash", 1_048_576, 1_048_576],
			["ollama-cloud/kimi-k2.7-code", 262_144, 262_144],
			["ollama-cloud/nemotron-3-nano:30b", 262_144, 262_144],
			["ollama-cloud/gemma4:31b", 262_144, 262_144],
			["ollama-cloud/glm-5.3", 1_048_576, 1_048_576],
			["ollama-cloud/mistral-large-3:675b", 262_144, 262_144],
			["ollama-cloud/nemotron-3-ultra", 262_144, 262_144],
			["ollama-cloud/gpt-oss:20b", 131_072, 131_072],

			// The gateway, swept 2026-09-28. These are the numbers the compaction threshold
			// is derived from, so they are transcribed rather than rounded:
			// `hy4-preview` on Go is 1,024,000 rather than 1M.
			["opencode-zen/big-pickle", 200_000, 32_000],
			["opencode-zen/claude-fable-5", 1_000_000, 128_000],
			["opencode-zen/claude-fable-5-1", 1_000_000, 128_000],
			["opencode-zen/claude-fable-5-2", 1_000_000, 128_000],
			["opencode-zen/claude-haiku-4-5", 200_000, 64_000],
			["opencode-zen/claude-haiku-5-5", 1_000_000, 128_000],
			["opencode-zen/claude-opus-4-5", 200_000, 64_000],
			["opencode-zen/claude-opus-4-6", 1_000_000, 128_000],
			["opencode-zen/claude-opus-4-7", 1_000_000, 128_000],
			["opencode-zen/claude-opus-4-8", 1_000_000, 128_000],
			["opencode-zen/claude-opus-5", 1_000_000, 128_000],
			["opencode-zen/claude-opus-5-5", 1_000_000, 128_000],
			["opencode-zen/claude-opus-5-6", 1_000_000, 128_000],
			["opencode-zen/claude-sonnet-4", 1_000_000, 64_000],
			["opencode-zen/claude-sonnet-4-5", 1_000_000, 64_000],
			["opencode-zen/claude-sonnet-4-6", 1_000_000, 64_000],
			["opencode-zen/claude-sonnet-5", 1_000_000, 128_000],
			["opencode-zen/claude-sonnet-5-5", 1_000_000, 128_000],
			["opencode-zen/claude-sonnet-5-6", 1_000_000, 128_000],
			["opencode-zen/deepseek-v4-flash", 1_000_000, 384_000],
			["opencode-zen/deepseek-v4-flash-vision-exp", 1_000_000, 384_000],
			["opencode-zen/deepseek-v4-pro", 1_000_000, 384_000],
			["opencode-zen/deepseek-v4.1-flash", 1_000_000, 384_000],
			["opencode-zen/exo-free", 1_048_576, 131_072],
			["opencode-zen/fledge-alpha-free", 1_048_576, 131_072],
			["opencode-zen/gemini-3-flash", 1_048_576, 65_536],
			["opencode-zen/gemini-3.1-pro", 1_048_576, 65_536],
			["opencode-zen/gemini-3.5-flash", 1_048_576, 65_536],
			["opencode-zen/gemini-3.5-flash-lite", 1_048_576, 65_536],
			["opencode-zen/gemini-3.6-flash", 1_048_576, 65_536],
			["opencode-zen/gemini-3.7-flash", 1_048_576, 65_536],
			["opencode-zen/gemini-3.8-flash", 1_048_576, 65_536],
			["opencode-zen/gemini-helium", 1_048_576, 65_536],
			["opencode-zen/glm-5", 204_800, 131_072],
			["opencode-zen/glm-5.1", 204_800, 131_072],
			["opencode-zen/glm-5.2", 1_000_000, 131_072],
			["opencode-zen/glm-5.3", 1_000_000, 131_072],
			["opencode-zen/glm-5.3-fast", 1_000_000, 131_072],
			["opencode-zen/glm-5.3-flash", 1_000_000, 131_072],
			["opencode-zen/gpt-5", 400_000, 128_000],
			["opencode-zen/gpt-5-codex", 400_000, 128_000],
			["opencode-zen/gpt-5-nano", 400_000, 128_000],
			["opencode-zen/gpt-5.1", 400_000, 128_000],
			["opencode-zen/gpt-5.1-codex", 400_000, 128_000],
			["opencode-zen/gpt-5.1-codex-max", 400_000, 128_000],
			["opencode-zen/gpt-5.1-codex-mini", 400_000, 128_000],
			["opencode-zen/gpt-5.2", 400_000, 128_000],
			["opencode-zen/gpt-5.2-codex", 400_000, 128_000],
			["opencode-zen/gpt-5.3-codex", 400_000, 128_000],
			["opencode-zen/gpt-5.3-codex-spark", 128_000, 128_000],
			["opencode-zen/gpt-5.4", 1_050_000, 128_000],
			["opencode-zen/gpt-5.4-mini", 400_000, 128_000],
			["opencode-zen/gpt-5.4-nano", 400_000, 128_000],
			["opencode-zen/gpt-5.4-pro", 1_050_000, 128_000],
			["opencode-zen/gpt-5.5", 1_050_000, 128_000],
			["opencode-zen/gpt-5.5-pro", 1_050_000, 128_000],
			["opencode-zen/gpt-5.6-luna", 1_050_000, 128_000],
			["opencode-zen/gpt-5.6-sol", 1_050_000, 128_000],
			["opencode-zen/gpt-5.6-terra", 1_050_000, 128_000],
			["opencode-zen/gpt-6-astra", 1_050_000, 128_000],
			["opencode-zen/gpt-6-luna", 1_050_000, 128_000],
			["opencode-zen/gpt-6-sol", 1_050_000, 128_000],
			["opencode-zen/gpt-6.1-sol", 1_050_000, 128_000],
			["opencode-zen/gpt-6.2-astra", 1_050_000, 128_000],
			["opencode-zen/gpt-6.2-sol", 1_050_000, 128_000],
			["opencode-zen/gpt-6.3-astra", 1_050_000, 128_000],
			["opencode-zen/grok-4.5", 500_000, 500_000],
			["opencode-zen/grok-4.6", 500_000, 500_000],
			["opencode-zen/grok-4.7", 500_000, 500_000],
			["opencode-zen/grok-build-0.1", 256_000, 256_000],
			["opencode-zen/kimi-k2.5", 262_144, 65_536],
			["opencode-zen/kimi-k2.6", 262_144, 65_536],
			["opencode-zen/kimi-k2.7-code", 262_144, 262_144],
			["opencode-zen/kimi-k3", 1_048_576, 131_072],
			["opencode-zen/kimi-k3.1-pro-fast", 1_048_576, 131_072],
			["opencode-zen/ling-3.0-flash-fin-free", 262_144, 32_768],
			["opencode-zen/ling-3.1-flash-free", 262_144, 32_768],
			["opencode-zen/longcat-2.5-preview-free", 1_000_000, 131_072],
			["opencode-zen/mimo-v2.6-flash-free", 200_000, 32_000],
			["opencode-zen/minimax-m2.5", 204_800, 131_072],
			["opencode-zen/minimax-m2.7", 204_800, 131_072],
			["opencode-zen/minimax-m3", 512_000, 128_000],
			["opencode-zen/mistral-large-4", 524_288, 262_144],
			["opencode-zen/muse-ember-1.1", 1_048_576, 270_000],
			["opencode-zen/muse-spark-1.2", 1_048_576, 131_072],
			["opencode-zen/muse-spark-1.2-contributor-free", 1_048_576, 131_072],
			["opencode-zen/muse-spark-1.3", 1_048_576, 131_072],
			["opencode-zen/muse-spark-1.3-contributor-free", 1_048_576, 131_072],
			["opencode-zen/nemotron-3-ultra-free", 1_000_000, 128_000],
			["opencode-zen/nemotron-3.5-lightning-free", 262_144, 262_144],
			["opencode-zen/qwen3.5-plus", 262_144, 65_536],
			["opencode-zen/qwen3.6-plus", 262_144, 65_536],
			["opencode-zen/qwen3.8-flash", 1_000_000, 131_072],
			["opencode-zen/qwen3.8-max", 262_144, 131_072],
			["opencode-zen/space-bunny-free", 1_048_576, 524_288],
			["opencode-go/deepseek-v4-flash", 1_000_000, 384_000],
			["opencode-go/deepseek-v4-flash-vision-exp", 1_000_000, 384_000],
			["opencode-go/deepseek-v4-pro", 1_000_000, 384_000],
			["opencode-go/deepseek-v4.1-flash", 1_000_000, 384_000],
			["opencode-go/glm-5.2", 1_000_000, 131_072],
			["opencode-go/glm-5.3", 1_000_000, 131_072],
			["opencode-go/glm-5.3-fast", 1_000_000, 131_072],
			["opencode-go/glm-5.3-flash", 1_000_000, 131_072],
			["opencode-go/glm-5.4", 1_000_000, 131_072],
			["opencode-go/gpt-5.6-luna", 1_050_000, 128_000],
			["opencode-go/gpt-6-luna", 1_050_000, 128_000],
			["opencode-go/grok-4.5", 500_000, 500_000],
			["opencode-go/grok-4.6", 500_000, 500_000],
			["opencode-go/grok-4.7", 500_000, 500_000],
			["opencode-go/hy3", 256_000, 128_000],
			["opencode-go/hy4", 1_048_576, 65_536],
			["opencode-go/hy4-preview", 1_024_000, 64_000],
			["opencode-go/kimi-k2.6", 262_144, 65_536],
			["opencode-go/kimi-k2.7-code", 262_144, 262_144],
			["opencode-go/kimi-k3", 1_048_576, 131_072],
			["opencode-go/kimi-k3.1-pro", 1_048_576, 131_072],
			["opencode-go/kimi-k3.1-pro-fast", 1_048_576, 131_072],
			["opencode-go/kimi-k3.2-flash", 1_048_576, 131_072],
			["opencode-go/longcat-2.0", 1_000_000, 131_072],
			["opencode-go/longcat-2.5-preview-free", 1_000_000, 131_072],
			["opencode-go/mimo-v2.5", 1_000_000, 128_000],
			["opencode-go/mimo-v2.5-pro", 1_048_576, 128_000],
			["opencode-go/mimo-v2.6-flash", 1_048_576, 131_072],
			["opencode-go/mimo-v2.6-pro", 1_048_576, 131_072],
			["opencode-go/minimax-m2.7", 204_800, 131_072],
			["opencode-go/minimax-m3", 1_000_000, 131_072],
			["opencode-go/minimax-m4", 1_000_000, 262_144],
			["opencode-go/muse-ember-1.1", 1_048_576, 270_000],
			["opencode-go/muse-spark-1.2-contributor", 1_048_576, 131_072],
			["opencode-go/muse-spark-1.3-contributor", 1_048_576, 131_072],
			["opencode-go/qwen3.6-plus", 1_000_000, 65_536],
			["opencode-go/qwen3.7-max", 1_000_000, 65_536],
			["opencode-go/qwen3.7-plus", 1_000_000, 65_536],
			["opencode-go/qwen3.8-flash", 1_000_000, 131_072],
			["opencode-go/qwen3.8-max", 1_000_000, 131_072],
			["opencode-go/space-bunny", 1_048_576, 524_288],
			["opencode-zen-oai/big-pickle", 200_000, 32_000],
			["opencode-zen-oai/claude-fable-5", 1_000_000, 128_000],
			["opencode-zen-oai/claude-fable-5-1", 1_000_000, 128_000],
			["opencode-zen-oai/claude-fable-5-2", 1_000_000, 128_000],
			["opencode-zen-oai/claude-haiku-4-5", 200_000, 64_000],
			["opencode-zen-oai/claude-haiku-5-5", 1_000_000, 128_000],
			["opencode-zen-oai/claude-opus-4-5", 200_000, 64_000],
			["opencode-zen-oai/claude-opus-4-6", 1_000_000, 128_000],
			["opencode-zen-oai/claude-opus-4-7", 1_000_000, 128_000],
			["opencode-zen-oai/claude-opus-4-8", 1_000_000, 128_000],
			["opencode-zen-oai/claude-opus-5", 1_000_000, 128_000],
			["opencode-zen-oai/claude-opus-5-5", 1_000_000, 128_000],
			["opencode-zen-oai/claude-opus-5-6", 1_000_000, 128_000],
			["opencode-zen-oai/claude-sonnet-4", 1_000_000, 64_000],
			["opencode-zen-oai/claude-sonnet-4-5", 1_000_000, 64_000],
			["opencode-zen-oai/claude-sonnet-4-6", 1_000_000, 64_000],
			["opencode-zen-oai/claude-sonnet-5", 1_000_000, 128_000],
			["opencode-zen-oai/claude-sonnet-5-5", 1_000_000, 128_000],
			["opencode-zen-oai/claude-sonnet-5-6", 1_000_000, 128_000],
			["opencode-zen-oai/deepseek-v4-flash", 1_000_000, 384_000],
			["opencode-zen-oai/deepseek-v4-flash-vision-exp", 1_000_000, 384_000],
			["opencode-zen-oai/deepseek-v4-pro", 1_000_000, 384_000],
			["opencode-zen-oai/deepseek-v4.1-flash", 1_000_000, 384_000],
			["opencode-zen-oai/exo-free", 1_048_576, 131_072],
			["opencode-zen-oai/fledge-alpha-free", 1_048_576, 131_072],
			["opencode-zen-oai/gemini-3-flash", 1_048_576, 65_536],
			["opencode-zen-oai/gemini-3.1-pro", 1_048_576, 65_536],
			["opencode-zen-oai/gemini-3.5-flash", 1_048_576, 65_536],
			["opencode-zen-oai/gemini-3.5-flash-lite", 1_048_576, 65_536],
			["opencode-zen-oai/gemini-3.6-flash", 1_048_576, 65_536],
			["opencode-zen-oai/gemini-3.7-flash", 1_048_576, 65_536],
			["opencode-zen-oai/gemini-3.8-flash", 1_048_576, 65_536],
			["opencode-zen-oai/gemini-helium", 1_048_576, 65_536],
			["opencode-zen-oai/glm-5", 204_800, 131_072],
			["opencode-zen-oai/glm-5.1", 204_800, 131_072],
			["opencode-zen-oai/glm-5.2", 1_000_000, 131_072],
			["opencode-zen-oai/glm-5.3", 1_000_000, 131_072],
			["opencode-zen-oai/glm-5.3-fast", 1_000_000, 131_072],
			["opencode-zen-oai/glm-5.3-flash", 1_000_000, 131_072],
			["opencode-zen-oai/gpt-5", 400_000, 128_000],
			["opencode-zen-oai/gpt-5-codex", 400_000, 128_000],
			["opencode-zen-oai/gpt-5-nano", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.1", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.1-codex", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.1-codex-max", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.1-codex-mini", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.2", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.2-codex", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.3-codex", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.3-codex-spark", 128_000, 128_000],
			["opencode-zen-oai/gpt-5.4", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-5.4-mini", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.4-nano", 400_000, 128_000],
			["opencode-zen-oai/gpt-5.4-pro", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-5.5", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-5.5-pro", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-5.6-luna", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-5.6-sol", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-5.6-terra", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-6-astra", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-6-luna", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-6-sol", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-6.1-sol", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-6.2-astra", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-6.2-sol", 1_050_000, 128_000],
			["opencode-zen-oai/gpt-6.3-astra", 1_050_000, 128_000],
			["opencode-zen-oai/grok-4.5", 500_000, 500_000],
			["opencode-zen-oai/grok-4.6", 500_000, 500_000],
			["opencode-zen-oai/grok-4.7", 500_000, 500_000],
			["opencode-zen-oai/grok-build-0.1", 256_000, 256_000],
			["opencode-zen-oai/kimi-k2.5", 262_144, 65_536],
			["opencode-zen-oai/kimi-k2.6", 262_144, 65_536],
			["opencode-zen-oai/kimi-k2.7-code", 262_144, 262_144],
			["opencode-zen-oai/kimi-k3", 1_048_576, 131_072],
			["opencode-zen-oai/kimi-k3.1-pro-fast", 1_048_576, 131_072],
			["opencode-zen-oai/ling-3.0-flash-fin-free", 262_144, 32_768],
			["opencode-zen-oai/ling-3.1-flash-free", 262_144, 32_768],
			["opencode-zen-oai/longcat-2.5-preview-free", 1_000_000, 131_072],
			["opencode-zen-oai/mimo-v2.6-flash-free", 200_000, 32_000],
			["opencode-zen-oai/minimax-m2.5", 204_800, 131_072],
			["opencode-zen-oai/minimax-m2.7", 204_800, 131_072],
			["opencode-zen-oai/minimax-m3", 512_000, 128_000],
			["opencode-zen-oai/mistral-large-4", 524_288, 262_144],
			["opencode-zen-oai/muse-ember-1.1", 1_048_576, 270_000],
			["opencode-zen-oai/muse-spark-1.2", 1_048_576, 131_072],
			["opencode-zen-oai/muse-spark-1.2-contributor-free", 1_048_576, 131_072],
			["opencode-zen-oai/muse-spark-1.3", 1_048_576, 131_072],
			["opencode-zen-oai/muse-spark-1.3-contributor-free", 1_048_576, 131_072],
			["opencode-zen-oai/nemotron-3-ultra-free", 1_000_000, 128_000],
			["opencode-zen-oai/nemotron-3.5-lightning-free", 262_144, 262_144],
			["opencode-zen-oai/qwen3.5-plus", 262_144, 65_536],
			["opencode-zen-oai/qwen3.6-plus", 262_144, 65_536],
			["opencode-zen-oai/qwen3.8-flash", 1_000_000, 131_072],
			["opencode-zen-oai/qwen3.8-max", 262_144, 131_072],
			["opencode-zen-oai/space-bunny-free", 1_048_576, 524_288],
			["opencode-go-oai/deepseek-v4-flash", 1_000_000, 384_000],
			["opencode-go-oai/deepseek-v4-flash-vision-exp", 1_000_000, 384_000],
			["opencode-go-oai/deepseek-v4-pro", 1_000_000, 384_000],
			["opencode-go-oai/deepseek-v4.1-flash", 1_000_000, 384_000],
			["opencode-go-oai/glm-5.2", 1_000_000, 131_072],
			["opencode-go-oai/glm-5.3", 1_000_000, 131_072],
			["opencode-go-oai/glm-5.3-fast", 1_000_000, 131_072],
			["opencode-go-oai/glm-5.3-flash", 1_000_000, 131_072],
			["opencode-go-oai/glm-5.4", 1_000_000, 131_072],
			["opencode-go-oai/gpt-5.6-luna", 1_050_000, 128_000],
			["opencode-go-oai/gpt-6-luna", 1_050_000, 128_000],
			["opencode-go-oai/grok-4.5", 500_000, 500_000],
			["opencode-go-oai/grok-4.6", 500_000, 500_000],
			["opencode-go-oai/grok-4.7", 500_000, 500_000],
			["opencode-go-oai/hy3", 256_000, 128_000],
			["opencode-go-oai/hy4", 1_048_576, 65_536],
			["opencode-go-oai/hy4-preview", 1_024_000, 64_000],
			["opencode-go-oai/kimi-k2.6", 262_144, 65_536],
			["opencode-go-oai/kimi-k2.7-code", 262_144, 262_144],
			["opencode-go-oai/kimi-k3", 1_048_576, 131_072],
			["opencode-go-oai/kimi-k3.1-pro", 1_048_576, 131_072],
			["opencode-go-oai/kimi-k3.1-pro-fast", 1_048_576, 131_072],
			["opencode-go-oai/kimi-k3.2-flash", 1_048_576, 131_072],
			["opencode-go-oai/longcat-2.0", 1_000_000, 131_072],
			["opencode-go-oai/longcat-2.5-preview-free", 1_000_000, 131_072],
			["opencode-go-oai/mimo-v2.5", 1_000_000, 128_000],
			["opencode-go-oai/mimo-v2.5-pro", 1_048_576, 128_000],
			["opencode-go-oai/mimo-v2.6-flash", 1_048_576, 131_072],
			["opencode-go-oai/mimo-v2.6-pro", 1_048_576, 131_072],
			["opencode-go-oai/minimax-m2.7", 204_800, 131_072],
			["opencode-go-oai/minimax-m3", 1_000_000, 131_072],
			["opencode-go-oai/minimax-m4", 1_000_000, 262_144],
			["opencode-go-oai/muse-ember-1.1", 1_048_576, 270_000],
			["opencode-go-oai/muse-spark-1.2-contributor", 1_048_576, 131_072],
			["opencode-go-oai/muse-spark-1.3-contributor", 1_048_576, 131_072],
			["opencode-go-oai/qwen3.6-plus", 1_000_000, 65_536],
			["opencode-go-oai/qwen3.7-max", 1_000_000, 65_536],
			["opencode-go-oai/qwen3.7-plus", 1_000_000, 65_536],
			["opencode-go-oai/qwen3.8-flash", 1_000_000, 131_072],
			["opencode-go-oai/qwen3.8-max", 1_000_000, 131_072],
			["opencode-go-oai/space-bunny", 1_048_576, 524_288],
			["openrouter/anthropic/claude-fable-5.1", 1_000_000, 128_000],
			["openrouter/anthropic/claude-fable-5.2", 1_000_000, 128_000],
			["openrouter/anthropic/claude-opus-5.6", 1_000_000, 128_000],
			["openrouter/anthropic/claude-sonnet-5.6", 1_000_000, 128_000],
			["openrouter/deepseek/deepseek-v4.1-flash", 1_048_576, 393_216],
			["openrouter/google/gemini-3.8-flash", 1_048_576, 65_536],
			["openrouter/google/gemini-helium", 1_048_576, 65_536],
			["openrouter/meta/muse-ember-1.1", 1_048_576, 524_288],
			["openrouter/minimax/minimax-m4", 1_048_576, 262_144],
			["openrouter/mistralai/mistral-5-flash", 1_048_576, 262_144],
			["openrouter/mistralai/mistral-5-nano", 1_048_576, 262_144],
			["openrouter/moonshotai/kimi-k3", 1_048_576, 943_718],
			["openrouter/moonshotai/kimi-k3.1-pro", 1_048_576, 943_718],
			["openrouter/openai/gpt-6.1-sol", 1_050_000, 128_000],
			["openrouter/openai/gpt-6.1-terra", 1_050_000, 128_000],
			["openrouter/openai/gpt-6.2-astra", 1_050_000, 128_000],
			["openrouter/openai/gpt-6.2-sol", 1_050_000, 128_000],
			["openrouter/openai/gpt-6.3-astra", 1_050_000, 128_000],
			["openrouter/x-ai/grok-4.7", 500_000, 450_000],
			["openrouter/z-ai/glm-5.4", 1_048_576, 131_072],
		]);
	});

	test("the models that always think do not claim a medium effort", () => {
		// `reasoning: true` makes the adapters ask for "medium" when the caller
		// states no level, which is only safe where "medium" is a value the vendor
		// takes. Every Anthropic row claims it and so do the seven OpenAI ones, the
		// two DeepSeek ones (medium maps to high) and the Gemini rows with a stated
		// vocabulary — 3.8 Flash and 4 Argon. What is listed here is the opposite
		// decision, and it is the interesting one: K3's
		// effort set is low/high/max and GLM-5.3's is max/high/low, so asking either
		// for "medium" asks for a depth it has no word for.
		//
		// Gemini 3.1 Pro is here for a different reason: it thinks and cannot be
		// told not to, but its page states no effort values at all, so "medium" is
		// unconfirmed for it. Saying nothing leaves the model at its own default,
		// which is the same thing we would have asked for anyway.
		// Split in two, and the split is a partition rather than an exception: the
		// rows below are the ones where asking "medium" is a question the vendor's
		// pages never answer — a vocabulary without the word (Kimi, GLM), a model
		// that thinks with no values stated (Gemini 3.1 Pro), no effort control at
		// all (MiniMax), or six depths with only the ends described (Mistral) —
		// and the resellers are the ones whose vendor published nothing about
		// thinking at all. Both are right to say "not medium", for reasons that
		// have nothing to do with each other, and the second group is 268 rows
		// long — a third of the catalog — which would bury the first. The gateway
		// rows are held by the assertion directly below, which is exhaustive over
		// the same set.
		const alwaysThinking = BUILT_IN_REFS.filter((ref) => !resolveModel(ref)?.reasoning && !isReseller(ref));
		expect(alwaysThinking).toEqual([
			"kimi/kimi-k3.1-pro",
			"kimi/kimi-k3.1-pro-highspeed",
			"kimi/kimi-k3",
			"kimi/kimi-k2.7-code",
			"kimi/kimi-k2.7-code-highspeed",
			"kimi/kimi-k2.6",
			"glm/glm-5.4",
			"glm/glm-5.3",
			"glm/glm-5.3-flash",
			"glm/glm-5.3-flashx",
			"glm/glm-4.7",
			"glm/glm-4.7-flashx",
			"glm/glm-4.6",
			"google/gemini-3.1-pro-preview",
			// MiniMax: M3 states that its thinking is off unless a request asks,
			// which is what sending nothing gets, and the M2.x line documents no
			// effort control on the OpenAI wire at all. So every one of them is
			// right here by asking for nothing.
			"minimax/minimax-m3",
			"minimax/minimax-m2.7",
			"minimax/minimax-m2.7-highspeed",
			"minimax/minimax-m2.5",
			"minimax/minimax-m2.5-highspeed",
			// Mistral: the endpoint's schema enumerates six depths but the guide
			// gives behavior to `high` and `none` only and recommends `high` for
			// agentic and code work, so what `medium` asks of these models is
			// written nowhere — the default sends nothing and /think can ask for
			// the documented value. Large 3 and Codestral state text output only;
			// they have no depth to ask for at all.
			"mistral/mistral-5-flash",
			"mistral/mistral-5-nano",
			"mistral/mistral-large-4",
			"mistral/mistral-large-2512",
			"mistral/mistral-medium-3-5",
			"mistral/mistral-small-2603",
			"mistral/codestral-2508",
			// TokenHub documents `none`/`high` for hy4 and nothing above those; the
			// MiMo, Kimi and Kimi Code rows have the same "no `medium` in the
			// vocabulary" shape as the Kimi rows above. Meta is the one new vendor
			// whose page states an effort vocabulary with `medium` in it, so its six
			// rows claim `reasoning: true` and are absent here.
			"tencent/hy4",
			"tencent/hy4-preview",
			"tencent/hy3",
			"xiaomi/mimo-v2.6-flash",
			"xiaomi/mimo-v2.6-pro",
			"kimi-cn/kimi-k3.1-pro",
			"kimi-cn/kimi-k3.1-pro-highspeed",
			"kimi-cn/kimi-k3",
			"kimi-cn/kimi-k2.7-code",
			"kimi-cn/kimi-k2.7-code-highspeed",
			"kimi-cn/kimi-k2.6",
			"kimi-code/kimi-for-coding",
			"kimi-code/kimi-for-coding-highspeed",
			"kimi-code/k3",
			"kimi-code/k3-256k",
			"kimi-code/k3.1-pro",
			"kimi-code/k3.1-pro-highspeed",
			"kimi-code/k3.2-flash",
			"kimi-code-cn/kimi-for-coding",
			"kimi-code-cn/kimi-for-coding-highspeed",
			"kimi-code-cn/k3",
			"kimi-code-cn/k3-256k",
			"kimi-code-cn/k3.1-pro",
			"kimi-code-cn/k3.1-pro-highspeed",
			"kimi-code-cn/k3.2-flash",
			// Bailian, Ark and SiliconFlow: each vendor exposes a thinking mode
			// somewhere, but none documents that this OpenAI-compatible wire maps
			// our low/medium/high vocabulary to it, so the rows ask for nothing
			// by default and `/think` still sends a level the user names.
			"alibaba/qwen4-max",
			"alibaba/qwen4-35b-a3b",
			"alibaba/qwen3.8-max",
			"alibaba/qwen3.8-flash",
			"alibaba/qwen3.8-omni-flash",
			"alibaba/qwen3.7-max",
			"alibaba/qwen3.7-plus",
			"alibaba/qwen3.7-flash",
			"alibaba/qwen3.6-plus",
			"alibaba/qwen3.6-flash",
			"alibaba/qwen3.6-27b",
			"alibaba/qwen3.6-35b-a3b",
			"alibaba/qwen3.5-plus",
			"alibaba/qwen3.5-flash",
			"alibaba/qwen3.5-27b",
			"alibaba/qwen3.5-35b-a3b",
			"alibaba/qwen3.5-397b-a17b",
			"alibaba/qwen3.5-122b-a10b",
			"alibaba/qwen3-coder-flash",
			"alibaba/qwen3-vl-plus",
			"alibaba/qwen-plus",
			"alibaba/qwen-flash",
			"alibaba/qwen-max",
			"volcengine/doubao-seed-2-2-turbo-261215",
			"volcengine/doubao-seed-evolving",
			"volcengine/doubao-seed-2-1-pro-260915",
			"volcengine/doubao-seed-2-1-lite-260915",
			"volcengine/doubao-seed-2-0-pro-260215",
			"volcengine/doubao-seed-2-0-lite-260428",
			"volcengine/doubao-seed-2-0-mini-260428",
			"volcengine/doubao-seed-character-260628",
			"volcengine/doubao-seed-character-251128",
			"siliconflow/deepseek-ai/DeepSeek-V4-Pro",
			"siliconflow/deepseek-ai/DeepSeek-V4-Flash",
			"siliconflow/zai-org/GLM-5.3",
			"siliconflow/zai-org/GLM-5.3-Flash",
			"siliconflow/zai-org/GLM-5.2",
			"siliconflow/Qwen/Qwen3.8-27B",
			"siliconflow/Qwen/Qwen3.6-27B",
			"siliconflow/Qwen/Qwen3.6-35B-A3B",
			"siliconflow/Qwen/Qwen3.5-27B",
			"siliconflow/Qwen/Qwen3.5-35B-A3B",
			"siliconflow/Qwen/Qwen3.5-9B",
			"siliconflow/Qwen/Qwen3.5-4B",
			"siliconflow/meituan-longcat/LongCat-2.0",
			// Ollama Cloud's ten, and none of them is a guess: the host's `show`
			// page states each model's thinking vocabulary and default, and the
			// flag was read off it. The vocabulary without the word (Kimi K3,
			// DeepSeek 4.x, both GLM 5.x — all of which take low/high/max with a
			// default that is not medium), no thinking at all (MiniMax M3, both
			// Mistral rows — the host reports no capability), and Gemma 4, whose
			// boolean default is off: for it `medium` would switch thinking on
			// against its own default, which is exactly the mistake the flag
			// exists to prevent. The eight rows above them in the cloud block
			// claim `reasoning: true` and are absent here for the same reason:
			// their default IS what asking "medium" lands on.
			"ollama-cloud/kimi-k3",
			"ollama-cloud/minimax-m3",
			"ollama-cloud/mistral-large-4",
			"ollama-cloud/deepseek-v4-pro:0813",
			"ollama-cloud/deepseek-v4.1-flash",
			"ollama-cloud/glm-5.2",
			"ollama-cloud/glm-5.3-flash",
			"ollama-cloud/gemma4:31b",
			"ollama-cloud/glm-5.3",
			"ollama-cloud/mistral-large-3:675b",
			// OpenRouter's eighteen, and the reason is one layer up from the plans': the
			// host's listing names `reasoning_effort` among every one of these ids'
			// accepted parameters, but nothing states what an effort maps to behind
			// the route, so no row claims "medium" and the default sends nothing.
			"openrouter/anthropic/claude-fable-5.1",
			"openrouter/anthropic/claude-fable-5.2",
			"openrouter/anthropic/claude-opus-5.6",
			"openrouter/anthropic/claude-sonnet-5.6",
			"openrouter/deepseek/deepseek-v4.1-flash",
			"openrouter/google/gemini-3.8-flash",
			"openrouter/google/gemini-helium",
			"openrouter/meta/muse-ember-1.1",
			"openrouter/minimax/minimax-m4",
			"openrouter/mistralai/mistral-5-flash",
			"openrouter/mistralai/mistral-5-nano",
			"openrouter/moonshotai/kimi-k3",
			"openrouter/moonshotai/kimi-k3.1-pro",
			"openrouter/openai/gpt-6.1-sol",
			"openrouter/openai/gpt-6.1-terra",
			"openrouter/openai/gpt-6.2-astra",
			"openrouter/openai/gpt-6.2-sol",
			"openrouter/openai/gpt-6.3-astra",
			"openrouter/x-ai/grok-4.7",
			"openrouter/z-ai/glm-5.4",
		]);
		// The other half of the partition, exhaustive over the same rows. Every
		// gateway row claims no thinking at all, and the reason is a model in the
		// list: Zen carries `claude-opus-5-5`, and on the Anthropic wire
		// `reasoning: true` sends `thinking: {type: "enabled", budget_tokens}` —
		// the shape Claude 4.6 and later answer with a 400. Nothing documents that
		// the gateway forwards `thinking: {type: "adaptive"}` either, so the
		// adaptive shape is no safer than the budget one and sending nothing is the
		// only request known to work. That costs real thinking depth on a Claude
		// model reached this way, which is the trade being made in writing.
		//
		// This is the claim that would be easiest to lose: `reasoning` defaults to
		// true inside `anthropicCompatModel`, so a row added to those tables
		// without the flag set is a 400 on its first request, and nothing else in
		// the suite would notice.
		const gateway = BUILT_IN_REFS.filter(isReseller);
		expect(gateway).toHaveLength(272);
		expect(gateway.filter((ref) => resolveModel(ref)?.reasoning)).toEqual([]);
		// And none of them claims a thinking shape either, for the same reason:
		// the shape is what the 400 is about.
		expect(gateway.filter((ref) => resolveModel(ref)?.thinkingMode)).toEqual([]);
	});

	test("every vendor is reached at the host its API actually lives on", () => {
		// A mistyped host fails every request for that vendor and nothing else:
		// no table above lists a URL, so before this one existed a wrong base was
		// invisible to the suite in a way a wrong price never is. One host per
		// provider rather than per row, so a vendor that moves gets one edit.
		withoutBaseUrlOverrides(() => {
			const host = (ref: string) => resolveModel(ref)?.baseUrl;
			expect([
				host("anthropic/claude-opus-5-5"),
				host("deepseek/deepseek-flash"),
				host("kimi/kimi-k3"),
				host("glm/glm-5.3"),
				host("openai/gpt-6-sol"),
				host("chatgpt/gpt-6.1-sol"),
				host("gemini/gemini-3.1-pro-preview"),
				host("google/gemini-3.8-flash"),
				host("minimax/minimax-m3"),
				host("mistral/mistral-large-4"),
				host("tencent/hy4"),
				host("xiaomi/mimo-v2.6-pro"),
				host("kimi-cn/kimi-k3"),
				host("kimi-code/k3"),
				host("kimi-code-cn/k3"),
				host("meta/muse-spark-1.3"),
				host("alibaba/qwen3.8-max"),
				host("volcengine/doubao-seed-2-2-turbo-261215"),
				host("siliconflow/deepseek-ai/DeepSeek-V4-Pro"),
				host("opencode-zen/claude-opus-5-5"),
				host("opencode-go/deepseek-v4-pro"),
				host("opencode-zen-oai/gpt-6-sol"),
				host("opencode-go-oai/kimi-k3"),
				host("openrouter/anthropic/claude-fable-5.1"),
				host("ollama-cloud/kimi-k3"),
			]).toEqual([
				"https://api.anthropic.com",
				"https://api.deepseek.com/v1",
				// The international host, and the reason it is not the China one: the
				// two serve the same ids priced in CNY, and the keys are not
				// interchangeable.
				"https://api.moonshot.ai/v1",
				"https://api.z.ai/api/paas/v4",
				"https://api.openai.com/v1",
				// The subscription door: the codex backend, where
				// `/backend-api/codex` is part of the endpoint rather than a
				// prefix the SDK strips — the Responses client appends
				// `/responses` to whatever base it is given.
				"https://chatgpt.com/backend-api/codex",
				// The Gemini subscription's host, and the reason it has no path
				// suffix: the client method namespace (`/v1internal:streamGenerateContent`)
				// is appended by this package's own wire, so the base the row carries is
				// the bare origin the endpoint constant names.
				"https://cloudcode-pa.googleapis.com",
				"https://generativelanguage.googleapis.com/v1beta/openai/",
				"https://api.minimax.io/v1",
				"https://api.mistral.ai/v1",
				// TokenHub's Guangzhou host, which is the one its CNY keys are
				// issued against; the international host and the two Kimi Code
				// regions are the same service behind a different door and a
				// different key, and each row names its own base.
				"https://tokenhub.tencentmaas.com/v1",
				"https://api.xiaomimimo.com/v1",
				"https://api.moonshot.cn/v1",
				"https://api.kimi.ai/coding/v1",
				"https://api.kimi.com/coding/v1",
				"https://api.meta.ai/v1",
				// The three China-hosted providers: DashScope's compatible-mode
				// prefix, Ark's `/api/v3`, and SiliconFlow's `/v1`.
				"https://dashscope.aliyuncs.com/compatible-mode/v1",
				"https://ark.cn-beijing.volces.com/api/v3",
				"https://api.siliconflow.cn/v1",
				// The gateway's four, and the pairs are not interchangeable: the
				// Anthropic client appends `/v1/messages` to whatever base it is
				// given, so the pair of rows above must arrive without a `/v1`; the
				// OpenAI client appends `/chat/completions`, which does need it. A
				// base with the wrong prefix is not a 404 on the models endpoint —
				// it is a 404 on every request, forever.
				"https://opencode.ai/zen",
				"https://opencode.ai/zen/go",
				"https://opencode.ai/zen/v1",
				"https://opencode.ai/zen/go/v1",
				// OpenRouter's one host, OpenAI-wire, so the `/v1` stays — and the
				// catalog the probe reads is `/models` on the same prefix.
				"https://openrouter.ai/api/v1",
				// The cloud host keeps its `/v1`, unlike the gateway's Anthropic
				// pair: these rows are OpenAI-wire, and the native catalog API the
				// lister asks is derived by stripping that suffix back off.
				"https://ollama.com/v1",
			]);
			// One host each, not one per row: a provider that serves several of the
			// rows above under different URLs is a shape this table does not have.
			const perProvider = new Map<string, Set<string>>();
			for (const ref of BUILT_IN_REFS) {
				const model = resolveModel(ref);
				if (!model) continue;
				if (!perProvider.has(model.provider)) perProvider.set(model.provider, new Set());
				perProvider.get(model.provider)?.add(model.baseUrl);
			}
			const split = [...perProvider].filter(([, urls]) => urls.size > 1).map(([p]) => p);
			expect(split).toEqual([]);
		});
	});

	test("a row that carries the window as its output budget says so mechanically", () => {
		// MiniMax publishes no per-model output limit and no default for one, so
		// these rows carry the window — the only bound the vendor states, that the
		// maximum token count is input plus output together. Asserting the equality
		// is what keeps the comment honest: a row that later gets a real published
		// cap breaks this, which is the point, because that is the day the two
		// numbers stop being the same claim.
		const minimax = BUILT_IN_REFS.filter((ref) => ref.startsWith("minimax/"));
		expect(minimax.length).toBeGreaterThan(0);
		for (const ref of minimax) {
			const model = resolveModel(ref);
			expect(model?.maxOutputTokens).toBe(model?.contextWindow);
		}
		// The second vendor in that situation, for the same shape of reason: the
		// cards state a `contextLength` and no `outputTokenLimit`, and the only
		// bound in writing is the one the comment above quotes.
		const mistral = BUILT_IN_REFS.filter(
			(ref) => ref.startsWith("mistral/") && ref !== "mistral/mistral-5-flash" && ref !== "mistral/mistral-5-nano",
		);
		expect(mistral.length).toBeGreaterThan(0);
		for (const ref of mistral) {
			const model = resolveModel(ref);
			expect(model?.maxOutputTokens).toBe(model?.contextWindow);
		}
		// The 5-series rows publish their own 256k output cap beside the 1M window.
		for (const ref of ["mistral/mistral-5-flash", "mistral/mistral-5-nano"]) {
			const model = resolveModel(ref);
			expect(model?.contextWindow).toBe(1_048_576);
			expect(model?.maxOutputTokens).toBe(256_000);
		}
		// The third family in that situation, and the widest instance of it: the
		// cloud host states a window per model and its `show` page has no field for
		// an output cap at all, so all eighteen rows carry the window — the rows
		// here and every row the local daemon's listing synthesizes later, since
		// the same native API is the only source either of them has.
		const ollamaCloud = BUILT_IN_REFS.filter((ref) => ref.startsWith("ollama-cloud/"));
		expect(ollamaCloud.length).toBeGreaterThan(0);
		for (const ref of ollamaCloud) {
			const model = resolveModel(ref);
			expect(model?.maxOutputTokens).toBe(model?.contextWindow);
		}
		// The fourth family, and the reason is the catalogue's own shape: the
		// subscription backend's rows publish a `context_window` and nothing
		// shaped like an output cap, so all eight carry the window — the larger
		// ceiling a few of them publish beyond it belongs to the backend's own
		// compaction, not to a client's request.
		const chatgpt = BUILT_IN_REFS.filter((ref) => ref.startsWith("chatgpt/"));
		expect(chatgpt.length).toBeGreaterThan(0);
		for (const ref of chatgpt) {
			const model = resolveModel(ref);
			expect(model?.maxOutputTokens).toBe(model?.contextWindow);
		}
		// The fifth family, and the reason is the same shape one layer down: the
		// code-assist client's own limit table states a window per id — 1,048,576
		// for every Gemini one, 256,000 for the two Gemma ones — and states no
		// output cap anywhere, so all twelve rows carry the window.
		const gemini = BUILT_IN_REFS.filter((ref) => ref.startsWith("gemini/"));
		expect(gemini.length).toBeGreaterThan(0);
		for (const ref of gemini) {
			const model = resolveModel(ref);
			expect(model?.maxOutputTokens).toBe(model?.contextWindow);
		}
		// And no vendor beyond these five is in that situation, so the rule stays
		// a fact about them rather than a description of the whole table.
		const others = BUILT_IN_REFS.filter(
			(ref) =>
				!ref.startsWith("minimax/") &&
				!ref.startsWith("mistral/") &&
				!ref.startsWith("ollama-cloud/") &&
				!ref.startsWith("chatgpt/") &&
				!ref.startsWith("gemini/") &&
				!isReseller(ref),
		).filter((ref) => resolveModel(ref)?.maxOutputTokens === resolveModel(ref)?.contextWindow);
		expect(others).toEqual([]);
		// The resellers are the third case, and the one this test had to be widened
		// for: seven gateway ids carry a *published* output cap equal to the window
		// — `grok-4.5` at 500000/500000, `gpt-5.3-codex-spark` at 128000 all three
		// ways. That is not the MiniMax stand-in; it is a number somebody states.
		// The distinction cannot be derived from the row, so it is written down
		// instead, and naming the ids is what makes the list checkable: a model
		// appearing or disappearing here is the catalogue moving, and it breaks
		// this test on purpose.
		expect(BUILT_IN_REFS.filter((ref) => isReseller(ref)).filter(isWholeWindowOutput)).toEqual([
			"opencode-zen/gpt-5.3-codex-spark",
			"opencode-zen/grok-4.5",
			"opencode-zen/grok-4.6",
			"opencode-zen/grok-4.7",
			"opencode-zen/grok-build-0.1",
			"opencode-zen/kimi-k2.7-code",
			"opencode-zen/nemotron-3.5-lightning-free",
			"opencode-go/grok-4.5",
			"opencode-go/grok-4.6",
			"opencode-go/grok-4.7",
			"opencode-go/kimi-k2.7-code",
			"opencode-zen-oai/gpt-5.3-codex-spark",
			"opencode-zen-oai/grok-4.5",
			"opencode-zen-oai/grok-4.6",
			"opencode-zen-oai/grok-4.7",
			"opencode-zen-oai/grok-build-0.1",
			"opencode-zen-oai/kimi-k2.7-code",
			"opencode-zen-oai/nemotron-3.5-lightning-free",
			"opencode-go-oai/grok-4.5",
			"opencode-go-oai/grok-4.6",
			"opencode-go-oai/grok-4.7",
			"opencode-go-oai/kimi-k2.7-code",
		]);
	});

	test("a provider that does not bill cached input separately says so with a zero", () => {
		// Not "unknown": these APIs charge a cache write as ordinary input, so the
		// write channel is genuinely nothing, and the read channel is discounted.
		const kimi = resolveModel("kimi/kimi-k2.6");
		expect(kimi?.pricing?.cacheWrite).toBe(0);
		expect(kimi?.pricing?.cacheRead).toBeLessThan(kimi?.pricing?.input ?? 0);
	});

	test("OpenAI writes cost 1.25x input, and K3 states a write price of its own", () => {
		// The two rows where the write channel is neither zero nor the input rate:
		// OpenAI documents the multiplier once for every model, Kimi states a figure
		// per model — and it happens to equal K3's input rate, which is why it is
		// written as a number rather than derived.
		const luna = resolveModel("openai/gpt-5.6-luna")?.pricing;
		expect(luna?.cacheWrite).toBeCloseTo((luna?.input ?? 0) * 1.25, 10);
		expect(resolveModel("kimi/kimi-k3")?.pricing?.cacheWrite).toBe(3);
	});
});

describe("ids that were retired", () => {
	test("a retired id resolves to the model that answers to it now", () => {
		// A settings file outlives the model it names. Without this the reference
		// stops resolving, and the app reports a model that is still being served.
		expect(resolveModel("deepseek/deepseek-chat")?.id).toBe("deepseek-flash");
		expect(resolveModel("deepseek-chat")?.provider).toBe("deepseek");
		expect(resolveModel("kimi/kimi-k2-0905-preview")?.id).toBe("kimi-k2.6");
		// Anthropic's are forwarded by the successor named at deprecation, which is
		// not always the same tier: the 3.x Opus ids land on a much cheaper model.
		expect(resolveModel("anthropic/claude-3-5-sonnet-20241022")?.id).toBe("claude-sonnet-4-6");
		expect(resolveModel("anthropic/claude-3-7-sonnet-20250219")?.id).toBe("claude-sonnet-4-6");
		expect(resolveModel("anthropic/claude-opus-4-20250514")?.id).toBe("claude-opus-4-8");
		expect(resolveModel("anthropic/claude-opus-4-1-20250805")?.id).toBe("claude-opus-4-8");
		expect(resolveModel("anthropic/claude-3-haiku-20240307")?.id).toBe("claude-haiku-4-5");
		// Kimi's line ran twice: the K2 ids stay in the family, the moonshot-v1 ids
		// have no survivor and follow the notice to K3.
		expect(resolveModel("kimi/kimi-k2.5")?.id).toBe("kimi-k2.6");
		expect(resolveModel("kimi/moonshot-v1-128k")?.id).toBe("kimi-k3");
	});

	test("an id a vendor still answers as an alias forwards like a retired one", () => {
		// Retiring an id and continuing to answer it are two different vendor
		// decisions with the same consequence here: no row carries the name, so the
		// reference would stop resolving while the model is still being served.
		expect(resolveModel("deepseek/deepseek-v4-flash")?.id).toBe("deepseek-flash");
		expect(resolveModel("deepseek-v4-flash-vision-exp")?.id).toBe("deepseek-flash");
	});

	test("both retired DeepSeek ids land on the model that serves both modes", () => {
		expect(resolveModel("deepseek-reasoner")?.id).toBe("deepseek-flash");
		// And they carry the price that id is billed at, not the price they cost.
		expect(resolveModel("deepseek-reasoner")?.pricing?.output).toBe(1.2);
	});

	test("a forwarded reference costs what the model it lands on costs", () => {
		// Forwarding is not price-preserving, and one of these is a large jump: a
		// moonshot-v1 id retires to a model fifteen times its input rate. The
		// session should be billed the landing model's price, and be told so.
		expect(resolveModel("kimi/moonshot-v1-8k")?.pricing?.input).toBe(3);
		expect(resolveModel("anthropic/claude-3-opus-20240229")?.pricing?.input).toBe(5);
	});

	test("another provider's model of the same name is left alone", () => {
		// `gateway/deepseek-chat` is not this table's id to rename; a wrong model
		// served quietly is worse than one that does not resolve.
		expect(resolveModel("gateway/deepseek-chat")).toBeUndefined();
		expect(resolveModel("gateway/claude-3-opus-20240229")).toBeUndefined();
	});

	test("retired ids are not offered as models", () => {
		// The map is for references already written, not a catalog to choose from.
		//
		// Scoped away from the four gateway providers, and the scoping is the point
		// rather than a concession: an id is retired *at a vendor*, not everywhere.
		// `deepseek-v4-flash` and `kimi-k2.5` are ids DeepSeek and Kimi no longer
		// serve under that name, and they are also the names of models a reseller
		// sells today at its own rates. Excluding the resellers by name keeps the
		// original invariant intact and still fails the day a *first-party* row
		// re-lists an id its own vendor retired.
		const retired = [
			"deepseek-chat",
			"deepseek-reasoner",
			"deepseek-v4-flash",
			"kimi-k2-0905-preview",
			"kimi-k2.5",
			"moonshot-v1-8k",
			"claude-3-5-sonnet-20241022",
			"claude-opus-4-1-20250805",
		];
		expect(listModels().filter((m) => !RESELLER_PROVIDERS.has(m.provider) && retired.includes(m.id))).toEqual([]);
	});

	test("a reseller's model under a retired name is still offered, and is asked for by name", () => {
		// The other half of the rule above, and the reason that rule is scoped the
		// way it is. These are live models on a host that is serving them today; a
		// picker that hid them would be hiding something the user can buy. They are
		// reachable only qualified, because a bare one means the retirement — see
		// the three that collide, which is the whole reason the two tests sit apart.
		expect(resolveModel("opencode-zen/deepseek-v4-flash")?.id).toBe("deepseek-v4-flash");
		expect(resolveModel("opencode-zen/kimi-k2.5")?.id).toBe("kimi-k2.5");
		expect(resolveModel("opencode-zen-oai/kimi-k2.5")?.provider).toBe("opencode-zen-oai");
		// Zen only, and that is worth saying out loud: the Go plan serves an id by
		// that name today, but nobody publishes a price for it, so the Go tables
		// carry no row and this reference correctly resolves to nothing. An id
		// working on one plan and not the other is what a name collision looks like
		// when only one side of it is priced.
		expect(resolveModel("opencode-go/kimi-k2.5")).toBeUndefined();
		// Priced as the reseller sells them, not as the vendor whose id it borrows:
		// $0.14/$0.28 on Zen against a `deepseek-flash` row that is not this.
		expect(resolveModel("opencode-zen/deepseek-v4-flash")?.pricing?.output).toBe(0.28);
		// The forwarding is untouched, and it is what a bare reference still gets.
		expect(resolveModel("deepseek-v4-flash")?.id).toBe("deepseek-flash");
		expect(resolveModel("kimi-k2.5")?.id).toBe("kimi-k2.6");
	});

	test("a gateway row needs both a price and a listing that serves it", () => {
		// The gate from the other side, one test up: there a served model with no
		// published price stays out of the Go tables (`kimi-k2.5`); here a
		// published price does not earn a row either. models.dev prices
		// `claude-haiku-5-5` on both plans, but the Go listing carries no Claude id
		// at all, so the Go tables stay silent — a row invented from the price
		// alone would be a picker entry whose every request the gateway rejects.
		// Zen passes both gates.
		expect(resolveModel("opencode-go/claude-haiku-5-5")).toBeUndefined();
		expect(resolveModel("opencode-zen/claude-haiku-5-5")?.provider).toBe("opencode-zen");
	});

	test("a plan rename is not a retirement, and the old gateway reference fails loudly", () => {
		// The Go plan stopped serving `space-bunny-free` and carries the paid
		// `space-bunny` now (the Go row in `model.ts`, renamed and repriced); the
		// Zen plan still serves `space-bunny-free`. The old Go reference stops
		// resolving, and that is a choice rather than an omission: an entry in
		// `RETIRED_MODEL_IDS` is keyed by bare id and its branch runs before the
		// gateway scoping, so `space-bunny-free` there would forward *bare*
		// references to a subscription plan — the one landing site the resolver
		// deliberately refuses — for an id no vendor retired, since Zen's row
		// carries it today.
		expect(resolveModel("opencode-go/space-bunny-free")).toBeUndefined();
		// The bare form resolves to nothing today — a gateway row, so the bare
		// reference is refused — and the map entry is exactly what would change
		// that, whichever wire answers first.
		expect(resolveModel("space-bunny-free")).toBeUndefined();
		expect(resolveModel("opencode-zen/space-bunny-free")?.id).toBe("space-bunny-free");
	});

	test("a bare id no vendor makes is not quietly served by a gateway", () => {
		// The other half of "reachable only qualified", and the half with no
		// collision behind it: `gpt-5-codex` is not retired anywhere, it simply
		// belongs to a vendor this build does not carry, and only the gateway
		// sells it. Left to the plain id match it resolves — to the Zen plan, at
		// Zen's price, on a host whose key is `OPENCODE_API_KEY`.
		//
		// What that costs is not a failed lookup but a silently changed meaning,
		// and the blast radius is the whole app rather than the picker: a
		// `model` in any source's config file is resolved through this function
		// before it is written, so a config that pinned `gpt-5-codex` and used to
		// be reported as an unrecognised model would instead be written out as a
		// working reference to a subscription the user may not hold. Both migrate
		// tests that pin such an id are what found this.
		expect(resolveModel("gpt-5-codex")).toBeUndefined();
		expect(resolveModel("grok-4.6")).toBeUndefined();
		// `hy3` used to stand here. TokenHub made it a first-party row on
		// 2026-11-05, so the bare name now resolves — to Tencent, which is the
		// rule working. `mimo-v2.5` is still only the Go plan's.
		expect(resolveModel("mimo-v2.5")).toBeUndefined();
		// Qualified, all three still resolve — the rule is about the bare name
		// only, and the picker hands out exactly the qualified form.
		expect(resolveModel("opencode-zen/gpt-5-codex")?.pricing?.output).toBe(8.5);
		expect(resolveModel("opencode-zen/grok-4.6")?.provider).toBe("opencode-zen");
		expect(resolveModel("opencode-go/mimo-v2.5")?.provider).toBe("opencode-go");
		// And the rule does not reach past the four gateway ids: a vendor that
		// makes the model still answers for it, first-party rows sit ahead of the
		// gateway ones, and a model on both is still the vendor's.
		expect(resolveModel("claude-opus-5-5")?.provider).toBe("anthropic");
		expect(resolveModel("deepseek-v4-pro")?.provider).toBe("deepseek");
		expect(resolveModel("kimi-k3")?.provider).toBe("kimi");
		// A first instance of that collision on the OpenAI wire, where the bare
		// name is also a name a gateway sells. First-party rows sit ahead of the
		// gateway ones, so the answer is OpenAI's row at OpenAI's price — and
		// dropping the first-party row is exactly what would turn this into a
		// subscription plan the user never chose.
		expect(resolveModel("gpt-6.1-sol")?.provider).toBe("openai");
		expect(resolveModel("gpt-6.1-sol")?.pricing?.cacheRead).toBe(0.1);
		// Exhaustive, and about the right thing: no bare id may *land on* a gateway
		// row. Most of the 240 do resolve bare — to the vendor that makes the model
		// — which is the rule working, not the rule failing, so the check is on
		// where the resolution goes rather than on whether one happens. A fifth
		// gateway added to the table without a decision here fails this.
		const landing = BUILT_IN_REFS.filter(isReseller)
			.map((ref) => ref.slice(ref.indexOf("/") + 1))
			.filter((id) => RESELLER_PROVIDERS.has(resolveModel(id)?.provider ?? ""));
		expect([...new Set(landing)]).toEqual([]);
		// The same question for the cloud rows, which joined the gateway rule when
		// they landed: `minimax-m3` and `kimi-k3` are the vendor's own rows and
		// resolve to the vendor, while `gemma4:31b` belongs to nobody else, so its
		// bare form resolves to nothing — and the hint is what names the cloud row.
		expect(resolveModel("minimax-m3")?.provider).toBe("minimax");
		expect(resolveModel("gemma4:31b")).toBeUndefined();
		const cloudLanding = BUILT_IN_REFS.filter((ref) => ref.startsWith("ollama-cloud/"))
			.map((ref) => ref.slice(ref.indexOf("/") + 1))
			.filter((id) => {
				const provider = resolveModel(id)?.provider;
				return provider === "ollama" || provider === "ollama-cloud" || RESELLER_PROVIDERS.has(provider ?? "");
			});
		expect([...new Set(cloudLanding)]).toEqual([]);
	});
});

describe("declared prices", () => {
	test("a declared price overrides the catalog for a built-in model", () => {
		setPricingOverride("anthropic/claude-sonnet-5", { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.9 });
		expect(resolveModel("anthropic/claude-sonnet-5")?.pricing?.input).toBe(1.5);
		// And the rest of the entry is left alone: a price is not a model redefinition.
		expect(resolveModel("anthropic/claude-sonnet-5")?.contextWindow).toBe(1_000_000);
	});

	test("a bare model id applies to whichever provider serves it", () => {
		setPricingOverride("claude-sonnet-5", { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0 });
		expect(resolveModel("claude-sonnet-5")?.pricing?.input).toBe(0.01);
	});

	test("the full reference wins over the bare id", () => {
		// Otherwise a broad "everything costs this" entry would quietly undo a
		// specific one, which is the opposite of what a user typing it expects.
		setPricingOverride("claude-sonnet-5", { input: 9, output: 9, cacheRead: 0, cacheWrite: 0 });
		setPricingOverride("anthropic/claude-sonnet-5", { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
		expect(resolveModel("anthropic/claude-sonnet-5")?.pricing?.input).toBe(1);
	});

	test("listModels carries the override, so a listing shows what is billed", () => {
		setPricingOverride("anthropic/claude-opus-5", { input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0 });
		expect(listModels().find((m) => m.id === "claude-opus-5")?.pricing?.input).toBe(0.5);
	});

	test("clearing the overrides puts the catalog back", () => {
		setPricingOverride("anthropic/claude-sonnet-5", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		clearPricingOverrides();
		expect(resolveModel("anthropic/claude-sonnet-5")?.pricing?.input).toBe(2);
	});
});

describe("custom providers", () => {
	test("a declared price travels with the model", () => {
		registerOpenAICompatibleProvider({
			id: "custom",
			baseUrl: "https://api.example.com/v1",
			apiKeyEnv: "CUSTOM_KEY",
			models: [
				{
					id: "m1",
					contextWindow: 8_000,
					maxOutputTokens: 1_000,
					pricing: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
				},
			],
		});
		expect(resolveModel("custom/m1")?.pricing?.output).toBe(2);
	});

	test("a provider registered without prices is unpriced, not free", () => {
		// The distinction the cost report depends on: no table means the tokens
		// cannot be costed, and /cost says so instead of printing $0.
		registerOpenAICompatibleProvider({
			id: "custom",
			baseUrl: "https://api.example.com/v1",
			apiKeyEnv: "CUSTOM_KEY",
			models: [{ id: "m1", contextWindow: 8_000, maxOutputTokens: 1_000 }],
		});
		expect(resolveModel("custom/m1")?.pricing).toBeUndefined();
	});
});

describe("where a bare id can be bought", () => {
	test("names the gateway that sells it, and only when it is bare", () => {
		// The `/model` picker lists `opencode-zen/gpt-5-codex`, and `resolveModel`
		// answers "nothing" to the bare `gpt-5-codex` on purpose. This is the
		// third half that makes that a rule rather than a dead end: the rejection
		// says where the model went.
		expect(gatewayProvidersFor("gpt-5-codex")).toEqual(["opencode-zen", "opencode-zen-oai"]);
		expect(gatewayProvidersFor("grok-4.6")).toEqual([
			"opencode-zen",
			"opencode-go",
			"opencode-zen-oai",
			"opencode-go-oai",
		]);
		// `hy3` was the example here until Tencent's official row landed; the
		// bare name now resolves first-party and correctly gets no hint.
		expect(gatewayProvidersFor("mimo-v2.5")).toEqual(["opencode-go", "opencode-go-oai"]);
		// Not for a model a first-party vendor makes. The gateway sells
		// `claude-opus-5-5` too, and redirecting someone who typed the name that
		// already works at Anthropic would send them off to buy a plan they do not
		// need. The contract is "ask after a resolution has already failed", and a
		// hint that fires when it should not is worse than no hint.
		expect(gatewayProvidersFor("claude-opus-5-5")).toEqual([]);
		expect(gatewayProvidersFor("kimi-k3")).toEqual([]);
		// Nor for an id that forwards to its replacement: `deepseek-v4-flash`
		// resolves, so a caller never gets as far as asking.
		expect(gatewayProvidersFor("deepseek-v4-flash")).toEqual([]);
		// And not for a typo in a provider name, which is a different mistake with
		// the same empty answer.
		expect(gatewayProvidersFor("opencode-zen/gpt-5-codex")).toEqual([]);
		expect(gatewayProvidersFor("opencode-ze/gpt-5-codex")).toEqual([]);
		expect(gatewayProvidersFor("nope")).toEqual([]);
		// The cloud gateway's turn, with both sides of its shadowing: `gemma4:31b`
		// is nobody else's model, so its bare name names the cloud row; `minimax-m3`
		// is MiniMax's own, so the bare name already works and nothing fires.
		expect(gatewayProvidersFor("gemma4:31b")).toEqual(["ollama-cloud"]);
		expect(gatewayProvidersFor("minimax-m3")).toEqual([]);
		// OpenRouter's turn, and the first refused spelling that itself contains a
		// slash: the host sells `anthropic/claude-fable-5.1` — dots, not the dashes
		// the Anthropic row answers to — so a user who typed the vendor's name
		// first lands on a hint instead of a dead end.
		expect(gatewayProvidersFor("anthropic/claude-fable-5.1")).toEqual(["openrouter"]);
		// And nothing fires for the spelling the first-party row already owns.
		expect(gatewayProvidersFor("claude-fable-5-1")).toEqual([]);
	});
});
