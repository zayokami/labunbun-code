/**
 * The web tools must stop when the run is cancelled: a request that keeps
 * waiting out its own 30s timeout is indistinguishable from an app that
 * ignores Esc. WebFetch's transport and WebSearch's `fetch` are stubbed — no
 * network is contacted.
 */
import { describe, expect, test } from "bun:test";
import { createWebFetchTool, createWebSearchTool, type WebFetchTransport } from "../src/web.ts";
import { readCapped } from "../src/web-common.ts";

/** A transport that behaves like a real hop: rejects as soon as its signal aborts. */
function stallingTransport() {
	const state = { calls: 0 };
	const transport: WebFetchTransport = (_url, _init, _addresses, signal) => {
		state.calls++;
		return new Promise((_resolve, reject) => {
			const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
			if (signal?.aborted) {
				fail();
				return;
			}
			signal?.addEventListener("abort", fail, { once: true });
		});
	};
	return { state, transport };
}

/** A fetch that behaves like the real one: rejects as soon as its signal aborts. */
function stallingFetch() {
	const original = globalThis.fetch;
	const state = { calls: 0 };
	globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
		state.calls++;
		return new Promise((_resolve, reject) => {
			const signal = init?.signal ?? undefined;
			const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
			if (signal?.aborted) {
				fail();
				return;
			}
			signal?.addEventListener("abort", fail, { once: true });
		});
	}) as typeof fetch;
	return {
		state,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

const ctx = (signal: AbortSignal) => ({
	callId: "t1",
	signal,
	cwd: process.cwd(),
	sandbox: "workspace-write" as const,
	network: { access: "enabled" as const, domains: [] },
	onUpdate: () => {},
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("web tools honour the run's abort signal", () => {
	test("WebFetch stops on abort instead of waiting out its timeout", async () => {
		// Literal public address: the guard would resolve hostnames over DNS, and
		// nothing here is actually dialed — the transport is stubbed.
		const stub = stallingTransport();
		const controller = new AbortController();
		const started = Date.now();
		const pending = createWebFetchTool({ transport: stub.transport }).call(
			{ url: "http://1.1.1.1/" },
			ctx(controller.signal),
		);
		await delay(50);
		expect(stub.state.calls).toBe(1);

		controller.abort();
		const result = await pending;

		expect(Date.now() - started).toBeLessThan(5_000);
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toBe("Tool execution aborted");
	}, 15_000);

	test("WebSearch stops on abort instead of waiting out its timeout", async () => {
		const stub = stallingFetch();
		try {
			const controller = new AbortController();
			const started = Date.now();
			const pending = createWebSearchTool().call({ query: "labunbun" }, ctx(controller.signal));
			await delay(50);
			expect(stub.state.calls).toBe(1);

			controller.abort();
			const result = await pending;

			expect(Date.now() - started).toBeLessThan(5_000);
			expect(result.isError).toBe(true);
			expect((result.content[0] as { text: string }).text).toBe("Tool execution aborted");
		} finally {
			stub.restore();
		}
	}, 15_000);

	test("a response body that stalls after headers times out instead of hanging", async () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("partial"));
				// Never closes: the server answered headers and then stalled.
			},
		});
		const response = new Response(body);
		const started = Date.now();
		await expect(readCapped(response, 1024, { timeoutMs: 50 })).rejects.toThrow(/timed out/i);
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});
