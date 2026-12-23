/**
 * `/model`'s picker, and the one thing it asks the providers before it opens.
 *
 * The registry's own tests pin what a listing does to the table. This one is
 * about the picker's timing: an enumeration of "what the API serves" is only
 * true as of the last time anyone asked, and startup is a long time ago for a
 * key that arrived in another shell or a model a provider added this morning.
 * The refresh is injected rather than stubbed at the module boundary because
 * nothing here may reach a network: the property under test is that the hook is
 * awaited *before* the list is built, which a probe running after the fact
 * could not show.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatalogRefresh, clearDiscovery, type Model, resolveModel, setProviderCatalogue } from "@labunbun/ai";
import { createStore, initialUiState, type UiState } from "@labunbun/tui";
import { type AppCommandContext, handleAppCommand } from "../src/interactive.ts";
import { BACK_TO_PROVIDERS_LABEL, PROVIDER_PICKER_TITLE } from "../src/model-picker.ts";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One scripted picker answer: a plain index, null for cancel, or a function of the listing. */
type Answer = number | null | ((listing: Listing) => number | null);

/** What the picker was handed, and what the command put in the transcript. */
interface Listing {
	title: string;
	items: Array<{ label: string; description?: string }>;
	options?: { initialIndex?: number };
}

function makeCtx(refreshCatalog?: () => Promise<CatalogRefresh | undefined>) {
	const home = mkdtempSync(join(tmpdir(), "lbb-model-command-"));
	const store = createStore<UiState>({ ...initialUiState(false) });
	const listings: Listing[] = [];
	const answers: Answer[] = [];
	const switched: string[] = [];
	let currentModel: Model | undefined;
	let asked = 0;

	const ctx = {
		getSession: () => (currentModel === undefined ? null : { model: currentModel }),
		handle: {
			store,
			pickFromList: (title: string, items: Listing["items"], options?: Listing["options"]) => {
				const listing: Listing = { title, items, options };
				listings.push(listing);
				const next = answers.shift();
				const answer = typeof next === "function" ? next(listing) : next;
				return Promise.resolve(answer === undefined ? null : answer);
			},
		},
		home,
		cwd: home,
		settings: {},
		refreshCatalog: refreshCatalog
			? () => {
					asked++;
					return refreshCatalog();
				}
			: undefined,
		costTracker: {
			state: { totalCostUSD: 0, totalDurationMs: 0, modelsUsage: {} },
			sessionState: { totalCostUSD: 0, totalDurationMs: 0, modelsUsage: {} },
		},
		baseRules: [],
		sessionRules: [],
		commands: [],
		switchModel: (ref: string) => {
			switched.push(ref);
		},
	} as unknown as AppCommandContext;

	return {
		ctx,
		store,
		asked: () => asked,
		switched: () => switched,
		setCurrentModel: (model: Model | undefined) => {
			currentModel = model;
		},
		/** Queue answers for the pickers the command is about to open. */
		answer: (...values: Answer[]) => {
			answers.push(...values);
		},
		clean: () => {
			clearDiscovery();
			rmSync(home, { recursive: true, force: true });
		},
		/** Wait for the picker, which the command opens behind a promise. */
		async listing(index = 0): Promise<Listing> {
			for (let waited = 0; waited < 2000; waited += 10) {
				const found = listings[index];
				if (found) return found;
				await delay(10);
			}
			throw new Error(`the picker never opened (${index + 1})`);
		},
		info: () =>
			store
				.get()
				.entries.filter((e) => e.kind === "info")
				.map((e) => (e as { text: string }).text)
				.join("\n"),
	};
}

/** The wire reference each row names, in the order the picker was handed them. */
const refs = (listing: Listing): string[] =>
	listing.items.map((item) => item.description?.split(" · ")[0] ?? "").filter(Boolean);

/** The vendor label of a provider row without the active/selection marker. */
const providerName = (label: string): string => label.replace(/^[* ]+/, "").trim();

/** A scripted answer that picks the provider row with this label. */
const pickProvider =
	(label: string) =>
	(listing: Listing): number | null => {
		const index = listing.items.findIndex((item) => providerName(item.label) === label);
		return index >= 0 ? index : null;
	};

