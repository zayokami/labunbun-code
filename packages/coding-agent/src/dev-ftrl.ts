import { tokenize } from "./dev-heuristics.ts";

export interface FtrlConfig {
	alpha: number;
	beta: number;
	l1: number;
	l2: number;
	maxFeatures: number;
}

export interface FtrlWeight {
	z: number;
	n: number;
}

export interface FtrlModel {
	version: 1;
	alpha: number;
	beta: number;
	l1: number;
	l2: number;
	updates: number;
	weights: Record<string, FtrlWeight>;
}

export interface FtrlMulticlass {
	version: 1;
	docs: number;
	models: Record<string, FtrlModel>;
}

export const FTRL_DEFAULTS: FtrlConfig = {
	alpha: 0.5,
	beta: 1,
	l1: 0.02,
	l2: 0.1,
	maxFeatures: 6000,
};

const BIAS_FEATURE = "~bias";
const MAX_FEATURE_LENGTH = 64;
const MAX_FEATURES_PER_EXAMPLE = 256;

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function clampConfig(config: Partial<FtrlConfig>): FtrlConfig {
	return {
		alpha: finite(config.alpha) && config.alpha > 0 ? config.alpha : FTRL_DEFAULTS.alpha,
		beta: finite(config.beta) && config.beta >= 0 ? config.beta : FTRL_DEFAULTS.beta,
		l1: finite(config.l1) && config.l1 >= 0 ? config.l1 : FTRL_DEFAULTS.l1,
		l2: finite(config.l2) && config.l2 >= 0 ? config.l2 : FTRL_DEFAULTS.l2,
		maxFeatures:
			finite(config.maxFeatures) && config.maxFeatures >= 16
				? Math.floor(config.maxFeatures)
				: FTRL_DEFAULTS.maxFeatures,
	};
}

export function emptyFtrlModel(config: Partial<FtrlConfig> = {}): FtrlModel {
	const merged = clampConfig(config);
	return {
		version: 1,
		alpha: merged.alpha,
		beta: merged.beta,
		l1: merged.l1,
		l2: merged.l2,
		updates: 0,
		weights: {},
	};
}

export function emptyFtrlClassifier(): FtrlMulticlass {
	return { version: 1, docs: 0, models: {} };
}

export function ftrlFeatures(text: string, namespace = "t"): string[] {
	const out = new Set<string>();
	for (const token of tokenize(text.slice(0, 4000))) {
		if (token.length > MAX_FEATURE_LENGTH) continue;
		out.add(`${namespace}:${token}`);
	}
	const features = [BIAS_FEATURE, ...out].slice(0, MAX_FEATURES_PER_EXAMPLE);
	return features;
}

function modelConfig(model: FtrlModel): FtrlConfig {
	return clampConfig({ alpha: model.alpha, beta: model.beta, l1: model.l1, l2: model.l2 });
}

export function ftrlWeight(weight: FtrlWeight | undefined, config: FtrlConfig): number {
	if (!weight || !finite(weight.z) || !finite(weight.n)) return 0;
	if (Math.abs(weight.z) <= config.l1) return 0;
	const sign = weight.z >= 0 ? 1 : -1;
	const denominator = (config.beta + Math.sqrt(Math.max(0, weight.n))) / config.alpha + config.l2;
	if (!Number.isFinite(denominator) || denominator <= 0) return 0;
	return -(weight.z - sign * config.l1) / denominator;
}

export function ftrlLogit(model: FtrlModel, features: readonly string[]): number {
	const config = modelConfig(model);
	let total = 0;
	for (const feature of features) total += ftrlWeight(model.weights[feature], config);
	return total;
}

export function ftrlPredict(model: FtrlModel, features: readonly string[]): number {
	const logit = ftrlLogit(model, features);
	if (logit >= 0) {
		const exp = Math.exp(-logit);
		return 1 / (1 + exp);
	}
	const exp = Math.exp(logit);
	return exp / (1 + exp);
}

