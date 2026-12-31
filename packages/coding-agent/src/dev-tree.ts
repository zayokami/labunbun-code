import { createHash } from "node:crypto";
import { addLearnedRule, type Condition, evaluateCondition, type HeuristicAction } from "./dev-heuristics.ts";

export type TreeFeatureValue = string | number | boolean;

export interface DecisionTreeSample {
	features: Record<string, TreeFeatureValue>;
	label: string;
}

export interface TreeLeaf {
	kind: "leaf";
	label: string;
	samples: number;
	counts: Record<string, number>;
	purity: number;
}

export interface TreeSplitNode {
	kind: "split";
	feature: string;
	operator: "eq" | "lte";
	value?: string | number;
	children: Record<string, DecisionTreeNode>;
	gain: number;
	samples: number;
	defaultLabel: string;
}

export type DecisionTreeNode = TreeLeaf | TreeSplitNode;

export interface DecisionTreeOptions {
	maxDepth?: number;
	minSamples?: number;
	minGain?: number;
	maxCategories?: number;
}

const DEFAULT_TREE_OPTIONS = { maxDepth: 3, minSamples: 4, minGain: 0.05, maxCategories: 32 };

function labelCounts(samples: readonly DecisionTreeSample[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const sample of samples) counts[sample.label] = (counts[sample.label] ?? 0) + 1;
	return counts;
}

function majorityLabel(counts: Record<string, number>): string {
	let best = "";
	let bestCount = -1;
	for (const key of Object.keys(counts).sort()) {
		const count = counts[key] ?? 0;
		if (count > bestCount) {
			best = key;
			bestCount = count;
		}
	}
	return best || "unknown";
}

function entropy(counts: Record<string, number>, total: number): number {
	if (total <= 0) return 0;
	let value = 0;
	for (const count of Object.values(counts)) {
		if (count <= 0) continue;
		const p = count / total;
		value -= p * Math.log2(p);
	}
	return value;
}

function makeLeaf(samples: readonly DecisionTreeSample[]): TreeLeaf {
	const counts = labelCounts(samples);
	const label = majorityLabel(counts);
	const total = samples.length;
	const purity = total > 0 ? (counts[label] ?? 0) / total : 0;
	return { kind: "leaf", label, samples: total, counts, purity };
}

interface SplitCandidate {
	feature: string;
	operator: "eq" | "lte";
	value?: string | number;
	groups: Array<{ key: string; samples: DecisionTreeSample[] }>;
	gain: number;
}

function candidateSplits(
	samples: readonly DecisionTreeSample[],
	features: readonly string[],
	parentEntropy: number,
	maxCategories: number,
): SplitCandidate[] {
	const out: SplitCandidate[] = [];
	for (const feature of features) {
		const values = new Map<string, DecisionTreeSample[]>();
		const numeric: number[] = [];
		let numericOrdinal = true;
		let missing = false;
		for (const sample of samples) {
			const value = sample.features[feature];
			if (typeof value === "number" && Number.isFinite(value)) {
				numeric.push(value);
			} else {
				numericOrdinal = false;
			}
			if (value === undefined) missing = true;
			values.set(String(value), [...(values.get(String(value)) ?? []), sample]);
		}
		if (missing) continue;
		if (numericOrdinal && numeric.length === samples.length) {
			const unique = [...new Set(numeric)].sort((a, b) => a - b);
			if (unique.length < 2) continue;
			const thresholds = new Set<number>();
			unique.sort((a, b) => a - b);
			for (let i = 0; i < unique.length - 1; i++) {
				const low = unique[i] ?? 0;
				const high = unique[i + 1] ?? 0;
				thresholds.add((low + high) / 2);
			}
			for (const threshold of thresholds) {
				const left: DecisionTreeSample[] = [];
				const right: DecisionTreeSample[] = [];
				for (const sample of samples) {
					const value = sample.features[feature];
					if (typeof value === "number" && value <= threshold) left.push(sample);
					else right.push(sample);
				}
				if (left.length === 0 || right.length === 0) continue;
				const leftEntropy = entropy(labelCounts(left), left.length);
				const rightEntropy = entropy(labelCounts(right), right.length);
				const gain = parentEntropy - (left.length * leftEntropy + right.length * rightEntropy) / samples.length;
				out.push({
					feature,
					operator: "lte",
					value: threshold,
					groups: [
						{ key: "true", samples: left },
						{ key: "false", samples: right },
					],
					gain,
				});
			}
			continue;
		}
		if (!numericOrdinal) {
			if (values.size < 2 || values.size > maxCategories) continue;
			const groups = [...values.entries()].map(([key, group]) => ({ key, samples: group }));
			let childEntropy = 0;
			for (const group of groups) {
				childEntropy +=
					(group.samples.length * entropy(labelCounts(group.samples), group.samples.length)) / samples.length;
			}
			out.push({ feature, operator: "eq", groups, gain: parentEntropy - childEntropy });
		}
	}
	return out;
}