describe("/model with no argument", () => {
	test("asks the providers, then lists only what came back", async () => {
		const h = makeCtx(async () => {
			// A complete listing is what lets the table hide the rows it did not
			// name. The provider answering with one model is the whole feature.
			setProviderCatalogue("openai", [{ id: "gpt-6.1-sol" }], { complete: true });
			return { checked: ["openai"], dropped: ["openai/gpt-6.1-terra"], added: [] };
		});
		try {
			h.answer(pickProvider("OpenAI"), null);
			handleAppCommand("/model", h.ctx);
			const providers = await h.listing(0);
			const listing = await h.listing(1);

			// Asked exactly once, and asked before anything was offered: the rows
			// below cannot come from the table startup left behind.
			expect(h.asked()).toBe(1);
			expect(providers.title).toBe(PROVIDER_PICKER_TITLE);
			const openai = providers.items.find((item) => providerName(item.label) === "OpenAI");
			expect(openai?.description).toBe("1 model");
			expect(listing.title).toBe("Switch model — OpenAI");
			expect(refs(listing)).toContain("openai/gpt-6.1-sol");
			expect(refs(listing)).not.toContain("openai/gpt-6.1-terra");

			// And the row that went away is named rather than left as a mystery.
			expect(h.info()).toContain("openai/gpt-6.1-terra not listed by the provider any more");
		} finally {
			h.clean();
		}
	});

	test("a listing that did not move says nothing on the next opening", async () => {
		// `setProviderCatalogue` reports the same dropped ids on every refresh
		// that hides a built-in row, not only on the one that first hid it. A
		// notice printed on every opening would be yesterday's news read out
		// each time the picker is opened, which trains the user to ignore it.
		const h = makeCtx(async () => {
			setProviderCatalogue("openai", [{ id: "gpt-6.1-sol" }], { complete: true });
			return { checked: ["openai"], dropped: ["openai/gpt-6.1-terra"], added: [] };
		});
		try {
			handleAppCommand("/model", h.ctx);
			await h.listing(0);
			expect(h.info()).toContain("not listed by the provider any more");

			handleAppCommand("/model", h.ctx);
			await h.listing(1);
			// One sentence, from the opening that changed the list.
			expect(h.info().match(/not listed by the provider any more/g) ?? []).toHaveLength(1);
		} finally {
			h.clean();
		}
	});

	test("with no hook there is nothing to ask, and the table is what is offered", async () => {
		// A hand-built context — a test, an embedder — has no providers behind
		// it. It still gets a picker: an absent hook is "do not ask", not "do
		// not switch".
		const h = makeCtx();
		try {
			h.answer(pickProvider("OpenAI"), null);
			handleAppCommand("/model", h.ctx);
			await h.listing(0);
			const listing = await h.listing(1);
			expect(h.asked()).toBe(0);
			expect(refs(listing)).toContain("openai/gpt-6.1-sol");
			expect(refs(listing)).toContain("openai/gpt-6.1-terra");
		} finally {
			h.clean();
		}
	});

	test("a refresh that throws still leaves a usable picker", async () => {
		// Discovery promises never to throw, but this path awaits it directly —
		// and a rejected refresh taking the picker down would be the one failure
		// mode the user cannot work around.
		const h = makeCtx(async () => {
			throw new Error("probe exploded");
		});
		try {
			h.answer(pickProvider("OpenAI"), null);
			handleAppCommand("/model", h.ctx);
			await h.listing(0);
			const listing = await h.listing(1);
			expect(refs(listing)).toContain("openai/gpt-6.1-sol");
		} finally {
			h.clean();
		}
	});

	test("groups the first dialog by vendor, with readable labels and counts", async () => {
		const h = makeCtx();
		try {
			handleAppCommand("/model", h.ctx);
			const providers = await h.listing(0);
			expect(providers.title).toBe(PROVIDER_PICKER_TITLE);
			const labels = providers.items.map((item) => providerName(item.label));
			// Anthropic and OpenAI lead, the rest follow by readable vendor label.
			expect(labels[0]).toBe("Anthropic (Claude)");
			expect(labels[1]).toBe("OpenAI");
			expect(labels).toContain("DeepSeek");
			expect(labels).toContain("MiniMax");
			expect(labels).toContain("OpenCode Zen");
			const anthropic = providers.items.find((item) => providerName(item.label) === "Anthropic (Claude)");
			expect(anthropic?.description).toMatch(/^\d+ models$/);
			// Every provider label is the readable one from the config hub, not the raw id.
			expect(labels).not.toContain("anthropic");
			expect(labels).not.toContain("opencode-zen");
		} finally {
			h.clean();
		}
	});

	test("opens on the current provider and model, and switches to the chosen model", async () => {
		const h = makeCtx();
		const current = resolveModel("openai/gpt-6.1-terra");
		expect(current).toBeDefined();
		h.setCurrentModel(current);
		try {
			h.answer(
				(listing) => listing.items.findIndex((item) => item.label.startsWith("* ")),
				(listing) => {
					const active = listing.items.findIndex((item) => item.label.startsWith("* "));
					return active <= 0 ? 1 : 0;
				},
			);
			handleAppCommand("/model", h.ctx);
			const providers = await h.listing(0);
			const openaiIndex = providers.items.findIndex((item) => providerName(item.label) === "OpenAI");
			expect(providers.options?.initialIndex).toBe(openaiIndex);
			expect(providers.items[openaiIndex]?.label.startsWith("* ")).toBe(true);
			expect(providers.items[openaiIndex]?.description).toContain("current:");
			const models = await h.listing(1);
			expect(models.title).toBe("Switch model — OpenAI");
			const activeModel = models.items.findIndex((item) => item.label.startsWith("* "));
			expect(activeModel).toBeGreaterThanOrEqual(0);
			const chosenIndex = activeModel <= 0 ? 1 : 0;
			const chosenRef = models.items[chosenIndex]?.description?.split(" · ")[0];
			if (chosenRef === undefined) throw new Error("the chosen row carried no model reference");
			expect(h.switched()).toEqual([chosenRef]);
		} finally {
			h.clean();
		}
	});

	test("Esc in the model list and the Back row both return to the provider list", async () => {
		const h = makeCtx();
		try {
			h.answer(
				pickProvider("OpenAI"),
				null,
				pickProvider("OpenAI"),
				(listing) => listing.items.findIndex((item) => item.label === BACK_TO_PROVIDERS_LABEL),
				null,
			);
			handleAppCommand("/model", h.ctx);
			const p0 = await h.listing(0);
			const m0 = await h.listing(1);
			const p1 = await h.listing(2);
			expect(p0.title).toBe(PROVIDER_PICKER_TITLE);
			expect(m0.title).toBe("Switch model — OpenAI");
			expect(p1.title).toBe(PROVIDER_PICKER_TITLE);
			expect(p1.options?.initialIndex).toBe(p0.items.findIndex((item) => providerName(item.label) === "OpenAI"));
			await h.listing(3);
			const p2 = await h.listing(4);
			expect(p2.title).toBe(PROVIDER_PICKER_TITLE);
			expect(h.switched()).toEqual([]);
		} finally {
			h.clean();
		}
	});
});

describe("/model with a reference", () => {
	test("switches directly, without asking anyone", async () => {
		const h = makeCtx(async () => {
			throw new Error("the picker's refresh must not run");
		});
		try {
			// The argument path resolves a reference; there is no enumeration to
			// make current, so a probe here would be a request with no reader.
			handleAppCommand("/model openai/gpt-6.1-sol", h.ctx);
			await delay(50);
			expect(h.asked()).toBe(0);
		} finally {
			h.clean();
		}
	});
});

describe("the reference the picker hands back", () => {
	test("resolves to the row the listing named", () => {
		// The rows the test above asserts on must be real, not invented strings:
		// a picker whose ids resolve to nothing would be offering a dead name.
		expect(resolveModel("openai/gpt-6.1-sol")).toBeDefined();
		expect(resolveModel("openai/gpt-6.1-terra")).toBeDefined();
	});
});
