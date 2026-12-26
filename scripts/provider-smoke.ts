#!/usr/bin/env bun
/**
 * Live interface check for the new OpenAI-compatible providers.
 *
 * Usage:
 *   bun run scripts/provider-smoke.ts
 *   bun run scripts/provider-smoke.ts alibaba/qwen3.8-max volcengine/doubao-seed-2-2-turbo-261215
 *
 * For each representative model this asks the provider's `/models` listing
 * through the same discovery probe the app uses, then streams one prompt with
 * one tool definition. It prints only structural results and usage figures —
 * never a key. Providers without a key are reported as skipped; a keyed
 * provider fails on an auth/network/stream error or an empty answer.
 */
import {
	createDefaultStreamFn,
	missingApiKey,
	refreshModelCatalog,
	resolveModel,
	userMessage,
} from "../packages/ai/src/index.ts";
import { apiKeyEnvNames } from "../packages/ai/src/model.ts";

const DEFAULT_REFS = [
	"alibaba/qwen3.8-max",
	"volcengine/doubao-seed-2-2-turbo-261215",
	"siliconflow/deepseek-ai/DeepSeek-V4-Pro",
];

const refs = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const targets = refs.length > 0 ? refs : DEFAULT_REFS;
const tools = [
	{
		name: "record_step",
		description: "Record one numbered step and return its acknowledgement.",
		parameters: {
			type: "object" as const,
			properties: { step: { type: "number" } },
			required: ["step"],
		},
	},
];

type Outcome = "ok" | "warn" | "fail" | "skip";
const outcomes: Array<{ ref: string; outcome: Outcome; detail: string }> = [];

function report(ref: string, outcome: Outcome, detail: string): void {
	outcomes.push({ ref, outcome, detail });
	console.log(`[${outcome}] ${ref}: ${detail}`);
}

for (const reference of targets) {
	const model = resolveModel(reference);
	if (!model) {
		report(reference, "fail", "unknown model reference");
		continue;
	}
	const missing = missingApiKey(model);
	if (missing) {
		report(reference, "skip", `missing ${apiKeyEnvNames(model).join(" or ")}`);
		continue;
	}
	try {
		const refresh = await refreshModelCatalog({ models: [model] });
		const checked = refresh?.checked.includes(model.provider) === true;
		if (checked) {
			const dropped = refresh?.dropped ?? [];
			const added = refresh?.added ?? [];
			report(
				reference,
				"ok",
				`models listing answered (${added.length} new, ${dropped.length} dropped${
					dropped.includes(model.id) ? "; configured id is not listed" : ""
				})`,
			);
		} else {
			report(reference, "warn", "models listing did not answer; streaming check follows");
		}

		const stream = createDefaultStreamFn();
		let text = "";
		let thinking = 0;
		let toolCalls = 0;
		let done:
			| {
					stopReason: string;
					usage: { promptTotal?: number; input: number; output: number; cacheRead: number; cacheWrite: number };
			  }
			| undefined;
		for await (const event of stream(model, {
			systemPrompt: "You are a terse assistant.",
			messages: [userMessage("Call record_step once with step 7, then reply with exactly: provider ok")],
			tools,
		})) {
			if (event.type === "text_delta") text += event.delta;
			else if (event.type === "thinking_delta") thinking += event.delta.length;
			else if (event.type === "toolcall_start") toolCalls++;
			else if (event.type === "error") throw new Error(event.message.errorMessage || "stream error");
			else if (event.type === "done") done = event.message;
		}
		if (!done) throw new Error("stream ended without a done event");
		if (done.stopReason === "error" || done.stopReason === "aborted")
			throw new Error(`stream ended with ${done.stopReason}`);
		if (text.trim() === "" && toolCalls === 0) throw new Error("stream produced neither text nor a tool call");
		const usage = done.usage;
		report(
			reference,
			toolCalls > 0 ? "ok" : "warn",
			`stream stop=${done.stopReason} text=${JSON.stringify(text.trim().slice(0, 80))} ` +
				`tools=${toolCalls} thinkingChars=${thinking} ` +
				`usage=${JSON.stringify({
					promptTotal: usage.promptTotal,
					input: usage.input,
					output: usage.output,
					cacheRead: usage.cacheRead,
					cacheWrite: usage.cacheWrite,
				})}${toolCalls > 0 ? "" : " (no tool call observed)"}`,
		);
	} catch (error) {
		report(reference, "fail", error instanceof Error ? error.message : String(error));
	}
}

const failed = outcomes.filter((item) => item.outcome === "fail").length;
const skipped = outcomes.filter((item) => item.outcome === "skip").length;
const warned = outcomes.filter((item) => item.outcome === "warn").length;
console.log(
	`\n${outcomes.length - failed - skipped - warned} ok · ${warned} warn · ${skipped} skipped · ${failed} failed`,
);
if (failed > 0) process.exit(1);