function pruneWeights(model: FtrlModel, maxFeatures: number): void {
	const keys = Object.keys(model.weights);
	if (keys.length <= maxFeatures) return;
	const config = modelConfig(model);
	const ranked = keys
		.map((key) => ({ key, magnitude: Math.abs(ftrlWeight(model.weights[key], config)) }))
		.sort((a, b) => a.magnitude - b.magnitude || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	const remove = Math.max(1, Math.ceil((keys.length - maxFeatures) / 4));
	for (let i = 0; i < remove; i++) {
		const entry = ranked[i];
		if (entry) delete model.weights[entry.key];
	}
}

export function ftrlUpdate(model: FtrlModel, features: readonly string[], label: number): void {
	const clampedLabel = Math.max(0, Math.min(1, label));
	const prediction = ftrlPredict(model, features);
	const gradient = prediction - clampedLabel;
	const config = modelConfig(model);
	for (const feature of new Set(features)) {
		const old = model.weights[feature];
		const oldWeight = ftrlWeight(old, config);
		const n = old && finite(old.n) ? old.n : 0;
		const z = old && finite(old.z) ? old.z : 0;
		const sigma = (Math.sqrt(n + gradient * gradient) - Math.sqrt(n)) / config.alpha;
		const nextZ = z + gradient - sigma * oldWeight;
		const nextN = n + gradient * gradient;
		if (!Number.isFinite(nextZ) || !Number.isFinite(nextN)) continue;
		model.weights[feature] = { z: nextZ, n: nextN };
	}
	model.updates += 1;
	pruneWeights(model, config.maxFeatures);
}

export function ftrlTrain(model: FtrlMulticlass, category: string, text: string): void {
	if (!model || typeof model !== "object") return;
	if (typeof category !== "string" || category.length === 0 || category.length > 40) return;
	if (typeof text !== "string" || text.trim().length === 0) return;
	const features = ftrlFeatures(text);
	const models = model && typeof model.models === "object" && model.models !== null ? model.models : {};
	if (!model.models || typeof model.models !== "object") model.models = models;
	const name = category;
	if (!models[name]) models[name] = emptyFtrlModel();
	for (const key of Object.keys(models)) {
		const entry = models[key];
		if (!entry) continue;
		ftrlUpdate(entry, features, key === name ? 1 : 0);
	}
	model.docs = finite(model.docs) ? model.docs + 1 : 1;
}

export function ftrlClassify(
	model: FtrlMulticlass,
	text: string,
): { category: string; confidence: number; scores: Record<string, number> } {
	const empty = { category: "other", confidence: 0, scores: {} };
	if (!model || !finite(model.docs) || model.docs <= 0 || !model.models) return empty;
	const features = ftrlFeatures(text);
	const tokens = features.filter((feature) => feature !== BIAS_FEATURE);
	if (tokens.length === 0) return empty;
	const entries = Object.entries(model.models).filter(
		(entry): entry is [string, FtrlModel] =>
			entry[1] !== null &&
			typeof entry[1] === "object" &&
			entry[1].weights !== null &&
			typeof entry[1].weights === "object" &&
			finite(entry[1].updates),
	);
	if (entries.length === 0) return empty;
	let known = 0;
	for (const token of tokens) {
		let seen = false;
		for (const [, entry] of entries) {
			const weight = entry.weights[token];
			if (!weight || !finite(weight.z) || !finite(weight.n)) continue;
			if (ftrlWeight(weight, modelConfig(entry)) !== 0) {
				seen = true;
				break;
			}
		}
		if (seen) known++;
	}
	if (known === 0) return empty;
	const logits: Record<string, number> = {};
	let max = -Infinity;
	for (const [category, entry] of entries) {
		const logit = ftrlLogit(entry, features);
		logits[category] = logit;
		if (logit > max) max = logit;
	}
	let sum = 0;
	const scores: Record<string, number> = {};
	for (const [category, logit] of Object.entries(logits)) {
		const value = Math.exp(Math.max(-60, Math.min(60, logit - max)));
		scores[category] = value;
		sum += value;
	}
	const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	const top = ranked[0];
	if (!top || sum <= 0) return empty;
	let confidence = top[1] / sum;
	const coverage = known / tokens.length;
	confidence *= Math.max(0.2, coverage);
	if (entries.length === 1) confidence = Math.min(0.75, confidence);
	return { category: top[0], confidence, scores };
}

export function normalizeFtrlModel(raw: unknown): FtrlModel | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const entry = raw as Record<string, unknown>;
	if (entry.version !== 1 || !finite(entry.updates) || entry.updates < 0) return undefined;
	const config = clampConfig({
		alpha: finite(entry.alpha) ? entry.alpha : undefined,
		beta: finite(entry.beta) ? entry.beta : undefined,
		l1: finite(entry.l1) ? entry.l1 : undefined,
		l2: finite(entry.l2) ? entry.l2 : undefined,
	});
	const weights: Record<string, FtrlWeight> = {};
	const rawWeights = entry.weights;
	if (rawWeights !== null && typeof rawWeights === "object" && !Array.isArray(rawWeights)) {
		let count = 0;
		for (const [feature, weightRaw] of Object.entries(rawWeights as Record<string, unknown>)) {
			if (count >= config.maxFeatures) break;
			if (feature.length === 0 || feature.length > MAX_FEATURE_LENGTH + 16) continue;
			if (weightRaw === null || typeof weightRaw !== "object") continue;
			const weight = weightRaw as { z?: unknown; n?: unknown };
			if (!finite(weight.z) || !finite(weight.n) || weight.n < 0) continue;
			weights[feature] = { z: weight.z, n: weight.n };
			count++;
		}
	}
	return {
		version: 1,
		alpha: config.alpha,
		beta: config.beta,
		l1: config.l1,
		l2: config.l2,
		updates: Math.floor(entry.updates),
		weights,
	};
}

export function normalizeFtrlClassifier(value: unknown): FtrlMulticlass {
	const empty = emptyFtrlClassifier();
	if (value === null || typeof value !== "object" || Array.isArray(value)) return empty;
	const record = value as Record<string, unknown>;
	const docs = finite(record.docs) && record.docs >= 0 ? Math.floor(record.docs) : 0;
	const rawModels = record.models;
	if (rawModels === null || typeof rawModels !== "object" || Array.isArray(rawModels)) return empty;
	const models: Record<string, FtrlModel> = {};
	for (const [category, raw] of Object.entries(rawModels as Record<string, unknown>)) {
		if (category.length === 0 || category.length > 40) continue;
		const normalized = normalizeFtrlModel(raw);
		if (normalized) models[category] = normalized;
	}
	return { version: 1, docs, models };
}

export function ftrlModelStats(model: FtrlMulticlass): { docs: number; categories: number; weights: number } {
	let weights = 0;
	for (const entry of Object.values(model.models)) weights += Object.keys(entry.weights ?? {}).length;
	return { docs: model.docs, categories: Object.keys(model.models).length, weights };
}
