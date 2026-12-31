import { describe, expect, test } from "bun:test";
import {
	ANTHROPIC_API_VERSION_ENV,
	type AnthropicClientLike,
	anthropicAuthOptions,
	anthropicBetaHeaders,
	anthropicClientDefaults,
	anthropicVersionHeaders,
	buildAnthropicRequest,
	CLAUDE_CLI_USER_AGENT,
	CLAUDE_CODE_IDENTITY,
	convertMessages,
	createAnthropicStreamFn,
	DEFAULT_ANTHROPIC_API_VERSION,
	mapAnthropicStream,
	OAUTH_BETA,
	planAnthropicBreakpoints,
	previousRequestTail,
	SUBSCRIPTION_BETAS,
	THINKING_BLOCK_BINDING_BETA,
} from "../src/providers/anthropic.ts";
import { ClaudeOAuthError } from "../src/providers/anthropic-oauth.ts";
import type { Context, Model, ThinkingLevel, Usage, UserContent } from "../src/types.ts";
import { assistantMessage, toolResultMessage, userMessage } from "../src/types.ts";

/** A usage record with only the fields a test cares about spelled out. */
function usage(overrides: Partial<Usage> = {}): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...overrides };
}

const MODEL: Model = {
	id: "claude-sonnet-5",
	name: "Claude Sonnet 5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	apiKeyEnv: "ANTHROPIC_API_KEY",
	contextWindow: 200_000,
	maxOutputTokens: 64_000,
	reasoning: true,
	// Added with the adaptive-thinking work: the registry row for this id is
	// adaptive, so a fixture that left the field off would be pinning the shape
	// the real model rejects.
	thinkingMode: "adaptive",
};

/**
 * The one Anthropic row on the other regime — the last model that takes a
 * thinking budget, and the only one that refuses `adaptive`. Naming it as a
 * variant of `MODEL` keeps the two branches side by side.
 */
const HAIKU: Model = {
	...MODEL,
	id: "claude-haiku-4-5",
	name: "Claude Haiku 4.5",
	thinkingMode: "extended",
};

/** A model whose thinking blocks are checked against their conversation. The set
 * of them is pinned in `model-pricing.test.ts`; this stands for the behaviour. */
const BINDING_MODEL: Model = { ...MODEL, id: "claude-opus-5-5", thinkingBlockBinding: true };

/**
 * The shape every reseller row ships with: on the Anthropic wire, claiming no
 * thinking at all. `reasoning: false` plus no `thinkingMode` is how the registry
 * writes a gateway — a `reasoning: true` row would send the budget shape to a
 * 4.6-or-later Claude id behind it (a 400), and nothing documents that the
 * gateway forwards the adaptive shape either.
 */
const GATEWAY: Model = {
	...MODEL,
	id: "claude-opus-5-5",
	provider: "opencode-zen",
	reasoning: false,
	thinkingMode: undefined,
};

function ctx(overrides: Partial<Context> = {}): Context {
	return { systemPrompt: "You are helpful.", messages: [], tools: undefined, ...overrides };
}

async function collect(events: AsyncIterable<any>) {
	const out: any[] = [];
	for await (const e of events) out.push(e);
	return out;
}

describe("buildAnthropicRequest", () => {
	test("basic shape carries a breakpoint even when the prompt is below the floor", () => {
		const params = buildAnthropicRequest(MODEL, ctx());
		expect(params.model).toBe("claude-sonnet-5");
		expect(params.stream).toBe(true);
		expect(params.max_tokens).toBe(64_000);
		// Sonnet 5 will not cache a prompt under 1024 tokens. The API ignores the
		// marker without an error, and a length estimate that undershoots a prefix
		// just over the floor would lose the slot, so the marker is always sent.
		expect(params.system).toEqual([
			{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral", ttl: "5m" } },
		]);
	});

	test("tools map to input_schema", () => {
		const params = buildAnthropicRequest(
			MODEL,
			ctx({
				tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }],
			}),
		);
		expect(params.tools).toEqual([
			{
				name: "read",
				description: "Read a file",
				input_schema: { type: "object", properties: {} },
				cache_control: { type: "ephemeral", ttl: "5m" },
			},
		]);
	});

	// Named change: this test was "thinking budget derived from level and capped by
	// max_tokens", and it pinned `{type:"enabled", budget_tokens}` for the model
	// whose id is `claude-sonnet-5` — a shape that model rejects, so the assertion
	// was holding the 400 in place. The budget half moved verbatim to the row where
	// it is true; the shape this model takes is asserted here.
	test("thinking: an adaptive row asks for adaptive thinking and carries no budget", () => {
		const params = buildAnthropicRequest(MODEL, ctx(), { thinkingLevel: "medium" });
		expect(params.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(params.output_config).toEqual({ effort: "medium" });
		// Not merely omitted: there is nowhere to put a budget, and sending one is
		// the 400 this whole path exists to avoid.
		expect(params.thinking).not.toHaveProperty("budget_tokens");

		// No level named still resolves to the midpoint rather than to silence.
		expect(buildAnthropicRequest(MODEL, ctx()).output_config).toEqual({ effort: "medium" });
	});

	test("thinking: there is no off switch, so the lowest level is the lowest effort", () => {
		// These models think whether or not anyone asks. What used to be "turn it
		// off and save the tokens" is now the bottom rung of the effort scale, and
		// the vendor's guidance is exactly that substitution.
		const off = buildAnthropicRequest(MODEL, ctx(), { thinkingLevel: "off" });
		expect(off.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(off.output_config).toEqual({ effort: "low" });
	});

	test("thinking: every level maps to an effort, and the scale has no rung below low", () => {
		const effort = (level: ThinkingLevel) =>
			buildAnthropicRequest(MODEL, ctx(), { thinkingLevel: level }).output_config?.effort;
		expect((["off", "minimal", "low"] as ThinkingLevel[]).map(effort)).toEqual(["low", "low", "low"]);
		expect(effort("medium")).toBe("medium");
		expect(effort("high")).toBe("high");
	});

	test("thinking: the two rungs above high are sent only to a row that declares them", () => {
		const effort = (model: Model, level: ThinkingLevel) =>
			buildAnthropicRequest(model, ctx(), { thinkingLevel: level }).output_config?.effort;
		// A row that names the rung gets it back verbatim.
		const supporting: Model = { ...MODEL, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] };
		expect(effort(supporting, "xhigh")).toBe("xhigh");
		expect(effort(supporting, "max")).toBe("max");
		// A row whose declared set stops below what was asked gets the nearest rung
		// it does take — never a deeper one, and never silence: the depth is capped,
		// not dropped.
		const capped: Model = { ...MODEL, reasoningEfforts: ["low", "medium", "high"] };
		expect(effort(capped, "xhigh")).toBe("high");
		expect(effort(capped, "max")).toBe("high");
		const steeper: Model = { ...MODEL, reasoningEfforts: ["low", "xhigh"] };
		expect(effort(steeper, "xhigh")).toBe("xhigh");
		expect(effort(steeper, "max")).toBe("xhigh");
		// A row that declares nothing is read as having confirmed nothing above the
		// rung every adaptive row answers to: an effort the API rejects costs the
		// whole request, so the unconfirmed rungs fall back to `high`.
		expect(effort(MODEL, "xhigh")).toBe("high");
		expect(effort(MODEL, "max")).toBe("high");
		// The levels at or below high are not gated at all.
		expect(effort(capped, "medium")).toBe("medium");
	});

	test("thinking: a budget row is unchanged, down to the max_tokens cap", () => {
		const params = buildAnthropicRequest(HAIKU, ctx(), { thinkingLevel: "medium" });
		expect(params.thinking).toEqual({ type: "enabled", budget_tokens: 16_384 });
		// And no effort dial: this model has no `output_config` to accept one.
		expect(params.output_config).toBeUndefined();

		// budget_tokens must stay below max_tokens
		const capped = buildAnthropicRequest(HAIKU, ctx(), { thinkingLevel: "high", maxOutputTokens: 2000 });
		expect(capped.thinking).toEqual({ type: "enabled", budget_tokens: 1999 });

		// below the 1024 minimum, thinking is dropped entirely
		const tiny = buildAnthropicRequest(HAIKU, ctx(), { thinkingLevel: "low", maxOutputTokens: 1024 });
		expect(tiny.thinking).toBeUndefined();

		// The rungs above high ask for the same top budget: the table stops at the
		// deepest value it has ever sent rather than inventing a number, and the
		// max_tokens cap still has the final word (2000 - 1 below).
		const deeper = buildAnthropicRequest(HAIKU, ctx(), { thinkingLevel: "max" });
		expect(deeper.thinking).toEqual({ type: "enabled", budget_tokens: 32_768 });
		const deeperCapped = buildAnthropicRequest(HAIKU, ctx(), { thinkingLevel: "xhigh", maxOutputTokens: 2000 });
		expect(deeperCapped.thinking).toEqual({ type: "enabled", budget_tokens: 1999 });
	});

	test("an output schema rides beside the effort, not over it", () => {
		const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
		// `output_config` is one object on the wire. Replacing it with the schema
		// would silently drop the effort this adaptive row was just given.
		expect(buildAnthropicRequest(MODEL, ctx(), { outputSchema: schema }).output_config).toEqual({
			effort: "medium",
			format: { type: "json_schema", schema },
		});
		// A budget row has no effort to preserve, and still carries the schema.
		expect(buildAnthropicRequest(HAIKU, ctx(), { outputSchema: schema }).output_config).toEqual({
			format: { type: "json_schema", schema },
		});
		// Absent schema means no key at all, on both regimes.
		expect(buildAnthropicRequest(HAIKU, ctx()).output_config).toBeUndefined();
	});

	test("thinking: a row that declares no thinking shape is sent none, whatever the session asks", () => {
		// The declaration is the gate, not the model's name. On a row that has
		// neither `reasoning` nor a `thinkingMode`, a session level used to sail
		// through and put the budget shape on the wire — the 400 against a
		// 4.6-or-later Claude row reached through a gateway, which is why those
		// rows ship without a thinking shape in the first place.
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as ThinkingLevel[]) {
			const params = buildAnthropicRequest(GATEWAY, ctx(), { thinkingLevel: level });
			expect(params.thinking).toBeUndefined();
			expect(params.output_config).toBeUndefined();
		}
		// With no level at all the row was already silent, and stays so.
		const silent = buildAnthropicRequest(GATEWAY, ctx());
		expect(silent.thinking).toBeUndefined();
		expect(silent.output_config).toBeUndefined();

		// A row that does declare one still listens to the session: the gate is
		// the declaration, and nothing else changed.
		const declared = buildAnthropicRequest(MODEL, ctx(), { thinkingLevel: "high" });
		expect(declared.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(declared.output_config).toEqual({ effort: "high" });
	});

	test("thinking: display is asked for, or the blocks come back empty", () => {
		// The default on these models is "omitted": no error, no warning, just a
		// blank thinking panel and no narration between tool calls.
		for (const level of ["off", "medium"] as ThinkingLevel[]) {
			const params = buildAnthropicRequest(MODEL, ctx(), { thinkingLevel: level });
			expect(params.thinking).toMatchObject({ display: "summarized" });
		}
	});
});