export function trainDecisionTree(
	input: readonly DecisionTreeSample[],
	options: DecisionTreeOptions = {},
): DecisionTreeNode {
	const maxDepth = options.maxDepth ?? DEFAULT_TREE_OPTIONS.maxDepth;
	const minSamples = options.minSamples ?? DEFAULT_TREE_OPTIONS.minSamples;
	const minGain = options.minGain ?? DEFAULT_TREE_OPTIONS.minGain;
	const maxCategories = options.maxCategories ?? DEFAULT_TREE_OPTIONS.maxCategories;
	const samples = input.filter(
		(sample) =>
			sample &&
			typeof sample.label === "string" &&
			sample.label.length > 0 &&
			sample.features !== null &&
			typeof sample.features === "object",
	);
	if (samples.length === 0) return makeLeaf([]);
	const features = [...new Set(samples.flatMap((sample) => Object.keys(sample.features)))].sort();
	const build = (current: readonly DecisionTreeSample[], depth: number): DecisionTreeNode => {
		const counts = labelCounts(current);
		const total = current.length;
		const currentEntropy = entropy(counts, total);
		const leaf = makeLeaf(current);
		if (depth >= maxDepth || total < minSamples || currentEntropy <= 1e-12) return leaf;
		const candidates = candidateSplits(current, features, currentEntropy, maxCategories).sort(
			(a, b) =>
				b.gain - a.gain ||
				(a.feature < b.feature ? -1 : a.feature > b.feature ? 1 : 0) ||
				(a.value !== undefined && b.value !== undefined && typeof a.value === "number" && typeof b.value === "number"
					? a.value - b.value
					: 0),
		);
		const best = candidates[0];
		if (!best || best.gain < minGain) return leaf;
		const children: Record<string, DecisionTreeNode> = {};
		for (const group of best.groups) {
			children[group.key] = build(group.samples, depth + 1);
		}
		return {
			kind: "split",
			feature: best.feature,
			operator: best.operator,
			value: best.value,
			children,
			gain: best.gain,
			samples: total,
			defaultLabel: majorityLabel(counts),
		};
	};
	return build(samples, 0);
}

export function predictDecisionTree(node: DecisionTreeNode, features: Record<string, TreeFeatureValue>): string {
	if (node.kind === "leaf") return node.label;
	const value = features[node.feature];
	if (value === undefined) return node.defaultLabel;
	if (node.operator === "lte") {
		if (typeof value !== "number" || typeof node.value !== "number") return node.defaultLabel;
		const branch = node.children[value <= node.value ? "true" : "false"];
		return branch ? predictDecisionTree(branch, features) : node.defaultLabel;
	}
	const branch = node.children[String(value)];
	return branch ? predictDecisionTree(branch, features) : node.defaultLabel;
}

export function formatDecisionTree(node: DecisionTreeNode, limit = 40): string {
	const lines: string[] = [];
	const visit = (current: DecisionTreeNode, indent: string, edge: string) => {
		if (lines.length >= limit) return;
		if (current.kind === "leaf") {
			const pct = Math.round(current.purity * 100);
			const prefix = edge ? `${edge} => ` : "=> ";
			lines.push(`${indent}${prefix}${current.label} (n=${current.samples}, ${pct}%)`);
			return;
		}
		if (current.operator === "lte") {
			lines.push(
				`${indent}${edge}${current.feature} <= ${String(current.value)} (n=${current.samples}, gain=${current.gain.toFixed(3)})`,
			);
			const left = current.children.true;
			const right = current.children.false;
			if (left) visit(left, `${indent}  `, "yes");
			if (right) visit(right, `${indent}  `, "no");
			return;
		}
		lines.push(`${indent}${edge}${current.feature} (n=${current.samples}, gain=${current.gain.toFixed(3)})`);
		for (const key of Object.keys(current.children).sort()) {
			const child = current.children[key];
			if (child) visit(child, `${indent}  `, key);
		}
	};
	visit(node, "", "");
	return lines.join("\n");
}

export interface EpisodeLike {
	id?: string;
	agent: string;
	prompt: string;
	report: string;
	signals: readonly string[];
	arm?: string;
	ok?: boolean;
}

export function episodeFeatures(episode: EpisodeLike): Record<string, TreeFeatureValue> {
	const prompt = episode.prompt ?? "";
	return {
		agent: episode.agent || "unknown",
		arm: episode.arm ?? "none",
		promptLength: prompt.length < 40 ? "short" : prompt.length < 140 ? "medium" : "long",
		asksExplanation: /explain|why|what|how|review|分析|为什么|怎么|解释|审查/iu.test(prompt) ? "yes" : "no",
		mentionsError: /error|fail|exception|bug|报错|失败|异常/iu.test(prompt) ? "yes" : "no",
		reportError: /error|fail(?:ed|ure)?|exception/iu.test(episode.report ?? "") ? "yes" : "no",
		toolErrors: episode.signals.some((signal) => /(^|:\s)(error|fail(?:ed|ure)?)/i.test(signal)) ? "yes" : "no",
		largeScope: /every|all|entire|refactor|rewrite|migrate|所有|全部|重构|迁移/iu.test(prompt) ? "yes" : "no",
	};
}

