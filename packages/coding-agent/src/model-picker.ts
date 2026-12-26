/**
 * `/model`'s picker: the models served by the provider the session is on.
 *
 * The full catalog spans hundreds of rows across more than twenty provider ids,
 * and most switches stay inside one API provider. Opening directly on the
 * current provider keeps the list short and puts the current model under the
 * cursor; switching providers stays explicit through `/model provider/id`.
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

/** The provider group the session's current model belongs to, if it is offered. */
export function currentProviderGroup(
	groups: readonly ProviderGroup[],
	current: Model | undefined,
): ProviderGroup | undefined {
	if (current === undefined) return undefined;
	return groups.find((group) => group.provider === current.provider);
}

/** The rows for the current provider: every model it offers, current one marked. */
export function modelPickerItems(
	group: ProviderGroup,
	current: Model | undefined,
	signIns: SubscriptionSignIns,
): PickerRow[] {
	return group.models.map((model) => {
		const active = current !== undefined && current.provider === model.provider && current.id === model.id;
		const suffix = unrunnableSuffix(model, signIns);
		const assumed = model.limitsAssumed ? " (assumed)" : "";
		return {
			label: `${active ? "* " : "  "}${model.name}`,
			description: `${model.provider}/${model.id} · ${Math.round(model.contextWindow / 1000)}k context${assumed}${suffix ? ` — ${suffix}` : ""}`,
		};
	});
}
