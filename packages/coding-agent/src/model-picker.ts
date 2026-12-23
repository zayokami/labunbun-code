/**
 * The two levels of `/model`: providers first, then that provider's models.
 *
 * The flat list grew to hundreds of rows across more than twenty provider ids
 * (first-party vendors, subscription wires, gateways and custom endpoints) and
 * read as one wall of text. Grouping by provider keeps the first dialog short,
 * gives every row a human-readable vendor label, and moves the long list behind
 * one deliberate choice; the model dialog still has type-to-filter for a
 * provider with a large catalog.
 */
import type { Model } from "@labunbun/ai";
import { providerLabel } from "./api-config.ts";
import { type SubscriptionSignIns, unrunnableSuffix } from "./credential-presence.ts";

export interface ProviderGroup {
	readonly provider: string;
	readonly label: string;
	readonly models: readonly Model[];
}

export interface PickerRow {
	readonly label: string;
	readonly description: string;
}

export const PROVIDER_PICKER_TITLE = "Switch model — choose a provider";
export const BACK_TO_PROVIDERS_LABEL = "← Back to providers";

/** The model dialog's title names the provider it is listing. */
export function modelPickerTitle(group: ProviderGroup): string {
	return `Switch model — ${group.label}`;
}

/** Providers ordered like the `/config` hub: Anthropic and OpenAI first, then by label. */
export function groupModelsByProvider(models: readonly Model[]): ProviderGroup[] {
	const byProvider = new Map<string, { provider: string; label: string; models: Model[] }>();
	for (const model of models) {
		let group = byProvider.get(model.provider);
		if (group === undefined) {
			group = { provider: model.provider, label: providerLabel(model.provider), models: [] };
			byProvider.set(model.provider, group);
		}
		group.models.push(model);
	}
	const rank = (provider: string): number => (provider === "anthropic" ? 0 : provider === "openai" ? 1 : 2);
	return [...byProvider.values()].sort(
		(a, b) =>
			rank(a.provider) - rank(b.provider) || a.label.localeCompare(b.label) || a.provider.localeCompare(b.provider),
	);
}

/** The group holding the model the session is on, or -1 when it is not in the offered list. */
export function activeProviderIndex(groups: readonly ProviderGroup[], current: Model | undefined): number {
	if (current === undefined) return -1;
	const exact = groups.findIndex((group) =>
		group.models.some((model) => model.provider === current.provider && model.id === current.id),
	);
	if (exact >= 0) return exact;
	return groups.findIndex((group) => group.provider === current.provider);
}

/** First-level rows: vendor label, how many models it carries, and the current one when this is its group. */
export function providerPickerItems(groups: readonly ProviderGroup[], current: Model | undefined): PickerRow[] {
	const active = activeProviderIndex(groups, current);
	return groups.map((group, index) => {
		const count = `${group.models.length} model${group.models.length === 1 ? "" : "s"}`;
		const isActive = index === active && current !== undefined;
		return {
			label: `${isActive ? "* " : "  "}${group.label}`,
			description: isActive ? `${count} · current: ${current.name}` : count,
		};
	});
}

/**
 * Second-level rows for one provider, plus a trailing Back row. The caller
 * treats an index equal to `group.models.length` as "back"; every earlier
 * index is a model in `group.models` order.
 */
export function modelPickerItems(
	group: ProviderGroup,
	current: Model | undefined,
	signIns: SubscriptionSignIns,
): PickerRow[] {
	const rows: PickerRow[] = group.models.map((model) => {
		const active = current !== undefined && current.provider === model.provider && current.id === model.id;
		const suffix = unrunnableSuffix(model, signIns);
		return {
			label: `${active ? "* " : "  "}${model.name}`,
			description: `${model.provider}/${model.id} · ${Math.round(model.contextWindow / 1000)}k context${suffix ? ` — ${suffix}` : ""}`,
		};
	});
	rows.push({ label: BACK_TO_PROVIDERS_LABEL, description: "choose another provider" });
	return rows;
}
