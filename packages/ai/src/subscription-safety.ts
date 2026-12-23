/**
 * Account-protection guardrails for the three subscription wires.
 *
 * A subscription is one person's account, not an API key with a higher quota:
 * bursts of concurrent requests, tight retry loops and ignored `Retry-After`
 * headers look like automated abuse and are what provider risk systems act on.
 * These helpers keep the traffic conservative without changing what the
 * requests contain — one in-flight request per subscription at a time, a
 * short cool-down after a rate-limit response, and a smaller retry ladder
 * than the generic one.
 *
 * Nothing here attempts to conceal the client or evade provider controls;
 * the adapters keep speaking each wire's documented shape while taking fewer
 * and more deliberate steps.
 */

import type { Model } from "./types.ts";

/** Retry attempts for a subscription model, including the first request. */
export const SUBSCRIPTION_MAX_ATTEMPTS = 3;

/** First backoff step for a subscription request (twice the generic default). */
export const SUBSCRIPTION_BASE_DELAY_MS = 2_000;

/** Cool-down after a 429 with no `Retry-After` header. */
export const SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS = 30_000;

/** Cool-down after a 529 with no `Retry-After` header. */
export const SUBSCRIPTION_OVERLOAD_COOLDOWN_MS = 5_000;

/** Cool-down ceiling, however large a `Retry-After` value the server sent. */
export const SUBSCRIPTION_MAX_COOLDOWN_MS = 300_000;

/**
 * Whether a model rides one of the subscription wires whose traffic needs the
 * conservative policy. First-party Anthropic rows are included even when an
 * API key is in use: the adapter cannot know here whether a stored sign-in is
 * active, and the quieter policy is harmless on the API too.
 */
export function isSubscriptionModel(model: Model): boolean {
	if (model.api === "chatgpt-responses" || model.api === "gemini-code-assist") return true;
	return model.api === "anthropic-messages" && model.provider === "anthropic";
}

/** One header off an error or a Headers bag, case-insensitively. */
function headerValue(headers: unknown, name: string): string | null {
	if (!headers || typeof headers !== "object") return null;
	if (headers instanceof Headers) return headers.get(name);
	const record = headers as Record<string, string | undefined>;
	const titleCase = name
		.split("-")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join("-");
	return record[name] ?? record[titleCase] ?? null;
}

/** The wait a `Retry-After` header asks for, in milliseconds, or null. */
export function retryAfterMsFromHeaders(headers: unknown): number | null {
	const ms = headerValue(headers, "retry-after-ms");
	if (ms) {
		const value = Number(ms);
		if (Number.isFinite(value)) return Math.max(0, value);
	}
	const value = headerValue(headers, "retry-after");
	// Empty counts as absent: `Number("")` is 0, and a header that says nothing
	// must not be read as "retry immediately".
	if (!value) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(value);
	if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
	return null;
}

/** The same wait read off whichever shape an SDK error carries its headers in. */
export function retryAfterMsOf(error: unknown): number | null {
	if (error === null || typeof error !== "object") return null;
	const direct = retryAfterMsFromHeaders((error as { headers?: unknown }).headers);
	if (direct !== null) return direct;
	const response = (error as { response?: { headers?: unknown } }).response;
	return retryAfterMsFromHeaders(response?.headers);
}

export interface SubscriptionGateOptions {
	/** Injectable clock, for tests. */
	now?: () => number;
	/** Injectable wait, for tests. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortErrorOf(signal: AbortSignal): unknown {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

async function waitAbortable(work: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) return work;
	if (signal.aborted) throw abortErrorOf(signal);
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				onAbort = () => reject(abortErrorOf(signal));
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

/**
 * A per-subscription serial queue with a shared rate-limit cool-down.
 *
 * One request is in flight per key at a time. After a 429 (or 529) the key's
 * cool-down runs before the next queued request is sent, so a second caller —
 * another subagent, a band member, a retrying turn — waits its turn instead of
 * adding another hit while the provider is already refusing traffic.
 */
export class SubscriptionGate {
	private readonly now: () => number;
	private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	private readonly locks = new Map<string, Promise<void>>();
	private readonly cooldownUntil = new Map<string, number>();

	constructor(options: SubscriptionGateOptions = {}) {
		this.now = options.now ?? Date.now;
		this.sleep =
			options.sleep ??
			((ms, signal) =>
				new Promise<void>((resolve, reject) => {
					if (signal?.aborted) {
						reject(abortErrorOf(signal));
						return;
					}
					const timer = setTimeout(() => {
						signal?.removeEventListener("abort", onAbort);
						resolve();
					}, ms);
					const onAbort = () => {
						clearTimeout(timer);
						reject(abortErrorOf(signal as AbortSignal));
					};
					signal?.addEventListener("abort", onAbort, { once: true });
				}));
	}

	/** How long this key is still cooling down, in milliseconds. */
	cooldownRemaining(key: string): number {
		const until = this.cooldownUntil.get(key);
		if (until === undefined) return 0;
		const remaining = until - this.now();
		if (remaining <= 0) {
			this.cooldownUntil.delete(key);
			return 0;
		}
		return remaining;
	}

	/**
	 * Wait for the key's turn and return the release function. Release in a
	 * `finally` — a slot leaked on an error would stall every later request.
	 */
	async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
		const previous = this.locks.get(key) ?? Promise.resolve();
		let unlock!: () => void;
		const mine = new Promise<void>((resolve) => {
			unlock = resolve;
		});
		const tail = previous.then(() => mine);
		this.locks.set(key, tail);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			unlock();
			if (this.locks.get(key) === tail) this.locks.delete(key);
		};
		try {
			await waitAbortable(previous, signal);
			const cooldown = this.cooldownRemaining(key);
			if (cooldown > 0) await this.sleep(cooldown, signal);
		} catch (error) {
			// An aborted waiter never entered the critical section, but later
			// callers still have to wait behind the request it was queued behind.
			// Point the map back at the predecessor instead of resolving the tail
			// early, or a third caller would run concurrently with the holder.
			if (this.locks.get(key) === tail) this.locks.set(key, previous);
			release();
			throw error;
		}
		return release;
	}

	/**
	 * Record a rate-limit or overload response so the next request waits. Other
	 * statuses are ignored: an auth refusal fails fast on its own and must not
	 * hold every queued request for minutes.
	 */
	noteFailure(key: string, status: number | null, retryAfterMs: number | null): void {
		if (status !== 429 && status !== 529) return;
		const fallback = status === 429 ? SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS : SUBSCRIPTION_OVERLOAD_COOLDOWN_MS;
		const wait = Math.max(0, Math.min(retryAfterMs ?? fallback, SUBSCRIPTION_MAX_COOLDOWN_MS));
		if (wait === 0) return;
		const until = this.now() + wait;
		const previous = this.cooldownUntil.get(key) ?? 0;
		if (until > previous) this.cooldownUntil.set(key, until);
	}

	/** Clear queues and cool-downs; for tests that share a gate. */
	reset(): void {
		this.locks.clear();
		this.cooldownUntil.clear();
	}
}
