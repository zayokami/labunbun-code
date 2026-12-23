import { describe, expect, test } from "bun:test";
import { FAUX_MODEL } from "../src/providers/faux.ts";
import { withRetry } from "../src/retry.ts";
import {
	isSubscriptionModel,
	retryAfterMsFromHeaders,
	retryAfterMsOf,
	SUBSCRIPTION_BASE_DELAY_MS,
	SUBSCRIPTION_MAX_ATTEMPTS,
	SUBSCRIPTION_MAX_COOLDOWN_MS,
	SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS,
	SubscriptionGate,
} from "../src/subscription-safety.ts";
import type { AssistantMessageEvent, Model, StreamFn } from "../src/types.ts";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const subscriptionModels = {
	claude: { ...FAUX_MODEL, provider: "anthropic", id: "claude-sonnet-5", apiKeyEnv: "ANTHROPIC_API_KEY" } as Model,
	chatgpt: {
		...FAUX_MODEL,
		provider: "chatgpt",
		id: "gpt-6-astra",
		api: "chatgpt-responses",
		apiKeyEnv: undefined,
	} as Model,
	gemini: {
		...FAUX_MODEL,
		provider: "gemini",
		id: "gemini-3.1-pro-preview",
		api: "gemini-code-assist",
		apiKeyEnv: undefined,
	} as Model,
};

function collecting(fn: StreamFn, model: Model): Promise<AssistantMessageEvent[]> {
	return (async () => {
		const events: AssistantMessageEvent[] = [];
		for await (const event of fn(model, { systemPrompt: "", messages: [] })) events.push(event);
		return events;
	})();
}

describe("subscription model detection", () => {
	test("covers the three subscription wires and not other providers", () => {
		expect(isSubscriptionModel(subscriptionModels.claude)).toBe(true);
		expect(isSubscriptionModel(subscriptionModels.chatgpt)).toBe(true);
		expect(isSubscriptionModel(subscriptionModels.gemini)).toBe(true);
		expect(isSubscriptionModel(FAUX_MODEL)).toBe(false);
		// A reseller speaking the Anthropic wire is not the first-party account.
		expect(isSubscriptionModel({ ...subscriptionModels.claude, provider: "opencode-zen" })).toBe(false);
		expect(isSubscriptionModel({ ...FAUX_MODEL, provider: "openai", api: "openai-completions" })).toBe(false);
	});
});

describe("Retry-After parsing", () => {
	test("reads seconds, milliseconds and empty headers", () => {
		expect(retryAfterMsFromHeaders({ "retry-after": "2" })).toBe(2000);
		expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "3" }))).toBe(3000);
		expect(retryAfterMsFromHeaders({ "retry-after-ms": "250" })).toBe(250);
		expect(retryAfterMsFromHeaders({ "retry-after": "" })).toBeNull();
		expect(retryAfterMsFromHeaders({ "retry-after": "-3" })).toBe(0);
	});

	test("reads headers off either an error or its response", () => {
		expect(retryAfterMsOf(Object.assign(new Error("rl"), { headers: { "retry-after": "4" } }))).toBe(4000);
		expect(
			retryAfterMsOf(Object.assign(new Error("rl"), { response: { headers: new Headers({ "retry-after": "5" }) } })),
		).toBe(5000);
		expect(retryAfterMsOf(new Error("no headers"))).toBeNull();
	});
});