// ---------------------------------------------------------------------------
// Thinking-block binding
// ---------------------------------------------------------------------------

describe("thinking-block binding", () => {
	test("the beta header goes to the models that run the check, and no others", () => {
		// Spelled out rather than compared to itself: a wrong beta name is a 400,
		// and the tests below use the constant on both sides.
		expect(THINKING_BLOCK_BINDING_BETA).toBe("thinking-binding-controls-2026-08-01");
		expect(anthropicBetaHeaders(BINDING_MODEL)).toEqual({ "anthropic-beta": THINKING_BLOCK_BINDING_BETA });
		// The older Fable 5 runs no check; asking it to honour a parameter it does
		// not know is the other way to get a 400.
		expect(anthropicBetaHeaders({ ...MODEL, id: "claude-fable-5" })).toEqual({});
		expect(anthropicBetaHeaders(MODEL)).toEqual({});
	});

	test("the body carries drop_block exactly when the header does", () => {
		// The field without the header is itself a 400, so they are one decision
		// with two halves.
		const bound = buildAnthropicRequest(BINDING_MODEL, ctx(), { thinkingLevel: "medium" });
		expect(bound.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		const unbound = buildAnthropicRequest(MODEL, ctx(), { thinkingLevel: "medium" });
		expect(unbound.thinking).not.toHaveProperty("block_binding");
	});

	test("the header rides on the request, and only for the models that need it", async () => {
		// The builder is pure and cannot see the headers, so this is the seam where
		// the two halves of the opt-in are wired together.
		const seen: Array<{ headers?: Record<string, string> } | undefined> = [];
		const client = (): AnthropicClientLike => ({
			messages: {
				create: async (_params, options) => {
					seen.push(options);
					return okStream();
				},
			},
		});
		const streamFn = createAnthropicStreamFn({ clientFactory: client });
		await collect(streamFn(BINDING_MODEL, longCtx()));
		await collect(streamFn(MODEL, longCtx()));
		expect(seen).toEqual([{ headers: { "anthropic-beta": THINKING_BLOCK_BINDING_BETA } }, undefined]);
	});

	test("caller-supplied headers reach the request, below the model's own", async () => {
		// `StreamOptions.headers` is the caller's channel (a gateway that routes
		// on a header, say). A beta header is a requirement of the wire this row
		// names, so a collision resolves in its favour.
		const seen: Array<{ headers?: Record<string, string> } | undefined> = [];
		const client = (): AnthropicClientLike => ({
			messages: {
				create: async (_params, options) => {
					seen.push(options);
					return okStream();
				},
			},
		});
		const streamFn = createAnthropicStreamFn({ clientFactory: client });
		await collect(streamFn(BINDING_MODEL, longCtx(), { headers: { "x-gateway": "a", "anthropic-beta": "spoofed" } }));
		await collect(streamFn(MODEL, longCtx(), { headers: { "x-gateway": "a" } }));
		expect(seen).toEqual([
			{ headers: { "x-gateway": "a", "anthropic-beta": THINKING_BLOCK_BINDING_BETA } },
			{ headers: { "x-gateway": "a" } },
		]);
	});
});

// ---------------------------------------------------------------------------
// API version
// ---------------------------------------------------------------------------

describe("the pinned API version", () => {
	test("first-party rows pin the supported version the installed SDK already sends", () => {
		// Spelled out rather than compared to itself: the point of the pin is the
		// exact date, and a typo would be a 400 on every request.
		expect(DEFAULT_ANTHROPIC_API_VERSION).toBe("2023-06-01");
		expect(anthropicVersionHeaders(MODEL, {})).toEqual({ "anthropic-version": "2023-06-01" });
	});

	test("ANTHROPIC_API_VERSION opts first-party rows into another version", () => {
		expect(anthropicVersionHeaders(MODEL, { [ANTHROPIC_API_VERSION_ENV]: "2026-10-21" })).toEqual({
			"anthropic-version": "2026-10-21",
		});
	});

	test("a reseller row keeps the pinned version whatever the environment says", () => {
		// A gateway speaks the wire shape it was built for; the version it
		// forwards is not ours to change.
		expect(anthropicVersionHeaders(GATEWAY, { [ANTHROPIC_API_VERSION_ENV]: "2026-10-21" })).toEqual({
			"anthropic-version": "2023-06-01",
		});
	});

	test("a malformed override is refused rather than sent", () => {
		expect(() => anthropicVersionHeaders(MODEL, { [ANTHROPIC_API_VERSION_ENV]: "latest" })).toThrow(
			'ANTHROPIC_API_VERSION="latest" is not an API version',
		);
	});

	test("both client constructions carry the same version header", () => {
		// The header rides on the client rather than in the request body, so this
		// is the seam where the choice is wired to the SDK.
		expect(anthropicClientDefaults(MODEL, {})).toEqual({
			baseURL: "https://api.anthropic.com",
			maxRetries: 0,
			defaultHeaders: { "anthropic-version": "2023-06-01" },
		});
		expect(anthropicClientDefaults(GATEWAY, { [ANTHROPIC_API_VERSION_ENV]: "2026-10-21" }).defaultHeaders).toEqual({
			"anthropic-version": "2023-06-01",
		});
	});

	test("a reseller row also carries the credential header the 0.x SDK sent", () => {
		// SDK 1.x sends an API key only as `Authorization: Bearer`. A gateway
		// built against 0.x reads `X-Api-Key`, so reseller rows carry both; a
		// first-party row keeps the official single-header shape.
		expect(anthropicClientDefaults(GATEWAY, {}, { apiKey: "sk-gateway" }).defaultHeaders).toEqual({
			"anthropic-version": "2023-06-01",
			"X-Api-Key": "sk-gateway",
		});
		expect(anthropicClientDefaults(MODEL, {}, { apiKey: "sk-first-party" }).defaultHeaders).toEqual({
			"anthropic-version": "2023-06-01",
		});
		// The subscription path has no api key, and a keyless row has nothing to
		// echo: neither gets a header.
		expect(anthropicClientDefaults(GATEWAY, {}, { apiKey: null }).defaultHeaders).toEqual({
			"anthropic-version": "2023-06-01",
		});
		expect(anthropicClientDefaults(GATEWAY, {}, { apiKey: "" }).defaultHeaders).toEqual({
			"anthropic-version": "2023-06-01",
		});
	});

	test("the request body carries none of the sampling parameters 2026-10-21 removed", () => {
		for (const model of [MODEL, HAIKU, BINDING_MODEL, GATEWAY]) {
			const params = buildAnthropicRequest(model, ctx({ messages: [userMessage("hi")] }), {
				thinkingLevel: "high",
			});
			expect(Object.keys(params)).not.toContain("temperature");
			expect(Object.keys(params)).not.toContain("top_p");
			expect(Object.keys(params)).not.toContain("top_k");
		}
	});

	test("wire messages carry no assistant document block and no citations", () => {
		// The neutral model cannot produce either; this holds the conversion to
		// that promise, which 2026-10-21 turns into a 400.
		const wire = convertMessages([
			userMessage("read this"),
			assistantMessage({
				content: [
					{ type: "text", text: "ok" },
					{ type: "toolCall", id: "t1", name: "read", arguments: "{}" },
				],
			}),
			toolResultMessage("t1", "read", [{ type: "text", text: "contents" }]),
		]);
		const serialized = JSON.stringify(wire);
		expect(serialized).not.toContain('"type":"document"');
		expect(serialized).not.toContain('"citations"');
	});
});

// ---------------------------------------------------------------------------
// The SDK's own wire
// ---------------------------------------------------------------------------

describe("the SDK's wire", () => {
	/**
	 * The headers of the one request an SDK client sends, captured at the fetch
	 * boundary. The fake fetch throws before any network call, and `maxRetries`
	 * is zero, so a single capture is the whole exchange.
	 */
	async function wireHeaders(model: Model, apiKey: string): Promise<{ headers: Headers; calls: number }> {
		const { default: Anthropic } = await import("@anthropic-ai/sdk");
		let calls = 0;
		let captured: Headers | undefined;
		const client = new Anthropic({
			apiKey,
			...anthropicClientDefaults(model, {}, { apiKey }),
			fetch: async (_input, init) => {
				calls++;
				captured = new Headers(init?.headers);
				throw new Error("the test stops before the network");
			},
		});
		// The SDK's `APIPromise` is a thenable rather than a native Promise, so
		// `expect(...).rejects` does not recognize it; catching the wait by hand
		// is what makes the rejected exchange observable here.
		let failure: unknown;
		try {
			await client.messages.create({
				model: model.id,
				max_tokens: 1,
				messages: [{ role: "user", content: "hi" }],
			});
		} catch (error) {
			failure = error;
		}
		if (!(failure instanceof Error)) throw new Error("the SDK did not fail at the fake fetch");
		if (!captured) throw new Error("the SDK never reached its fetch");
		return { headers: captured, calls };
	}

	test("a gateway request carries both credential headers and the pinned version", async () => {
		const { headers, calls } = await wireHeaders(GATEWAY, "sk-gateway");
		// One attempt: the defaults also keep the SDK's own retry loop out of
		// the way of the wrapper that owns retry policy.
		expect(calls).toBe(1);
		expect(headers.get("authorization")).toBe("Bearer sk-gateway");
		expect(headers.get("x-api-key")).toBe("sk-gateway");
		expect(headers.get("anthropic-version")).toBe("2023-06-01");
	});

	test("a first-party request keeps the SDK's single auth header", async () => {
		const { headers } = await wireHeaders(MODEL, "sk-first");
		expect(headers.get("authorization")).toBe("Bearer sk-first");
		expect(headers.get("x-api-key")).toBeNull();
		// The pin survives the SDK's new default of 2026-10-21.
		expect(headers.get("anthropic-version")).toBe("2023-06-01");
	});

	test("the stream yields the event sequence the mapper consumes", async () => {
		// The mapper above is tested with plain fixtures, and every other test
		// injects a fake client, so nothing else holds the real SDK to the shape
		// this adapter reads. A dependency bump that renamed or reordered these
		// events would otherwise surface only at a live request.
		const { default: Anthropic } = await import("@anthropic-ai/sdk");
		const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
		const body = [
			event("message_start", {
				type: "message_start",
				message: { model: MODEL.id, usage: { input_tokens: 5, output_tokens: 0 } },
			}),
			event("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}),
			event("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "hi" },
			}),
			event("content_block_stop", { type: "content_block_stop", index: 0 }),
			event("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: 1 },
			}),
			event("message_stop", { type: "message_stop" }),
		].join("");
		const client = new Anthropic({
			apiKey: "sk-test",
			...anthropicClientDefaults(MODEL, {}, { apiKey: "sk-test" }),
			fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
		});
		const stream = await client.messages.create({
			model: MODEL.id,
			max_tokens: 8,
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		});
		const types: string[] = [];
		for await (const raw of stream) types.push(raw.type);
		expect(types).toEqual([
			"message_start",
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
	});
});

// ---------------------------------------------------------------------------
// Cache breakpoints
// ---------------------------------------------------------------------------

/** Two tools whose schema JSON clears 1024 tokens by itself. */
const TOOLS = [
	{ name: "read", description: "r".repeat(2_000), parameters: { type: "object" as const, properties: {} } },
	{ name: "write", description: "w".repeat(2_000), parameters: { type: "object" as const, properties: {} } },
];

const SMALL_TOOLS = [
	{ name: "read", description: "Read a file", parameters: { type: "object" as const, properties: {} } },
];

/** A context long enough to clear the floor, with a tools tier of its own. */
function longCtx(overrides: Partial<Context> = {}): Context {
	return {
		systemPrompt: "s".repeat(8_000),
		messages: [userMessage("u".repeat(8_000))],
		tools: TOOLS,
		...overrides,
	};
}

/** The `cache_control` on the last piece of each section, or undefined. */
function cacheControlOf(value: unknown): unknown {
	if (Array.isArray(value)) {
		const last = value.at(-1) as Record<string, unknown> | undefined;
		return last?.cache_control;
	}
	return (value as Record<string, unknown> | undefined)?.cache_control;
}

describe("planAnthropicBreakpoints", () => {
	test("marks every non-empty tier", () => {
		const plan = planAnthropicBreakpoints(longCtx());
		expect(plan).toEqual({ tools: true, system: true, previous: false, tail: true });
	});

	test("marks a tier below the floor too, because the provider ignores it without an error", () => {
		const short: Context = { systemPrompt: "tiny", messages: [userMessage("also tiny")] };
		expect(planAnthropicBreakpoints(short)).toEqual({
			tools: false,
			system: true,
			previous: false,
			tail: true,
		});
	});

	test("a short tool list still carries a mark; an absent one has nothing to mark", () => {
		// The mark on a tools tier under the floor costs nothing and is ignored.
		// Only an empty tier has no block the mark could sit on.
		expect(planAnthropicBreakpoints(longCtx({ tools: SMALL_TOOLS })).tools).toBe(true);
		expect(planAnthropicBreakpoints(longCtx({ tools: [] })).tools).toBe(false);
	});

	test("the previous slot appears only when a request has been answered", () => {
		const context = longCtx({
			messages: [
				userMessage("one"),
				assistantMessage({ usage: usage({ input: 10, cacheRead: 990, promptTotal: 1_000 }) }),
				userMessage("two"),
			],
		});
		expect(planAnthropicBreakpoints(context).previous).toBe(true);
		expect(planAnthropicBreakpoints(longCtx()).previous).toBe(false);
	});
});

describe("previousRequestTail", () => {
	test("is the message before the newest assistant message, with its own prompt length", () => {
		const messages = [
			userMessage("one"),
			assistantMessage({ usage: { input: 10, output: 5, cacheRead: 90, cacheWrite: 0, promptTotal: 100 } }),
			toolResultMessage("t1", "read", [{ type: "text", text: "result" }]),
		];
		expect(previousRequestTail(messages)).toEqual({ index: 0, tokens: 100 });
	});

	test("counts the whole prompt when the provider reported it in pieces", () => {
		const messages = [
			userMessage("one"),
			assistantMessage({ usage: { input: 40, output: 5, cacheRead: 900, cacheWrite: 60 } }),
		];
		expect(previousRequestTail(messages)).toEqual({ index: 0, tokens: 1_000 });
	});

	test("undefined before any request has been answered", () => {
		expect(previousRequestTail([userMessage("hello")])).toBeUndefined();
		expect(previousRequestTail([])).toBeUndefined();
	});

	test("undefined when the newest request never reported usage", () => {
		// An aborted or failed request wrote nothing at the position before it, so
		// there is no entry to point a breakpoint at.
		const messages = [userMessage("one"), assistantMessage({ stopReason: "aborted" })];
		expect(previousRequestTail(messages)).toBeUndefined();
	});

	test("points at the previous request's tail, not at the newest message", () => {
		// This is the whole claim: the prompt that produced the newest assistant
		// message ended at the message before it, and the transcript only grows by
		// appending — so that index is where a cache entry already exists.
		const messages = [
			userMessage("turn one"),
			assistantMessage({ usage: usage({ input: 1, cacheRead: 999, promptTotal: 1_000 }) }),
			toolResultMessage("t1", "read", [{ type: "text", text: "a" }]),
			assistantMessage({ content: [{ type: "text", text: "done" }], usage: usage({ input: 1, cacheRead: 1_199 }) }),
			userMessage("turn two"),
		];
		// The newest assistant message is at index 3, so the previous request's
		// prompt ended at index 2 — the tool result — and its length is that
		// message's promptTotal, not an estimate.
		expect(previousRequestTail(messages)).toEqual({ index: 2, tokens: 1_200 });
	});
});

describe("breakpoint placement on the wire", () => {
	test("system and the last tool carry one; earlier tools do not", () => {
		const params = buildAnthropicRequest(MODEL, longCtx());
		expect(cacheControlOf(params.system)).toEqual({ type: "ephemeral", ttl: "5m" });
		expect(params.tools?.[0]?.cache_control).toBeUndefined();
		expect(params.tools?.[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
	});

	test("the tail message carries one, and it is the last block of it", () => {
		const params = buildAnthropicRequest(MODEL, longCtx());
		expect(cacheControlOf(params.messages.at(-1)?.content)).toEqual({ type: "ephemeral", ttl: "5m" });
	});

	test("the previous request's tail carries one, on the block that ended that request", () => {
		const context = longCtx({
			messages: [
				userMessage("first"),
				assistantMessage({
					content: [{ type: "toolCall", id: "t1", name: "read", arguments: '{"path":"a"}' }],
					usage: usage({ input: 1, cacheRead: 1_999, output: 10, promptTotal: 2_000 }),
				}),
				toolResultMessage("t1", "read", [{ type: "text", text: "contents" }]),
			],
		});
		const params = buildAnthropicRequest(MODEL, context);
		// The newest assistant message is at neutral index 1, so the previous request
		// ended at index 0 — the user message — and that is where the third
		// breakpoint goes. The fourth is on the tail.
		const wire = params.messages;
		expect(cacheControlOf(wire[0]?.content)).toEqual({ type: "ephemeral", ttl: "5m" });
		expect(cacheControlOf(wire[1]?.content)).toBeUndefined();
		expect(cacheControlOf(wire[2]?.content)).toEqual({ type: "ephemeral", ttl: "5m" });
	});

	test("a mark on a merged run lands on the block it came from, not on the run", () => {
		// The merge means neutral indices and wire indices do not line up — two
		// toolResults become one wire message — so a mark resolved by wire position
		// would land somewhere no request ever ended at.
		const context = longCtx({
			messages: [
				userMessage("first"),
				assistantMessage({
					content: [{ type: "toolCall", id: "t1", name: "read", arguments: "{}" }],
					usage: usage({ input: 1, cacheRead: 2_999, promptTotal: 3_000 }),
				}),
				toolResultMessage("t1", "read", [{ type: "text", text: "a" }]),
				toolResultMessage("t2", "read", [{ type: "text", text: "b" }]),
				assistantMessage({ content: [{ type: "text", text: "done" }], usage: usage({ input: 1, cacheRead: 3_999 }) }),
				userMessage("second"),
			],
		});
		const params = buildAnthropicRequest(MODEL, context);
		// Wire message 2 is the merged run of the two tool results.
		const merged = params.messages[2]?.content as Array<Record<string, unknown>>;
		expect(merged).toHaveLength(2);
		// Neutral index 3 is the second tool result, and it is the last of its run, so
		// the mark belongs on the second block.
		expect(merged[0]?.cache_control).toBeUndefined();
		expect(merged[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
		// And the tail mark landed on the last message, not on this one.
		expect(cacheControlOf(params.messages.at(-1)?.content)).toEqual({ type: "ephemeral", ttl: "5m" });
	});

	test("the policy can turn marking off without changing anything else", () => {
		const params = buildAnthropicRequest(MODEL, longCtx(), undefined, { explicit: false, ttl: "1h" });
		expect(cacheControlOf(params.system)).toBeUndefined();
		expect(cacheControlOf(params.messages.at(-1)?.content)).toBeUndefined();
		expect(params.tools?.[1]?.cache_control).toBeUndefined();
		// The message shape does not depend on whether a mark was placed.
		expect(params.messages.at(-1)?.content).toEqual([{ type: "text", text: "u".repeat(8_000) }]);
	});

	test("the requested TTL is the one on every breakpoint", () => {
		const params = buildAnthropicRequest(MODEL, longCtx(), undefined, { explicit: true, ttl: "5m" });
		expect(cacheControlOf(params.system)).toEqual({ type: "ephemeral", ttl: "5m" });
		expect(params.tools?.[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
	});

	test("no ttl field at all when the ladder has fallen that far", () => {
		const params = buildAnthropicRequest(MODEL, longCtx(), undefined, { explicit: true, ttl: undefined });
		expect(cacheControlOf(params.system)).toEqual({ type: "ephemeral" });
	});
});

describe("convertMessages", () => {
	test("consecutive toolResults merge into one user message", () => {
		const messages = [
			userMessage("list files"),
			assistantMessage({
				content: [
					{ type: "toolCall", id: "t1", name: "ls", arguments: "{}" },
					{ type: "toolCall", id: "t2", name: "ls", arguments: "{}" },
				],
				stopReason: "toolUse",
			}),
			toolResultMessage("t1", "ls", [{ type: "text", text: "a" }]),
			toolResultMessage("t2", "ls", [{ type: "text", text: "b" }]),
		];
		const wire = convertMessages(messages);
		expect(wire).toHaveLength(3);
		expect(wire[2]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a" }] },
				{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "b" }] },
			],
		});
	});

	test("isError flag round-trips on tool_result", () => {
		const wire = convertMessages([toolResultMessage("t9", "bash", [{ type: "text", text: "boom" }], true)]);
		expect((wire[0].content as any[])[0].is_error).toBe(true);
	});

	test("thinking blocks keep signature; empty text dropped", () => {
		const wire = convertMessages([
			assistantMessage({
				content: [
					{ type: "thinking", thinking: "hmm", signature: "sig1" },
					{ type: "text", text: "" },
					{ type: "text", text: "answer" },
				],
				stopReason: "stop",
			}),
		]);
		const content = wire[0].content as any[];
		expect(content).toHaveLength(2);
		expect(content[0]).toEqual({ type: "thinking", thinking: "hmm", signature: "sig1" });
	});

	test("a user message is sent as blocks whether or not it carries a breakpoint", () => {
		// The bytes of a message must not depend on whether it happens to be the
		// tail this turn: the message that is marked now is unmarked next turn, and
		// a form that changed with it would be a different prompt.
		const plain = convertMessages([userMessage("hello")]);
		const marked = convertMessages([userMessage("hello")], new Set([0]), { explicit: true, ttl: "1h" });
		expect(plain[0].content).toEqual([{ type: "text", text: "hello" }]);
		expect(marked[0].content).toEqual([
			{ type: "text", text: "hello", cache_control: { type: "ephemeral", ttl: "1h" } },
		]);
		// Only the marked block differs — the text itself is identical.
		expect((marked[0].content as any[])[0].text).toBe((plain[0].content as any[])[0].text);
	});

	test("a mark on a many-block message lands on its last block, and only there", () => {
		// A breakpoint caches the prefix through the block it sits on, so a mark on
		// the first block of a twelve-block message covers one twelfth of it. No
		// conversation this app composes reaches this branch — a request always ends
		// with a user or tool-result message, so its tail is a single text block or a
		// run of tool results — but `convertMessages` is exported and takes whatever
		// indices it is handed, and this is the invariant that makes them safe:
		// wherever a mark is put on a message, the message ends up covered.
		const images: UserContent[] = [
			{ type: "text", text: "one" },
			{ type: "text", text: "two" },
			{ type: "text", text: "three" },
		];
		const user = convertMessages([userMessage(images)], new Set([0]), { explicit: true, ttl: "5m" });
		expect(user[0].content).toEqual([
			{ type: "text", text: "one" },
			{ type: "text", text: "two" },
			{ type: "text", text: "three", cache_control: { type: "ephemeral", ttl: "5m" } },
		]);

		const assistant = convertMessages(
			[
				assistantMessage({
					content: [
						{ type: "toolCall", id: "t1", name: "ls", arguments: "{}" },
						{ type: "toolCall", id: "t2", name: "ls", arguments: "{}" },
					],
					stopReason: "toolUse",
				}),
			],
			new Set([0]),
			{ explicit: true, ttl: "5m" },
		);
		const blocks = assistant[0].content as any[];
		expect(blocks[0]?.cache_control).toBeUndefined();
		expect(blocks[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
	});

	test("an empty user message keeps its bare form", () => {
		// There is no block to attach a breakpoint to, and an empty text block is not
		// something the API accepts.
		expect(convertMessages([userMessage("")])[0].content).toBe("");
	});

	test("tool_use input is sent as an object, not as the model's JSON text", () => {
		// `ToolCall.arguments` is a string. The API's schema wants an object, so a
		// transcript containing a tool call could not be replayed at all while this
		// was passed through unchanged.
		const wire = convertMessages([
			assistantMessage({
				content: [{ type: "toolCall", id: "t1", name: "write", arguments: '{"path":"a.txt","text":"hi"}' }],
				stopReason: "toolUse",
			}),
		]);
		const block = (wire[0].content as any[])[0];
		expect(block.input).toEqual({ path: "a.txt", text: "hi" });
		expect(typeof block.input).toBe("object");
	});

	test("a malformed tool_use payload becomes an empty object rather than a string", () => {
		// Same parse as the dispatcher uses: the shape the API requires, even when
		// the text was not JSON. There is nothing else to send.
		const wire = convertMessages([
			assistantMessage({
				content: [{ type: "toolCall", id: "t1", name: "write", arguments: "{not json" }],
				stopReason: "toolUse",
			}),
		]);
		expect((wire[0].content as any[])[0].input).toEqual({});
	});
});

describe("mapAnthropicStream", () => {
	async function* raw(events: any[]) {
		for (const e of events) yield e;
	}

	test("plain text response maps to full event sequence", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{
						type: "message_start",
						message: { usage: { input_tokens: 10, output_tokens: 1 } },
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);

		const types = events.map((e) => e.type);
		expect(types).toEqual(["start", "text_start", "text_delta", "text_delta", "text_end", "done"]);

		const done = events.at(-1) as any;
		expect(done.message.stopReason).toBe("stop");
		expect(done.message.usage).toMatchObject({ input: 10, output: 3 });
		expect(done.message.content[0]).toEqual({ type: "text", text: "Hello" });
	});

	test("promptTotal covers the cached prefix that input leaves out", async () => {
		// The whole request was 10k tokens; only 400 of them missed the cache.
		// `input` alone would describe a session that is 96% smaller than it is.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{
						type: "message_start",
						message: {
							usage: { input_tokens: 400, cache_read_input_tokens: 9_600, cache_creation_input_tokens: 0 },
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		const done = events.at(-1) as any;
		expect(done.message.usage).toMatchObject({ input: 400, cacheRead: 9_600, promptTotal: 10_000 });
	});

	test("tool_use with fragmented JSON deltas reassembles once", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: { usage: { input_tokens: 5 } } },
					// The wire opens every tool_use block with an empty `input`; the fixture
					// used to leave it out, which is a shape the API never sends and is why
					// the `{}` placeholder used to be glued in front of the deltas unseen.
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "tu_1", name: "write", input: {} },
					},
					{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path"' } },
					{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ':"a.txt"}' } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "tool_use" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);

		const types = events.map((e) => e.type);
		expect(types).toEqual(["start", "toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end", "done"]);
		const end = events.find((e) => e.type === "toolcall_end") as any;
		expect(end.toolCall).toEqual({
			type: "toolCall",
			id: "tu_1",
			name: "write",
			arguments: '{"path":"a.txt"}',
		});
		const done = events.at(-1) as any;
		expect(done.message.stopReason).toBe("toolUse");
	});

	test("in-stream error event becomes terminal error, not a throw", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "error", error: { message: "overloaded" } },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		expect(events.at(-1)?.type).toBe("error");
		expect((events.at(-1) as any).message.errorMessage).toBe("overloaded");
	});

	test("an in-stream refusal for size is tagged, so it is not replayed", async () => {
		// An in-stream error never becomes a throw, so the retry layer above cannot
		// classify it — and an untagged error is treated as an ordinary failure:
		// retried, then replayed against every model in the fallback chain.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "error", error: { message: "prompt is too long: 250000 tokens > 200000 maximum" } },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		const terminal = events.at(-1) as any;
		expect(terminal.message.errorKind).toBe("context_overflow");

		const ordinary = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "error", error: { message: "overloaded_error" } },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		expect((ordinary.at(-1) as any).message.errorKind).toBeUndefined();
	});

	test("a refusal keeps its own stop reason and the explanation that came with it", async () => {
		// A refusal arrives with no content and no tool calls, shaped exactly like a
		// turn that finished and said nothing. Folding it into "stop" is how a user
		// ends up staring at an empty reply with nothing to act on.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{
						type: "message_delta",
						delta: {
							stop_reason: "refusal",
							stop_details: { category: "cyber", explanation: "This request crosses a line I cannot cross." },
						},
					},
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-opus-5-5",
			),
		);
		const done = events.at(-1) as any;
		expect(done.type).toBe("done");
		expect(done.message.stopReason).toBe("refusal");
		expect(done.message.errorMessage).toBe("This request crosses a line I cannot cross.");
	});

	test("a refusal with only a category still says something", async () => {
		// Both fields are nullable and either can stand alone; the category is the
		// machine-readable half and is worth showing when there is no prose.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { category: "bio" } } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-opus-5-5",
			),
		);
		expect((events.at(-1) as any).message.errorMessage).toBe("Claude declined this request (bio)");
	});

	test("a refusal with nothing attached leaves the wording to the caller", async () => {
		// Nothing is invented here on purpose: the sentence a user reads is written
		// once, where it is rendered.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "message_delta", delta: { stop_reason: "refusal" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-opus-5-5",
			),
		);
		const done = events.at(-1) as any;
		expect(done.message.stopReason).toBe("refusal");
		expect(done.message.errorMessage).toBeUndefined();
	});

	test("a paused turn ends the turn rather than the run", async () => {
		// `pause_turn` means the server handed the turn back and would take it again
		// with the same messages. Nothing here continues one, so it stops like an
		// ordinary turn — named rather than left to the fallback, because declining
		// to continue is a decision and not a translation.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "message_delta", delta: { stop_reason: "pause_turn" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-opus-5-5",
			),
		);
		expect((events.at(-1) as any).message.stopReason).toBe("stop");
	});

	test("a stop reason nobody has seen yet is not filed as a normal finish", async () => {
		// The fallback is the difference between this whole family of defects and a
		// mystery: an unrecognized reason handled as "stop" produces a turn with no
		// content and no error to explain it.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "message_delta", delta: { stop_reason: "some_future_reason" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-opus-5-5",
			),
		);
		const done = events.at(-1) as any;
		expect(done.message.stopReason).toBe("error");
		expect(done.message.errorMessage).toBe("Unrecognized stop reason: some_future_reason");
	});

	test("hitting the context window is reported as the overflow it is", async () => {
		// Unlike a max_tokens stop, no continuation fixes this one: the request
		// itself is at the window. Tagged the same way the thrown form is, so the
		// caller reaches for the one remedy that works.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "message_delta", delta: { stop_reason: "model_context_window_exceeded" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-opus-5-5",
			),
		);
		const done = events.at(-1) as any;
		expect(done.message.stopReason).toBe("error");
		expect(done.message.errorKind).toBe("context_overflow");
		expect(done.message.errorMessage).toBe("The model's context window was exceeded");
	});

	test("signature_delta attaches to the thinking block at close (extended thinking round-trip)", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "content_block_start", index: 0, content_block: { type: "thinking" } },
					{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
					{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig9" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "content_block_start", index: 1, content_block: { type: "text" } },
					{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ans" } },
					{ type: "content_block_stop", index: 1 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		const done = events.at(-1) as any;
		expect(done.type).toBe("done");
		const thinking = done.message.content.find((b: any) => b.type === "thinking");
		expect(thinking.signature).toBe("sig9");
		expect(thinking.thinking).toBe("hmm");
	});

	test("tool_use with inline input object (no deltas) still yields a complete call", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "tu_9", name: "write", input: { path: "a.txt" } },
					},
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "tool_use" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		const end = events.find((e) => e.type === "toolcall_end") as any;
		expect(JSON.parse(end.toolCall.arguments)).toEqual({ path: "a.txt" });
	});

	test("the empty input a tool_use block opens with is not taken for an input", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "tu_2", name: "ls", input: {} },
					},
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "tool_use" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		// A call that takes no arguments streams no deltas: nothing to send, so the
		// text stays empty rather than becoming a `{}` the deltas would have followed.
		expect(events.map((e) => e.type)).toEqual(["start", "toolcall_start", "toolcall_end", "done"]);
		const end = events.find((e) => e.type === "toolcall_end") as any;
		expect(end.toolCall.arguments).toBe("");
	});

	test("redacted_thinking blocks pass through without crashing", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: {} },
					{ type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "xx" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "content_block_start", index: 1, content_block: { type: "text" } },
					{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok" } },
					{ type: "content_block_stop", index: 1 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		expect(events.at(-1)?.type).toBe("done");
	});

	test("the write-TTL split is carried through when the provider reports one", async () => {
		// The only evidence that a one-hour TTL took effect: `cacheWrite` is the same
		// number whether the entry was written for five minutes or sixty.
		const events = await collect(
			mapAnthropicStream(
				raw([
					{
						type: "message_start",
						message: {
							usage: {
								input_tokens: 10,
								cache_read_input_tokens: 900,
								cache_creation_input_tokens: 400,
								cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 400 },
							},
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		const usage = (events.at(-1) as any).message.usage;
		expect(usage.cacheWriteTtl).toEqual({ "5m": 0, "1h": 400 });
		expect(usage.cacheWrite).toBe(400);
	});

	test("no split is invented when the provider does not report one", async () => {
		const events = await collect(
			mapAnthropicStream(
				raw([
					{ type: "message_start", message: { usage: { input_tokens: 5, cache_creation_input_tokens: 100 } } },
					{ type: "message_delta", delta: { stop_reason: "end_turn" } },
					{ type: "message_stop" },
				]),
				"anthropic",
				"claude-sonnet-5",
			),
		);
		expect((events.at(-1) as any).message.usage.cacheWriteTtl).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// The TTL ladder
// ---------------------------------------------------------------------------

function statusError(status: number, message: string): Error {
	const error = new Error(message) as Error & { status: number };
	error.status = status;
	return error;
}

/** A complete, minimal response, so the mapper has something to walk. */
async function* okStream(): AsyncGenerator<Record<string, unknown>, void, unknown> {
	yield { type: "message_start", message: { usage: { input_tokens: 5 } } };
	yield { type: "content_block_start", index: 0, content_block: { type: "text" } };
	yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } };
	yield { type: "content_block_stop", index: 0 };
	yield { type: "message_delta", delta: { stop_reason: "end_turn" } };
	yield { type: "message_stop" };
}

/**
 * A client that records each request and answers with whatever the test says.
 *
 * The real thing is one object per request too — `createAnthropicStreamFn` builds
 * a client per call — so a factory here is the shape, not a simplification.
 */
function fakeClient(
	answer: (
		params: Record<string, unknown>,
		call: number,
		options?: { headers?: Record<string, string> },
	) => AsyncIterable<unknown>,
): () => AnthropicClientLike {
	let call = 0;
	return () => ({
		messages: {
			create: async (params: Record<string, unknown>, options?: { headers?: Record<string, string> }) => {
				call++;
				return answer(params, call, options);
			},
		},
	});
}

describe("createAnthropicStreamFn — the TTL ladder", () => {
	test("defaults to the 5m TTL first", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const streamFn = createAnthropicStreamFn({
			clientFactory: fakeClient((params) => {
				seen.push(params);
				return okStream();
			}),
		});
		const events = await collect(streamFn(MODEL, longCtx()));
		expect(events.at(-1)?.type).toBe("done");
		expect(seen).toHaveLength(1);
		expect(cacheControlOf(seen[0]?.system)).toEqual({ type: "ephemeral", ttl: "5m" });
	});

	test("a policy asking for 1h starts the ladder there; a refusal retries at 5m and is reported once", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const notices: unknown[] = [];
		const streamFn = createAnthropicStreamFn({
			policy: { ttl: "1h" },
			onCacheNotice: (notice) => notices.push(notice),
			clientFactory: fakeClient((params, call) => {
				seen.push(params);
				if (call === 1) throw statusError(400, "cache_control.ttl: unknown field");
				return okStream();
			}),
		});
		const events = await collect(streamFn(MODEL, longCtx()));
		expect(events.at(-1)?.type).toBe("done");
		expect(seen).toHaveLength(2);
		expect(cacheControlOf(seen[0]?.system)).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(cacheControlOf(seen[1]?.system)).toEqual({ type: "ephemeral", ttl: "5m" });
		expect(notices).toEqual([
			{ kind: "ttl-downgrade", from: "1h", to: "5m", reason: "cache_control.ttl: unknown field" },
		]);
	});

	test("the fallback is remembered by the next request", async () => {
		// Re-learning it per request would mean paying a failed request to be told
		// the same thing on every turn.
		const ttls: unknown[] = [];
		const streamFn = createAnthropicStreamFn({
			policy: { ttl: "1h" },
			clientFactory: fakeClient((params, call) => {
				ttls.push(cacheControlOf(params.system));
				if (call === 1) throw statusError(400, "ttl is not supported");
				return okStream();
			}),
		});
		await collect(streamFn(MODEL, longCtx()));
		await collect(streamFn(MODEL, longCtx()));
		expect(ttls).toEqual([
			{ type: "ephemeral", ttl: "1h" },
			{ type: "ephemeral", ttl: "5m" },
			{ type: "ephemeral", ttl: "5m" },
		]);
	});

	test("a second refusal drops the field entirely rather than failing the turn", async () => {
		const ttls: unknown[] = [];
		const notices: Array<{ to: unknown }> = [];
		const streamFn = createAnthropicStreamFn({
			policy: { ttl: "1h" },
			onCacheNotice: (notice) => notices.push(notice),
			clientFactory: fakeClient((params, call) => {
				ttls.push(cacheControlOf(params.system));
				if (call < 3) throw statusError(400, "unexpected field cache_control");
				return okStream();
			}),
		});
		const events = await collect(streamFn(MODEL, longCtx()));
		expect(events.at(-1)?.type).toBe("done");
		expect(ttls).toEqual([{ type: "ephemeral", ttl: "1h" }, { type: "ephemeral", ttl: "5m" }, { type: "ephemeral" }]);
		expect(notices.map((notice) => notice.to)).toEqual(["5m", undefined]);
	});

	test("a policy asking for the short TTL never tries the long one", async () => {
		const ttls: unknown[] = [];
		const streamFn = createAnthropicStreamFn({
			policy: { ttl: "5m" },
			clientFactory: fakeClient((params) => {
				ttls.push(cacheControlOf(params.system));
				return okStream();
			}),
		});
		await collect(streamFn(MODEL, longCtx()));
		expect(ttls).toEqual([{ type: "ephemeral", ttl: "5m" }]);
	});

	test("a 400 that does not mention the cache is not retried", async () => {
		// The line between "the provider does not take our cache settings" and "the
		// request is malformed" is the wording, and guessing it wrong turns a real
		// error into a silent one.
		let calls = 0;
		const streamFn = createAnthropicStreamFn({
			clientFactory: fakeClient(() => {
				calls++;
				throw statusError(400, "messages.0.content: expected an array");
			}),
		});
		await expect(collect(streamFn(MODEL, longCtx()))).rejects.toThrow("expected an array");
		expect(calls).toBe(1);
	});

	test("a 400 about a version-removed sampling parameter is not read as a cache refusal", async () => {
		// 2026-10-21 rejects any of the three even at its default. The request
		// builder sends none, but a future regression must surface the API's own
		// answer rather than spend the TTL ladder on it.
		let calls = 0;
		const streamFn = createAnthropicStreamFn({
			clientFactory: fakeClient(() => {
				calls++;
				throw statusError(400, "temperature: unsupported parameter for API version 2026-10-21");
			}),
		});
		await expect(collect(streamFn(MODEL, longCtx()))).rejects.toThrow("unsupported parameter");
		expect(calls).toBe(1);
	});

	test("a refusal for any other status is not a cache problem", async () => {
		let calls = 0;
		const streamFn = createAnthropicStreamFn({
			clientFactory: fakeClient(() => {
				calls++;
				throw statusError(500, "cache is on fire");
			}),
		});
		await expect(collect(streamFn(MODEL, longCtx()))).rejects.toThrow("cache is on fire");
		expect(calls).toBe(1);
	});

	test("no cache settings are sent at all when the policy turns marking off", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const streamFn = createAnthropicStreamFn({
			policy: { explicitBreakpoints: false },
			clientFactory: fakeClient((params) => {
				seen.push(params);
				return okStream();
			}),
		});
		await collect(streamFn(MODEL, longCtx()));
		expect(cacheControlOf(seen[0]?.system)).toBeUndefined();
		expect(cacheControlOf(seen[0]?.messages && (seen[0].messages as any[]).at(-1)?.content)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// The Claude subscription
// ---------------------------------------------------------------------------

/**
 * A credential provider a test drives: what it answers, and what it was asked.
 * The provider itself is exercised in `anthropic-oauth.test.ts`; here it only
 * has to be an honest stand-in for the seam this layer sits on.
 */
function credentialsStub(
	options: {
		available?: boolean;
		mint?: (call?: { forceRefresh?: boolean }) => { token: string; expiresAt: number | null };
	} = {},
) {
	const mints: Array<{ forceRefresh?: boolean } | undefined> = [];
	let availableCalls = 0;
	const provider = Object.assign(
		async (call?: { forceRefresh?: boolean }): Promise<{ token: string; expiresAt: number | null }> => {
			mints.push(call);
			return options.mint ? options.mint(call) : { token: "sk-ant-oat-stub", expiresAt: null };
		},
		{
			available: async () => {
				availableCalls++;
				return options.available ?? true;
			},
		},
	);
	return { provider, mints, availableCalls: () => availableCalls };
}

const SUBSCRIPTION_BETA_HEADER = SUBSCRIPTION_BETAS.join(",");

function oauthIdentity(sessionId: string): Record<string, string> {
	return {
		"x-app": "cli",
		"anthropic-dangerous-direct-browser-access": "true",
		"user-agent": CLAUDE_CLI_USER_AGENT,
		"x-claude-code-session-id": sessionId,
	};
}

describe("createAnthropicStreamFn — the Claude subscription", () => {
	test("a 401 is answered with one forced refresh, and the retry goes out on the fresh token", async () => {
		const seen: Array<{ headers?: Record<string, string> } | undefined> = [];
		const credentials = credentialsStub();
		const streamFn = createAnthropicStreamFn({
			sessionId: "session-test",
			credentials: credentials.provider,
			clientFactory: fakeClient((_params, call, options) => {
				seen.push(options);
				if (call === 1) throw statusError(401, "invalid bearer token");
				return okStream();
			}),
		});
		const events = await collect(streamFn(MODEL, ctx()));
		expect(events.at(-1)?.type).toBe("done");
		// Two dials, both on the bearer: a fresh token behind the second request
		// is what proves the loop went round rather than the error being swallowed.
		expect(seen).toHaveLength(2);
		for (const call of seen) {
			expect(call?.headers).toMatchObject({
				"anthropic-beta": SUBSCRIPTION_BETA_HEADER,
				...oauthIdentity("session-test"),
			});
			expect(typeof call?.headers?.["x-client-request-id"]).toBe("string");
		}
		expect(seen[0]?.headers?.["x-client-request-id"]).not.toBe(seen[1]?.headers?.["x-client-request-id"]);
		expect(credentials.mints).toEqual([{ forceRefresh: true }]);
	});

	test("a second 401 is the account's answer, not a stale token's, and is thrown as-is", async () => {
		let dials = 0;
		const credentials = credentialsStub();
		const streamFn = createAnthropicStreamFn({
			credentials: credentials.provider,
			clientFactory: fakeClient(() => {
				dials++;
				throw statusError(401, "invalid bearer token");
			}),
		});
		await expect(collect(streamFn(MODEL, ctx()))).rejects.toThrow("invalid bearer token");
		expect(dials).toBe(2);
		expect(credentials.mints).toEqual([{ forceRefresh: true }]);
	});

	test("a refresh that itself fails leaves the API's own 401 as the answer", async () => {
		let dials = 0;
		const credentials = credentialsStub({
			mint: (call) => {
				if (call?.forceRefresh) throw new ClaudeOAuthError("the session is gone: run /login again");
				return { token: "sk-ant-oat-stub", expiresAt: null };
			},
		});
		const streamFn = createAnthropicStreamFn({
			credentials: credentials.provider,
			clientFactory: fakeClient(() => {
				dials++;
				throw statusError(401, "invalid bearer token");
			}),
		});
		await expect(collect(streamFn(MODEL, ctx()))).rejects.toThrow("invalid bearer token");
		expect(dials).toBe(1);
	});

	test("nothing signed in and no key: the login is named before any dial", async () => {
		const saved = process.env.ANTHROPIC_API_KEY;
		delete process.env.ANTHROPIC_API_KEY;
		try {
			let created = 0;
			const credentials = credentialsStub({ available: false });
			const streamFn = createAnthropicStreamFn({
				credentials: credentials.provider,
				clientFactory: () => {
					created++;
					return { messages: { create: async () => okStream() } };
				},
			});
			const error = await collect(streamFn(MODEL, ctx())).catch((thrown: unknown) => thrown);
			expect((error as ClaudeOAuthError).message).toBe(
				"Not signed in to a Claude subscription for claude-sonnet-5: run /login, or set ANTHROPIC_API_KEY.",
			);
			// Terminal, and marked so: the retry ladder reads this mark to fail
			// fast rather than sleep two minutes before showing the login.
			expect((error as ClaudeOAuthError).invalidGrant).toBe(true);
			expect(created).toBe(0);
		} finally {
			if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = saved;
		}
	});

	test("a key present when the sign-in is not: the request goes out as a key request", async () => {
		const saved = process.env.ANTHROPIC_API_KEY;
		process.env.ANTHROPIC_API_KEY = "sk-env";
		try {
			const seen: Array<{ headers?: Record<string, string> } | undefined> = [];
			const credentials = credentialsStub({ available: false });
			const streamFn = createAnthropicStreamFn({
				credentials: credentials.provider,
				clientFactory: fakeClient((_params, _call, options) => {
					seen.push(options);
					return okStream();
				}),
			});
			const events = await collect(streamFn(MODEL, ctx()));
			expect(events.at(-1)?.type).toBe("done");
			// No oauth beta and no mint: a configured-but-empty subscription is a
			// fallback, not a claim, and the key path is exactly as it was.
			expect(seen).toEqual([undefined]);
			expect(credentials.mints).toEqual([]);
		} finally {
			if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = saved;
		}
	});

	test("the bearer request carries the subscription betas, identity and session headers", async () => {
		expect(OAUTH_BETA).toBe("oauth-2025-04-20");
		const seen: Array<{ headers?: Record<string, string>; [key: string]: unknown } | undefined> = [];
		const params: Array<Record<string, unknown>> = [];
		const credentials = credentialsStub();
		const streamFn = createAnthropicStreamFn({
			sessionId: "session-test",
			credentials: credentials.provider,
			clientFactory: fakeClient((request, _call, options) => {
				params.push(request);
				seen.push(options);
				return okStream();
			}),
		});
		await collect(streamFn(BINDING_MODEL, longCtx()));
		await collect(streamFn(MODEL, longCtx()));
		await collect(streamFn(MODEL, longCtx(), { apiKey: "sk-explicit" }));
		await collect(streamFn(MODEL, longCtx(), { headers: { "anthropic-beta": "spoofed" } }));
		expect(seen).toHaveLength(4);
		expect(seen[0]?.headers).toMatchObject({
			"anthropic-beta": `${THINKING_BLOCK_BINDING_BETA},${SUBSCRIPTION_BETA_HEADER}`,
			...oauthIdentity("session-test"),
		});
		expect(seen[1]?.headers).toMatchObject({
			"anthropic-beta": SUBSCRIPTION_BETA_HEADER,
			...oauthIdentity("session-test"),
		});
		// A per-call key opts out of the subscription path entirely.
		expect(seen[2]).toBeUndefined();
		// The model's beta wins the collision, exactly as it does without
		// credentials: it is a requirement of the wire, not a preference.
		expect(seen[3]?.headers).toMatchObject({
			"anthropic-beta": SUBSCRIPTION_BETA_HEADER,
			...oauthIdentity("session-test"),
		});
		// A subscription request carries Claude Code's own identity block first.
		const firstSystem = params[0]?.system as Array<{ type: string; text: string }> | undefined;
		expect(firstSystem?.[0]).toEqual({ type: "text", text: CLAUDE_CODE_IDENTITY });
		expect(firstSystem?.[1]?.text).toBe(longCtx().systemPrompt);
		const keySystem = params[2]?.system as Array<{ type: string; text: string }> | undefined;
		expect(keySystem?.[0]?.text).toBe(longCtx().systemPrompt);
	});

	test("a reseller row on the same wire is never handed the subscription", async () => {
		const seen: Array<{ headers?: Record<string, string> } | undefined> = [];
		const credentials = credentialsStub();
		const streamFn = createAnthropicStreamFn({
			credentials: credentials.provider,
			clientFactory: fakeClient((_params, _call, options) => {
				seen.push(options);
				throw statusError(401, "invalid x-api-key");
			}),
		});
		await expect(collect(streamFn(GATEWAY, ctx()))).rejects.toThrow("invalid x-api-key");
		// One dial, no beta, and the credentials never consulted: a 401 here is
		// not a stale-token problem, and the bearer belongs to api.anthropic.com —
		// this row is not it.
		expect(seen).toEqual([undefined]);
		expect(credentials.availableCalls()).toBe(0);
		expect(credentials.mints).toEqual([]);
	});

	test("an explicit per-call key keeps the subscription out of the retry path", async () => {
		let dials = 0;
		const credentials = credentialsStub();
		const streamFn = createAnthropicStreamFn({
			credentials: credentials.provider,
			clientFactory: fakeClient(() => {
				dials++;
				throw statusError(401, "invalid x-api-key");
			}),
		});
		await expect(collect(streamFn(MODEL, ctx(), { apiKey: "sk-explicit" }))).rejects.toThrow("invalid x-api-key");
		expect(dials).toBe(1);
		expect(credentials.mints).toEqual([]);
	});

	test("the auth trio: explicit key, then the subscription, then the environment", async () => {
		const credentials = credentialsStub();
		expect(anthropicAuthOptions(MODEL, { apiKey: "sk-explicit" }, credentials.provider)).toEqual({
			apiKey: "sk-explicit",
		});
		// The nulls keep the trio to one credential option. SDK 1.x reads no
		// environment token when `credentials` is that option, and two non-null
		// options throw before a request.
		expect(anthropicAuthOptions(MODEL, undefined, credentials.provider)).toEqual({
			apiKey: null,
			authToken: null,
			credentials: credentials.provider,
		});
		const saved = process.env.ANTHROPIC_API_KEY;
		try {
			delete process.env.ANTHROPIC_API_KEY;
			// The empty string, not null: these are the keyless rows' path, and a
			// null here would take the SDK down the credentials branch with
			// nothing to mint from.
			expect(anthropicAuthOptions(MODEL)).toEqual({ apiKey: "" });
			process.env.ANTHROPIC_API_KEY = "sk-env";
			expect(anthropicAuthOptions(MODEL)).toEqual({ apiKey: "sk-env" });
		} finally {
			if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = saved;
		}
	});
});