export function episodeSamples(episodes: readonly EpisodeLike[]): DecisionTreeSample[] {
	const out: DecisionTreeSample[] = [];
	for (const episode of episodes) {
		if (typeof episode.ok !== "boolean") continue;
		out.push({ features: episodeFeatures(episode), label: episode.ok ? "ok" : "fail" });
	}
	return out;
}

export interface MinedTreeRule {
	id: string;
	kind: "error";
	when: Condition;
	action: HeuristicAction;
	confidence: number;
	evidence: number;
	status: "shadow";
	source: string;
	cases: Array<{ context: Record<string, unknown>; expected: boolean }>;
}

export interface MineTreeOptions extends DecisionTreeOptions {
	minEvidence?: number;
	minPurity?: number;
	limit?: number;
}

export function extractTreeRules(
	tree: DecisionTreeNode,
	samples: readonly DecisionTreeSample[],
	options: MineTreeOptions = {},
): MinedTreeRule[] {
	const minEvidence = options.minEvidence ?? 5;
	const minPurity = options.minPurity ?? 0.8;
	const limit = options.limit ?? 8;
	const rules: MinedTreeRule[] = [];
	const seen = new Set<string>();
	const matching = (conditions: Condition[], features: Record<string, TreeFeatureValue>): boolean =>
		conditions.every((condition) => evaluateCondition(condition, features as Record<string, unknown>));
	const visit = (node: DecisionTreeNode, conditions: Condition[], subset: readonly DecisionTreeSample[]) => {
		if (rules.length >= limit) return;
		if (node.kind === "leaf") {
			if (conditions.length === 0 || node.samples < minEvidence || node.purity < minPurity) return;
			const label = node.label;
			let when: Condition;
			if (conditions.length === 1) {
				when = conditions[0] as Condition;
			} else {
				when = { kind: "all", conditions };
			}
			const key = JSON.stringify(when);
			if (seen.has(key)) return;
			const positive = subset.find((sample) => sample.label === label && matching(conditions, sample.features));
			const negative = samples.find((sample) => sample.label !== label && !matching(conditions, sample.features));
			if (!positive || !negative) return;
			seen.add(key);
			const confidence = Math.min(0.99, 0.8 + node.purity * 0.19);
			const id = `tree.outcome.${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
			rules.push({
				id,
				kind: "error",
				when,
				action: { type: "predict-outcome", value: label },
				confidence,
				evidence: node.samples,
				status: "shadow",
				source: "decision-tree",
				cases: [
					{ context: positive.features as Record<string, unknown>, expected: true },
					{ context: negative.features as Record<string, unknown>, expected: false },
				],
			});
			return;
		}
		if (node.operator === "lte") {
			const threshold = typeof node.value === "number" ? node.value : 0;
			const left = node.children.true;
			const right = node.children.false;
			if (left) {
				const leftSubset = subset.filter(
					(sample) =>
						typeof sample.features[node.feature] === "number" && (sample.features[node.feature] as number) <= threshold,
				);
				visit(left, [...conditions, { kind: "lte", field: node.feature, value: threshold }], leftSubset);
			}
			if (right) {
				const rightSubset = subset.filter(
					(sample) =>
						typeof sample.features[node.feature] === "number" && (sample.features[node.feature] as number) > threshold,
				);
				visit(
					right,
					[...conditions, { kind: "not", condition: { kind: "lte", field: node.feature, value: threshold } }],
					rightSubset,
				);
			}
			return;
		}
		for (const key of Object.keys(node.children).sort()) {
			const child = node.children[key];
			if (!child) continue;
			const childSubset = subset.filter((sample) => String(sample.features[node.feature]) === key);
			visit(child, [...conditions, { kind: "eq", field: node.feature, value: key }], childSubset);
		}
	};
	visit(tree, [], samples);
	return rules;
}

export function mineTreeRulesFromEpisodes(
	episodes: readonly EpisodeLike[],
	options: MineTreeOptions = {},
): { tree: DecisionTreeNode; samples: DecisionTreeSample[]; rules: MinedTreeRule[] } {
	const samples = episodeSamples(episodes);
	const tree = trainDecisionTree(samples, options);
	return { tree, samples, rules: extractTreeRules(tree, samples, options) };
}

export function ingestTreeRules(
	root: string,
	episodes: readonly EpisodeLike[],
	options: MineTreeOptions = {},
): {
	tree: DecisionTreeNode;
	samples: DecisionTreeSample[];
	rules: MinedTreeRule[];
	added: string[];
	updated: string[];
	skipped: number;
} {
	const mined = mineTreeRulesFromEpisodes(episodes, options);
	const added: string[] = [];
	const updated: string[] = [];
	let skipped = 0;
	for (const rule of mined.rules) {
		const result = addLearnedRule(root, rule);
		if (!result.ok) skipped++;
		else if (result.updated) updated.push(rule.id);
		else added.push(rule.id);
	}
	return { ...mined, added, updated, skipped };
}
