/**
 * Wire-level check for the three new OpenAI-compatible providers.
 *
 * The remote endpoints need real accounts; this runs the real OpenAI client
 * and SSE mapper against a local HTTP server, proving the SDK reaches each
 * provider's exact path, sends the configured model/tools and key, and parses
 * a streamed tool call into the neutral event stream.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { refreshModelCatalog } from "../src/discovery.ts";
import { clearDiscovery, resolveModel } from "../src/model.ts";
import { createOpenAIStreamFn } from "../src/providers/openai-compat.ts";
import type { Context } from "../src/types.ts";
import { userMessage } from "../src/types.ts";

const providers = [
	{
		ref: "alibaba/qwen3.8-max",
		keyEnv: "DASHSCOPE_API_KEY",
		key: "test-dashscope",
		path: "/compatible-mode/v1/chat/completions",
		baseSuffix: "/compatible-mode/v1",
	},
	{
		ref: "volcengine/doubao-seed-2-2-turbo-261215",
		keyEnv: "ARK_API_KEY",
		key: "test-ark",
		path: "/api/v3/chat/completions",
		baseSuffix: "/api/v3",
	},
	{
		ref: "siliconflow/deepseek-ai/DeepSeek-V4-Pro",
		keyEnv: "SILICONFLOW_API_KEY",
		key: "test-siliconflow",
		path: "/v1/chat/completions",
		baseSuffix: "/v1",
	},
] as const;

const saved = new Map<string, string | undefined>();
afterEach(() => {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	saved.clear();
});

function setEnv(name: string, value: string): void {
	if (!saved.has(name)) saved.set(name, process.env[name]);
	process.env[name] = value;
}

const TOOL = {
	name: "record_step",
	description: "Record a step",
	parameters: { type: "object" as const, properties: { step: { type: "number" } } },
};

const CONTEXT: Context = {
	systemPrompt: "sys",
	messages: [userMessage("call record_step with step 7")],
	tools: [TOOL],
};

function sseBody(): string {
	return [
		`data: ${JSON.stringify({
			choices: [
				{
					delta: {
						tool_calls: [
							{ index: 0, id: "call_1", type: "function", function: { name: "record_step", arguments: '{"step":7}' } },
						],
					},
					finish_reason: null,
				},
			],
		})}`,
		`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
		`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } })}`,
		"data: [DONE]",
		"",
	].join("\n\n");
}

describe("new provider discovery", () => {
	for (const provider of providers) {
		test(`${provider.ref} asks ${provider.baseSuffix}/models with its key`, async () => {
			const requests: Array<{ path: string; auth: string | null }> = [];
			const base = resolveModel(provider.ref);
			if (!base) throw new Error(`expected ${provider.ref} to resolve`);
			const server = Bun.serve({
				port: 0,
				fetch: (request) => {
					const url = new URL(request.url);
					requests.push({ path: url.pathname, auth: request.headers.get("authorization") });
					return Response.json({ data: [{ id: base.id }, { id: "unlisted-extra" }] });
				},
			});
			try {
				setEnv(provider.keyEnv, provider.key);
				const model = { ...base, baseUrl: `${server.url.origin}${provider.baseSuffix}` };
				const refresh = await refreshModelCatalog({ models: [model] });
				expect(requests).toEqual([{ path: `${provider.baseSuffix}/models`, auth: `Bearer ${provider.key}` }]);
				expect(refresh?.checked).toContain(base.provider);
				expect(refresh?.dropped).not.toContain(`${base.provider}/${base.id}`);
			} finally {
				server.stop(true);
				clearDiscovery();
			}
		});
	}
});

describe("new provider wire", () => {
	for (const provider of providers) {
		test(`${provider.ref} reaches ${provider.path} with tools and key`, async () => {
			const requests: Array<{ path: string; auth: string | null; body: any }> = [];
			const server = Bun.serve({
				port: 0,
				fetch: async (request) => {
					const url = new URL(request.url);
					const body = await request.json();
					requests.push({ path: url.pathname, auth: request.headers.get("authorization"), body });
					return new Response(sseBody(), {
						headers: { "content-type": "text/event-stream" },
					});
				},
			});
			try {
				const base = resolveModel(provider.ref);
				if (!base) throw new Error(`expected ${provider.ref} to resolve`);
				setEnv(provider.keyEnv, provider.key);
				const model = { ...base, baseUrl: `${server.url.origin}${provider.baseSuffix}` };
				const events: any[] = [];
				for await (const event of createOpenAIStreamFn()(model, CONTEXT)) events.push(event);

				expect(requests).toHaveLength(1);
				expect(requests[0]?.path).toBe(provider.path);
				expect(requests[0]?.auth).toBe(`Bearer ${provider.key}`);
				expect(requests[0]?.body.model).toBe(base.id);
				expect(requests[0]?.body.tools?.[0]?.function?.name).toBe("record_step");
				expect(requests[0]?.body.tool_choice).toBe("auto");
				expect(requests[0]?.body.reasoning_effort).toBeUndefined();
				expect(events.some((event) => event.type === "toolcall_start")).toBe(true);
				expect(events.find((event) => event.type === "done")?.message.stopReason).toBe("toolUse");
			} finally {
				server.stop(true);
			}
		});
	}
});
