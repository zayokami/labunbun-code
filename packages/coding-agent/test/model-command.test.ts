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
 *
 * `/model` opens directly on the current provider's models; the provider step
 * is gone. Switching API providers remains explicit with `/model provider/id`.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatalogRefresh, clearDiscovery, type Model, resolveModel, setProviderCatalogue } from "@labunbun/ai";
import { createStore, initialUiState, type UiState } from "@labunbun/tui";
import { type AppCommandContext, handleAppCommand } from "../src/interactive.ts";
import { offeredModels } from "../src/model-offer.ts";
import { currentProviderGroup, groupModelsByProvider } from "../src/model-picker.ts";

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
		listings: () => listings,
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

/** A current OpenAI model, so `/model` has a provider to list. */
const openaiCurrent = (): Model => {
	const model = resolveModel("openai/gpt-6.1-terra");
	if (model === undefined) throw new Error("openai/gpt-6.1-terra is not in the catalog");
	return model;
};

describe("/model with no argument", () => {
	test("asks the providers, then lists only the current provider's models", async () => {
		const h = makeCtx(async () => {
			// A complete listing is what lets the table hide the rows it did not
			// name. The provider answering with one model is the whole feature.
			setProviderCatalogue("openai", [{ id: "gpt-6.1-sol" }], { complete: true });
			return { checked: ["openai"], dropped: ["openai/gpt-6.1-terra"], added: [] };
		});
		try {
			h.setCurrentModel(openaiCurrent());
			h.answer(null);
			handleAppCommand("/model", h.ctx);
			const listing = await h.listing(0);

			// Asked exactly once, and asked before anything was offered: the rows
			// below cannot come from the table startup left behind.
			expect(h.asked()).toBe(1);
			expect(listing.title).toBe("Switch model — OpenAI");
			expect(refs(listing)).toContain("openai/gpt-6.1-sol");
			expect(refs(listing)).not.toContain("openai/gpt-6.1-terra");
			expect(refs(listing).every((ref) => ref.startsWith("openai/"))).toBe(true);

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
			h.setCurrentModel(openaiCurrent());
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
			h.setCurrentModel(openaiCurrent());
			h.answer(null);
			handleAppCommand("/model", h.ctx);
			const listing = await h.listing(0);
			expect(h.asked()).toBe(0);
			expect(refs(listing)).toContain("openai/gpt-6.1-sol");
			expect(refs(listing)).toContain("openai/gpt-6.1-terra");
			expect(refs(listing).every((ref) => ref.startsWith("openai/"))).toBe(true);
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
			h.setCurrentModel(openaiCurrent());
			h.answer(null);
			handleAppCommand("/model", h.ctx);
			const listing = await h.listing(0);
			expect(refs(listing)).toContain("openai/gpt-6.1-sol");
			expect(refs(listing).every((ref) => ref.startsWith("openai/"))).toBe(true);
		} finally {
			h.clean();
		}
	});

	test("shows a model the provider's API listed even when it is not in the built-in table", async () => {
		const h = makeCtx(async () => {
			// An OpenAI-compatible listing usually returns ids with no limits; the
			// picker still has to show the id the API answered with.
			setProviderCatalogue("openai", [{ id: "gpt-7-nova" }], { complete: true });
			return { checked: ["openai"], dropped: ["openai/gpt-6.1-terra"], added: ["openai/gpt-7-nova"] };
		});
		try {
			h.setCurrentModel(openaiCurrent());
			h.answer(null);
			handleAppCommand("/model", h.ctx);
			const listing = await h.listing(0);
			const row = listing.items.find((item) => item.description?.startsWith("openai/gpt-7-nova · "));
			if (row === undefined) throw new Error("the API-listed model was not offered");
			expect(row.label).toContain("gpt-7-nova");
			expect(row.description).toContain("(assumed)");
			expect(resolveModel("openai/gpt-7-nova")?.limitsAssumed).toBe(true);
			expect(h.info()).toContain("openai/gpt-7-nova added from the provider's listing");
		} finally {
			h.clean();
		}
	});

	test("lists only the current provider's models, with no provider step and no back row", async () => {
		const h = makeCtx();
		const current = resolveModel("anthropic/claude-sonnet-5");
		if (current === undefined) throw new Error("anthropic/claude-sonnet-5 is not in the catalog");
		h.setCurrentModel(current);
		try {
			h.answer(null);
			handleAppCommand("/model", h.ctx);
			const listing = await h.listing(0);
			expect(listing.title).toBe("Switch model — Anthropic (Claude)");
			expect(refs(listing).length).toBeGreaterThan(0);
			expect(refs(listing).every((ref) => ref.startsWith("anthropic/"))).toBe(true);
			expect(listing.items.some((item) => item.label.startsWith("←"))).toBe(false);
			expect(listing.items.some((item) => item.description?.includes("choose another provider"))).toBe(false);
			expect(h.listings()).toHaveLength(1);
		} finally {
			h.clean();
		}
	});

	test("opens on the current model, and switches to the chosen model", async () => {
		const h = makeCtx();
		const current = openaiCurrent();
		h.setCurrentModel(current);
		try {
			h.answer((listing) => {
				const active = listing.items.findIndex((item) => item.label.startsWith("* "));
				return active <= 0 ? 1 : 0;
			});
			handleAppCommand("/model", h.ctx);
			const models = await h.listing(0);
			expect(models.title).toBe("Switch model — OpenAI");
			const activeModel = models.items.findIndex((item) => item.label.startsWith("* "));
			expect(activeModel).toBeGreaterThanOrEqual(0);
			expect(models.options?.initialIndex).toBe(activeModel);
			const chosenIndex = activeModel <= 0 ? 1 : 0;
			const chosenRef = models.items[chosenIndex]?.description?.split(" · ")[0];
			if (chosenRef === undefined) throw new Error("the chosen row carried no model reference");
			expect(chosenRef).not.toBe(`${current.provider}/${current.id}`);
			expect(h.switched()).toEqual([chosenRef]);
		} finally {
			h.clean();
		}
	});

	test("Esc in the model list cancels without switching", async () => {
		const h = makeCtx();
		h.setCurrentModel(openaiCurrent());
		try {
			h.answer(null);
			handleAppCommand("/model", h.ctx);
			const listing = await h.listing(0);
			expect(listing.title).toBe("Switch model — OpenAI");
			await delay(30);
			expect(h.listings()).toHaveLength(1);
			expect(h.switched()).toEqual([]);
		} finally {
			h.clean();
		}
	});

	test("says so when there is no current model or no offered model for its provider", async () => {
		const h = makeCtx();
		try {
			handleAppCommand("/model", h.ctx);
			await delay(30);
			expect(h.info()).toContain("No current model");
			expect(h.listings()).toHaveLength(0);

			const current = openaiCurrent();
			h.setCurrentModel({ ...current, provider: "missing-api" });
			handleAppCommand("/model", h.ctx);
			await delay(30);
			expect(h.info()).toContain("No offered models for missing-api");
			expect(h.listings()).toHaveLength(0);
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
			h.setCurrentModel(openaiCurrent());
			handleAppCommand("/model openai/gpt-6.1-sol", h.ctx);
			await delay(50);
			expect(h.asked()).toBe(0);
			expect(h.switched()).toEqual(["openai/gpt-6.1-sol"]);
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

	test("finds the current provider's group from the offered models", () => {
		const groups = groupModelsByProvider(offeredModels());
		const current = resolveModel("openai/gpt-6.1-sol");
		expect(currentProviderGroup(groups, current)?.provider).toBe("openai");
		expect(currentProviderGroup(groups, undefined)).toBeUndefined();
	});
});