describe("SubscriptionGate", () => {
	test("runs one request at a time per key", async () => {
		const gate = new SubscriptionGate();
		const events: string[] = [];
		const first = await gate.acquire("claude");
		let secondAcquired = false;
		const secondPromise = gate.acquire("claude").then((release) => {
			secondAcquired = true;
			events.push("second");
			release();
		});
		await delay(5);
		expect(secondAcquired).toBe(false);
		events.push("first-done");
		first();
		await secondPromise;
		expect(secondAcquired).toBe(true);
		expect(events).toEqual(["first-done", "second"]);
	});

	test("different keys do not block each other", async () => {
		const gate = new SubscriptionGate();
		const releaseClaude = await gate.acquire("claude");
		let chatgpt = false;
		const releaseChatgpt = await Promise.race([
			gate.acquire("chatgpt").then((release) => {
				chatgpt = true;
				return release;
			}),
			delay(20).then(() => undefined),
		]);
		expect(chatgpt).toBe(true);
		releaseChatgpt?.();
		releaseClaude();
	});

	test("a 429 cool-down waits the Retry-After or the default before the next slot", async () => {
		let now = 1_000_000;
		const sleeps: number[] = [];
		const gate = new SubscriptionGate({
			now: () => now,
			sleep: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
		});
		gate.noteFailure("chatgpt", 429, 5_000);
		expect(gate.cooldownRemaining("chatgpt")).toBe(5_000);
		const release = await gate.acquire("chatgpt");
		expect(sleeps).toEqual([5_000]);
		release();

		gate.noteFailure("gemini", 429, null);
		expect(gate.cooldownRemaining("gemini")).toBe(SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS);
		gate.noteFailure("gemini", 429, 99_000_000);
		expect(gate.cooldownRemaining("gemini")).toBe(SUBSCRIPTION_MAX_COOLDOWN_MS);
	});

	test("non-rate-limit failures do not hold the queue", () => {
		const gate = new SubscriptionGate({ now: () => 10_000 });
		gate.noteFailure("claude", 401, 60_000);
		gate.noteFailure("claude", 403, 60_000);
		expect(gate.cooldownRemaining("claude")).toBe(0);
	});

	test("a waiter that aborts behind a holder does not let a third caller run concurrently", async () => {
		const gate = new SubscriptionGate({ now: () => 0 });
		const first = await gate.acquire("claude");
		const controller = new AbortController();
		const middle = gate.acquire("claude", controller.signal).catch(() => "aborted");
		controller.abort();
		await middle;
		let thirdAcquired = false;
		const third = gate.acquire("claude").then((release) => {
			thirdAcquired = true;
			return release;
		});
		await delay(10);
		// The third caller must still be queued behind the first holder.
		expect(thirdAcquired).toBe(false);
		first();
		const releaseThird = await third;
		expect(thirdAcquired).toBe(true);
		releaseThird();
	});

	test("an aborted waiter releases its place in the queue", async () => {
		const gate = new SubscriptionGate({ now: () => 0 });
		const release = await gate.acquire("claude");
		const controller = new AbortController();
		const waiting = gate.acquire("claude", controller.signal);
		controller.abort();
		await expect(waiting).rejects.toThrow();
		release();
		// A fresh waiter still gets its turn rather than hanging behind the aborted one.
		const next = gate.acquire("claude");
		const got = await Promise.race([next.then(() => true), delay(20).then(() => false)]);
		expect(got).toBe(true);
	});
});

describe("withRetry for subscriptions", () => {
	test("caps a rate-limited subscription at three attempts with a gentler default delay", async () => {
		let calls = 0;
		const delays: number[] = [];
		const failing: StreamFn = async function* () {
			calls++;
			yield* [] as AssistantMessageEvent[];
			throw Object.assign(new Error("slow down"), { status: 429 });
		};
		const wrapped = withRetry(failing, {
			sleep: async (ms) => {
				delays.push(ms);
			},
			random: () => 0.5,
		});
		const events = await collecting(wrapped, subscriptionModels.claude);
		expect(calls).toBe(SUBSCRIPTION_MAX_ATTEMPTS);
		expect(delays).toEqual([SUBSCRIPTION_BASE_DELAY_MS * 0.75, SUBSCRIPTION_BASE_DELAY_MS * 1.5]);
		const last = events.at(-1);
		expect(last?.type).toBe("error");
		expect(last?.type === "error" && last.message.errorKind).toBe("rate_limit");
	});

	test("honors a Retry-After header within the ceiling", async () => {
		const delays: number[] = [];
		const failing: StreamFn = async function* () {
			yield* [] as AssistantMessageEvent[];
			throw Object.assign(new Error("slow down"), { status: 429, headers: { "retry-after": "4" } });
		};
		await collecting(
			withRetry(failing, {
				sleep: async (ms) => {
					delays.push(ms);
				},
			}),
			subscriptionModels.chatgpt,
		);
		expect(delays).toEqual([4000, 4000]);
	});

	test("stops at once when the server asks for longer than the retry ceiling", async () => {
		let calls = 0;
		let slept = 0;
		const failing: StreamFn = async function* () {
			calls++;
			yield* [] as AssistantMessageEvent[];
			throw Object.assign(new Error("slow down"), { status: 429, headers: { "retry-after": "600" } });
		};
		const events = await collecting(
			withRetry(failing, {
				sleep: async (ms) => {
					slept += ms;
				},
			}),
			subscriptionModels.gemini,
		);
		expect(calls).toBe(1);
		expect(slept).toBe(0);
		const last = events.at(-1);
		expect(last?.type).toBe("error");
		if (last?.type === "error") {
			expect(last.message.errorKind).toBe("rate_limit");
			expect(last.message.errorMessage).toContain("server asked to wait 600s");
		}
	});

	test("leaves non-subscription models on the full ladder", async () => {
		let calls = 0;
		const failing: StreamFn = async function* () {
			calls++;
			yield* [] as AssistantMessageEvent[];
			throw Object.assign(new Error("slow down"), { status: 429 });
		};
		await collecting(
			withRetry(failing, {
				baseDelayMs: 1,
				maxAttempts: 4,
				sleep: async () => {},
			}),
			FAUX_MODEL,
		);
		expect(calls).toBe(4);
	});
});
