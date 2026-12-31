import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redactSecrets } from "@labunbun/ai";
import {
	classifyText,
	emptyClassifier,
	extractParamObservations,
	labelUserSegment,
	type NaiveBayesModel,
	trainClassifier,
} from "./dev-heuristics.ts";
import { devGateEnabled } from "./dev-seats.ts";

export interface DevEpisode {
	id: string;
	at: string;
	agent: string;
	prompt: string;
	report: string;
	reason: string;
	signals: string[];
}

export interface StyleCell {
	counts: Record<string, number>;
	total: number;
}

export interface PitfallEntry {
	signature: string;
	sample: string;
	count: number;
	successes: number;
	lastSeen: number;
}

export interface PromptPref {
	text: string;
	count: number;
	lastSeen: number;
}

export interface BanditCell {
	alpha: number;
	beta: number;
}

export interface PinnedRule {
	id: string;
	kind: string;
	text: string;
	createdAt: number;
}

export interface ParamEntry {
	count: number;
	lastSeen: number;
}

export interface DevLearningData {
	episodes: DevEpisode[];
	style: Record<string, Record<string, StyleCell>>;
	pitfalls: Record<string, PitfallEntry>;
	prefs: Record<string, PromptPref>;
	bandit: Record<string, Record<string, BanditCell>>;
	pinnedRules: PinnedRule[];
	params: Record<string, Record<string, ParamEntry>>;
	classifier: NaiveBayesModel;
}

export const DEV_STRATEGY_ARMS = ["minimal", "explore", "plan", "test-first", "verify-loop"] as const;
export type DevStrategyArm = (typeof DEV_STRATEGY_ARMS)[number];

const MAX_EPISODES = 800;
const MAX_PREFS = 200;
const MAX_PITFALLS = 400;
const MAX_TEXT = 1200;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UNSAFE_LEARNED_TEXT =
	/(?:ignore\s+(?:all\s+|the\s+)?(?:previous|prior|above)|system\s+prompt|developer\s+message|you\s+are\s+now|act\s+as\s+(?:a|an|the)|<\s*\/?\s*(?:system|assistant|user|instructions?)\b|忽略(?:之前|以上|前面)|系统提示词|开发者消息)/iu;
const STYLE_DECAY = 0.995;
const PREF_DECAY_MS = 30 * 24 * 60 * 60 * 1000;
const PITFALL_DECAY_MS = 90 * 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 30_000;

export function devLearningRoot(home = homedir()): string {
	return join(home, ".labunbun", "dev", "l");
}

function keyFor(key: string): string {
	return RESERVED_KEYS.has(key) ? `~${key}` : key;
}

export function isSafeLearnedText(text: string): boolean {
	return !UNSAFE_LEARNED_TEXT.test(text);
}

function storePath(home: string, name: string): string {
	return join(devLearningRoot(home), name);
}

function emptyData(): DevLearningData {
	return {
		episodes: [],
		style: {},
		pitfalls: {},
		prefs: {},
		bandit: {},
		pinnedRules: [],
		params: {},
		classifier: emptyClassifier(),
	};
}

function quarantine(path: string): void {
	try {
		renameSync(path, `${path}.corrupt-${Date.now()}`);
	} catch {
		void 0;
	}
}

function safeReadJson<T>(path: string, fallback: T, valid: (value: unknown) => boolean): T {
	if (!existsSync(path)) return fallback;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!valid(parsed)) {
			quarantine(path);
			return fallback;
		}
		return parsed as T;
	} catch {
		quarantine(path);
		return fallback;
	}
}

export function withDevLearningLock<T>(home: string, fn: () => T, timeoutMs = 1500): T {
	const root = devLearningRoot(home);
	mkdirSync(root, { recursive: true });
	const lockPath = join(root, "store.lock");
	const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const deadline = Date.now() + Math.max(1, timeoutMs);
	let held = false;
	while (Date.now() < deadline) {
		try {
			const fd = openSync(lockPath, "wx");
			writeFileSync(fd, token, "utf8");
			closeSync(fd);
			held = true;
			break;
		} catch {
			try {
				if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) rmSync(lockPath);
			} catch {
				void 0;
			}
			const pauseUntil = Date.now() + 8;
			while (Date.now() < pauseUntil) {
				void 0;
			}
		}
	}
	try {
		return fn();
	} finally {
		if (held) {
			try {
				if (readFileSync(lockPath, "utf8") === token) rmSync(lockPath);
			} catch {
				void 0;
			}
		}
	}
}

function pruneLearning(data: DevLearningData, now: number): void {
	for (const [key, entry] of Object.entries(data.pitfalls)) {
		if (now - entry.lastSeen > PITFALL_DECAY_MS) delete data.pitfalls[key];
	}
	const pitfalls = Object.entries(data.pitfalls).sort(
		(a, b) => b[1].count - a[1].count || b[1].lastSeen - a[1].lastSeen,
	);
	for (const [key] of pitfalls.slice(MAX_PITFALLS)) delete data.pitfalls[key];
	for (const [key, pref] of Object.entries(data.prefs)) {
		if (now - pref.lastSeen > PREF_DECAY_MS * 6) delete data.prefs[key];
	}
	const prefs = Object.entries(data.prefs).sort((a, b) => b[1].count - a[1].count || b[1].lastSeen - a[1].lastSeen);
	for (const [key] of prefs.slice(MAX_PREFS)) delete data.prefs[key];
	for (const [key, values] of Object.entries(data.params)) {
		for (const [value, entry] of Object.entries(values)) {
			if (now - entry.lastSeen > PREF_DECAY_MS * 6) delete values[value];
		}
		if (Object.keys(values).length === 0) delete data.params[key];
	}
	if (data.episodes.length > MAX_EPISODES) data.episodes.splice(0, data.episodes.length - MAX_EPISODES);
	for (const [category, entry] of Object.entries(data.classifier.categories)) {
		const ranked = Object.entries(entry.tokens).sort((a, b) => b[1] - a[1]);
		if (ranked.length > 600) {
			data.classifier.categories[category] = { docs: entry.docs, tokens: Object.fromEntries(ranked.slice(0, 600)) };
		}
	}
}

function observeParams(data: DevLearningData, text: string, now: number): void {
	for (const observation of extractParamObservations(text)) {
		let table = data.params[observation.key];
		if (!table) {
			table = {};
			data.params[observation.key] = table;
		}
		const existing = table[observation.value];
		if (existing) {
			existing.count += observation.weight;
			existing.lastSeen = now;
		} else {
			table[observation.value] = { count: observation.weight, lastSeen: now };
		}
	}
	const keys = Object.keys(data.params);
	if (keys.length > 80) {
		const ranked = keys.sort((a, b) => {
			const sum = (key: string) =>
				Object.values(data.params[key] ?? {}).reduce((total, entry) => total + entry.count, 0);
			return sum(b) - sum(a);
		});
		for (const key of ranked.slice(80)) delete data.params[key];
	}
}

function observeClassifier(data: DevLearningData, text: string): void {
	if (!isSafeLearnedText(text)) return;
	trainClassifier(data.classifier, labelUserSegment(text), text);
}

function atomicWrite(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, path);
}

export function loadDevLearning(home = homedir()): DevLearningData {
	const base = emptyData();
	const isArray = (value: unknown) => Array.isArray(value);
	const isObject = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
	const episodes = safeReadJson<DevEpisode[]>(storePath(home, "episodes.json"), [], isArray);
	const style = safeReadJson<DevLearningData["style"]>(storePath(home, "style.json"), {}, isObject);
	const pitfalls = safeReadJson<DevLearningData["pitfalls"]>(storePath(home, "pitfalls.json"), {}, isObject);
	const prefs = safeReadJson<DevLearningData["prefs"]>(storePath(home, "prefs.json"), {}, isObject);
	const bandit = safeReadJson<DevLearningData["bandit"]>(storePath(home, "bandit.json"), {}, isObject);
	const pinnedRules = safeReadJson<PinnedRule[]>(storePath(home, "rules.json"), [], isArray);
	const params = safeReadJson<DevLearningData["params"]>(storePath(home, "params.json"), {}, isObject);
	const classifier = safeReadJson<NaiveBayesModel>(
		storePath(home, "classifier.json"),
		emptyClassifier(),
		(value) =>
			isObject(value) &&
			typeof (value as { docs?: unknown }).docs === "number" &&
			isObject((value as { categories?: unknown }).categories),
	);
	return {
		episodes: Array.isArray(episodes) ? episodes : base.episodes,
		style: style && typeof style === "object" ? style : {},
		pitfalls: pitfalls && typeof pitfalls === "object" ? pitfalls : {},
		prefs: prefs && typeof prefs === "object" ? prefs : {},
		bandit: bandit && typeof bandit === "object" ? bandit : {},
		pinnedRules: Array.isArray(pinnedRules) ? pinnedRules : [],
		params: params && typeof params === "object" ? params : {},
		classifier: classifier ?? emptyClassifier(),
	};
}

export function saveDevLearning(data: DevLearningData, home = homedir()): void {
	atomicWrite(storePath(home, "episodes.json"), JSON.stringify(data.episodes.slice(-MAX_EPISODES)));
	atomicWrite(storePath(home, "style.json"), JSON.stringify(data.style));
	atomicWrite(storePath(home, "pitfalls.json"), JSON.stringify(data.pitfalls));
	atomicWrite(storePath(home, "prefs.json"), JSON.stringify(data.prefs));
	atomicWrite(storePath(home, "bandit.json"), JSON.stringify(data.bandit));
	atomicWrite(storePath(home, "rules.json"), JSON.stringify(data.pinnedRules));
	atomicWrite(storePath(home, "params.json"), JSON.stringify(data.params));
	atomicWrite(storePath(home, "classifier.json"), JSON.stringify(data.classifier));
}

export function clearDevLearning(home = homedir()): void {
	const root = devLearningRoot(home);
	withDevLearningLock(home, () => {
		for (const name of [
			"episodes.json",
			"style.json",
			"pitfalls.json",
			"prefs.json",
			"bandit.json",
			"rules.json",
			"params.json",
			"classifier.json",
		]) {
			const path = join(root, name);
			if (existsSync(path)) {
				try {
					writeFileSync(
						path,
						name === "episodes.json" || name === "rules.json"
							? "[]"
							: name === "classifier.json"
								? JSON.stringify(emptyClassifier())
								: "{}",
						"utf8",
					);
				} catch {
					void 0;
				}
			}
		}
	});
}

export function cleanEpisodeText(text: string, limit = MAX_TEXT): string {
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, limit);
}

export function normalizeErrorSignature(error: string): string {
	const first = redactSecrets(error)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!first) return "unknown";
	return first
		.toLowerCase()
		.replace(/[a-z]:\\[^\s:]+/gi, "<path>")
		.replace(/\/[^\s:]+/g, "<path>")
		.replace(/:\d+(?::\d+)?/g, ":<n>")
		.replace(/\b[0-9a-f]{7,}\b/gi, "<hex>")
		.replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
		.replace(/\s+/g, " ")
		.slice(0, 180);
}

export function detectStyleFeatures(text: string): Record<string, string> {
	const lines = text.split(/\r?\n/).filter((line) => line.includes("{") || line.includes(";") || /^\s+\S/.test(line));
	const features: Record<string, string> = {};
	if (lines.length === 0) return features;
	const indented = lines.filter((line) => /^[ \t]+\S/.test(line));
	if (indented.length === 0) return features;
	const tabs = indented.filter((line) => /^\t/.test(line)).length;
	features.indent = tabs > indented.length / 2 ? "tabs" : indented.some((line) => /^ {2}\S/.test(line)) ? "2" : "4";
	if (/"/.test(text))
		features.quotes = text.indexOf("'") === -1 || text.indexOf('"') < text.indexOf("'") ? "double" : "single";
	if (lines.some((line) => line.includes(";"))) features.semicolons = "yes";
	if (/,\s*[\]}]/.test(text)) features.trailingComma = "yes";
	return features;
}

export function observeStyle(data: DevLearningData, language: string, features: Record<string, string>): void {
	let table = data.style[language];
	if (!table) {
		table = {};
		data.style[language] = table;
	}
	for (const [rawKey, rawValue] of Object.entries(features)) {
		const key = keyFor(rawKey);
		const value = keyFor(rawValue);
		let cell = table[key];
		if (!cell) {
			cell = { counts: {}, total: 0 };
			table[key] = cell;
		}
		for (const existing of Object.keys(cell.counts)) cell.counts[existing] = (cell.counts[existing] ?? 0) * STYLE_DECAY;
		cell.total = cell.total * STYLE_DECAY + 1;
		cell.counts[value] = (cell.counts[value] ?? 0) + 1;
	}
}

function wilsonLower(successes: number, total: number, z = 1.28): number {
	if (total <= 0) return 0;
	const p = successes / total;
	const z2 = z * z;
	const denominator = 1 + z2 / total;
	const center = p + z2 / (2 * total);
	const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
	return Math.max(0, (center - margin) / denominator);
}

export function styleRules(data: DevLearningData): string[] {
	const rules: string[] = [];
	for (const [language, table] of Object.entries(data.style)) {
		const parts: string[] = [];
		for (const [feature, cell] of Object.entries(table)) {
			const entries = Object.entries(cell.counts).sort((a, b) => b[1] - a[1]);
			const top = entries[0];
			if (!top || cell.total < 6) continue;
			if (wilsonLower(top[1], cell.total) < 0.65) continue;
			parts.push(`${feature}=${top[0]}`);
		}
		if (parts.length > 0) rules.push(`${language}: ${parts.slice(0, 6).join(", ")}`);
	}
	return rules;
}

export function observeFailure(data: DevLearningData, error: string, now = Date.now()): string {
	const signature = normalizeErrorSignature(error);
	const key = keyFor(signature);
	const existing = data.pitfalls[key];
	if (existing) {
		existing.count += 1;
		existing.lastSeen = now;
		if (existing.sample === "") existing.sample = cleanEpisodeText(error, 200);
	} else {
		data.pitfalls[key] = {
			signature,
			sample: cleanEpisodeText(error, 200),
			count: 1,
			successes: 0,
			lastSeen: now,
		};
	}
	return signature;
}

export function extractPromptPrefs(data: DevLearningData, text: string, now = Date.now()): void {
	const parts = redactSecrets(text)
		.split(/\r?\n|(?<=[.!?。！？；;])\s+/u)
		.map((part) => part.replace(/\s+/g, " ").trim())
		.filter((part) => part.length >= 4 && part.length <= 160);
	for (const part of parts) {
		if (
			!/(\b(?:always|never|prefer|remember|avoid|must|use|don't|do not|please|should)\b|不要|别|请|记住|以后|必须|优先|总是|永远|避免|应该)/iu.test(
				part,
			)
		) {
			continue;
		}
		const textOut = part.slice(0, 160);
		if (!isSafeLearnedText(textOut)) continue;
		const rawKey = textOut
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, " ")
			.trim();
		if (!rawKey) continue;
		const key = keyFor(rawKey);
		const existing = data.prefs[key];
		if (existing) {
			existing.count += 1;
			existing.lastSeen = now;
			existing.text = textOut;
		} else {
			data.prefs[key] = { text: textOut, count: 1, lastSeen: now };
		}
	}
	for (const [key, pref] of Object.entries(data.prefs)) {
		if (now - pref.lastSeen > PREF_DECAY_MS * 6) delete data.prefs[key];
	}
	const ranked = Object.entries(data.prefs).sort((a, b) => b[1].count - a[1].count || b[1].lastSeen - a[1].lastSeen);
	for (const [key] of ranked.slice(MAX_PREFS)) delete data.prefs[key];
}

export function armForContext(prompt: string): string {
	const lower = prompt.toLowerCase();
	const kind = /\b(explain|why|what|how|review|分析|为什么|怎么|解释)/iu.test(lower) ? "answer" : "change";
	const scale = /\b(every|all|entire|refactor|rewrite|migrate|所有|全部|重构|迁移)/iu.test(lower)
		? "complex"
		: prompt.length < 140
			? "small"
			: "standard";
	const error = /\b(error|fail|exception|bug|报错|失败|异常)/iu.test(lower) ? "err" : "ok";
	return `${kind}:${scale}:${error}`;
}

export function seededUnit(seed: string): number {
	const hex = createHash("sha256").update(seed).digest("hex").slice(0, 8);
	return Number.parseInt(hex, 16) / 0xffffffff;
}

const PROBE_BASE_RATE = 0.25;
const PROBE_MAX_BACKOFF = 16;
const SWITCH_MARGIN = 0.02;
const WARMUP_TRIALS = 2;

function armMean(cell: BanditCell): number {
	return cell.alpha / Math.max(1e-9, cell.alpha + cell.beta);
}

function armTrials(cell: BanditCell): number {
	return Math.max(0, cell.alpha + cell.beta - 2);
}

export function selectStrategy(data: DevLearningData, prompt: string, seed: string): DevStrategyArm {
	const ctx = keyFor(armForContext(prompt));
	let table = data.bandit[ctx];
	if (!table) {
		table = {};
		data.bandit[ctx] = table;
	}
	const cells: Array<{ arm: DevStrategyArm; cell: BanditCell; mean: number; trials: number }> = [];
	for (let i = 0; i < DEV_STRATEGY_ARMS.length; i++) {
		const arm = DEV_STRATEGY_ARMS[i] as DevStrategyArm;
		let cell = table[arm];
		if (!cell) {
			cell = { alpha: 1, beta: 1 };
			table[arm] = cell;
		}
		cells.push({ arm, cell, mean: armMean(cell), trials: armTrials(cell) });
	}
	let leader = cells[0] as (typeof cells)[number];
	for (const entry of cells) {
		const entryScore = entry.mean - (entry.trials < WARMUP_TRIALS ? 0.25 : 0);
		const leaderScore = leader.mean - (leader.trials < WARMUP_TRIALS ? 0.25 : 0);
		if (entryScore > leaderScore) leader = entry;
	}
	for (const entry of cells) {
		if (entry === leader) continue;
		const challengerUsable = entry.trials >= WARMUP_TRIALS && entry.mean > leader.mean + SWITCH_MARGIN;
		if (challengerUsable) {
			leader = entry;
			break;
		}
	}
	const weights: number[] = [];
	const units: number[] = [];
	let totalWeight = 0;
	for (let i = 0; i < cells.length; i++) {
		const entry = cells[i] as (typeof cells)[number];
		let weight: number;
		if (entry === leader) {
			weight = 1;
		} else if (entry.trials < WARMUP_TRIALS) {
			weight = 2;
		} else {
			const ratio = Math.max(1, leader.mean / Math.max(0.05, entry.mean));
			const backoff = Math.min(PROBE_MAX_BACKOFF, ratio);
			weight = PROBE_BASE_RATE / backoff;
		}
		weights.push(weight);
		units.push(seededUnit(`${seed}:${ctx}:${entry.arm}:${i}`));
		totalWeight += weight;
	}
	let roll = seededUnit(`${seed}:${ctx}:roll`) * totalWeight;
	for (let i = 0; i < cells.length; i++) {
		roll -= weights[i] ?? 0;
		if (roll <= 0) return (cells[i] as (typeof cells)[number]).arm;
	}
	return leader.arm;
}

export function rewardStrategy(data: DevLearningData, prompt: string, arm: DevStrategyArm, reward: number): void {
	const ctx = keyFor(armForContext(prompt));
	let table = data.bandit[ctx];
	if (!table) {
		table = {};
		data.bandit[ctx] = table;
	}
	let cell = table[arm];
	if (!cell) {
		cell = { alpha: 1, beta: 1 };
		table[arm] = cell;
	}
	const clamped = Math.max(0, Math.min(1, reward));
	cell.alpha += clamped;
	cell.beta += 1 - clamped;
}

function tokenOverlap(a: string, b: string): number {
	const left = new Set(a.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
	if (left.size === 0) return 0;
	const right = new Set(b.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
	let hit = 0;
	for (const token of left) if (right.has(token)) hit++;
	return hit / Math.sqrt(left.size * Math.max(1, right.size));
}

export interface DevPlaybookPlan {
	text: string;
	arm: DevStrategyArm | undefined;
}

export function buildDevPlaybookPlan(
	agent: string,
	query: string,
	options: { home?: string; budgetChars?: number } = {},
): DevPlaybookPlan {
	if (!devGateEnabled()) return { text: "", arm: undefined };
	const data = loadDevLearning(options.home ?? homedir());
	const budget = options.budgetChars ?? 900;
	const lines: string[] = [];
	for (const rule of data.pinnedRules) {
		if (!isSafeLearnedText(rule.text)) continue;
		const line = `- rule (${rule.kind}): ${rule.text}`;
		if (lines.join("\n").length + line.length > budget) break;
		lines.push(line);
	}
	for (const rule of styleRules(data)) {
		if (lines.join("\n").length + rule.length > budget) break;
		lines.push(`- style: ${rule}`);
	}
	const pitfalls = Object.values(data.pitfalls)
		.sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
		.slice(0, 24);
	for (const entry of pitfalls) {
		if (!isSafeLearnedText(entry.signature)) continue;
		const line = `- pitfall (${entry.count}x): when "${entry.signature}" appears, check the prior fix before retrying.`;
		if (lines.join("\n").length + line.length > budget) break;
		if (entry.count >= 2 || tokenOverlap(entry.signature, query) > 0.08) lines.push(line);
	}
	const prefs = Object.values(data.prefs)
		.sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
		.slice(0, 40);
	for (const [key, table] of Object.entries(data.params)) {
		const top = Object.entries(table).sort((a, b) => b[1].count - a[1].count || b[1].lastSeen - a[1].lastSeen)[0];
		if (!top || top[1].count < 2 || !isSafeLearnedText(`${key}:${top[0]}`)) continue;
		const line = `- param ${key}: ${top[0]} (${top[1].count}x)`;
		if (lines.join("\n").length + line.length > budget) break;
		lines.push(line);
	}
	for (const pref of prefs) {
		if (!isSafeLearnedText(pref.text)) continue;
		const line = `- user preference: ${pref.text}`;
		if (lines.join("\n").length + line.length > budget) break;
		if (pref.count >= 2 || tokenOverlap(pref.text, query) > 0.08) lines.push(line);
	}
	const arm = selectStrategy(data, query, `${agent}:${query.slice(0, 64)}`);
	const armLine = `- preferred approach for this context: ${arm}`;
	if (lines.join("\n").length + armLine.length <= budget) lines.push(armLine);
	if (lines.length === 0) return { text: "", arm };
	return { text: `# Internal playbook\n${lines.join("\n")}`, arm };
}

export function buildDevPlaybook(
	agent: string,
	query: string,
	options: { home?: string; budgetChars?: number } = {},
): string {
	return buildDevPlaybookPlan(agent, query, options).text;
}

export function recordDevRun(input: {
	home?: string;
	agent: string;
	prompt: string;
	report: string;
	reason: string;
	signals?: string[];
	arm?: DevStrategyArm;
	trackStrategy?: boolean;
	trackPrefs?: boolean;
	styleSamples?: Array<{ lang: string; text: string }>;
	failureTexts?: string[];
}): { recorded: boolean; arm?: DevStrategyArm } {
	if (!devGateEnabled()) return { recorded: false };
	const home = input.home ?? homedir();
	return withDevLearningLock(home, () => {
		const data = loadDevLearning(home);
		const prompt = cleanEpisodeText(input.prompt, 600);
		const report = cleanEpisodeText(input.report, 900);
		const signals = input.signals ?? [];
		const ok = input.reason === "completed" && !/\b(fail(?:ed|ure)?|error|exception)\b/i.test(input.report);
		const trackStrategy = input.trackStrategy !== false;
		const arm = input.arm ?? (trackStrategy ? selectStrategy(data, prompt, `${input.agent}:${Date.now()}`) : undefined);
		if (trackStrategy && arm) rewardStrategy(data, input.prompt, arm, ok ? 1 : 0.15);
		for (const sample of input.styleSamples ?? []) {
			observeStyle(data, sample.lang, detectStyleFeatures(sample.text));
		}
		for (const failure of input.failureTexts ?? []) observeFailure(data, failure);
		const codeBlocks = [...input.report.matchAll(/```[\w-]*\r?\n([\s\S]*?)```/g)].map((match) => match[1] ?? "");
		for (const block of codeBlocks) {
			if (block.trim().length > 0 && block.length < 8000) {
				observeStyle(data, /\b(tsx?|typescript)\b/i.test(input.report) ? "ts" : "code", detectStyleFeatures(block));
			}
		}
		for (const signal of signals) {
			if (signal.includes(": error")) observeFailure(data, signal);
		}
		if (input.reason !== "completed") observeFailure(data, `${input.reason}: ${input.report.slice(0, 120)}`);
		if (input.trackPrefs !== false) {
			extractPromptPrefs(data, input.prompt);
			observeParams(data, input.prompt, Date.now());
			observeClassifier(data, input.prompt);
		}
		data.episodes.push({
			id: `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
			at: new Date().toISOString(),
			agent: input.agent,
			prompt,
			report,
			reason: input.reason,
			signals,
		});
		pruneLearning(data, Date.now());
		saveDevLearning(data, home);
		return { recorded: true, arm };
	});
}

export function recordDevUserMessage(home: string | undefined, text: string): void {
	if (!devGateEnabled()) return;
	const root = home ?? homedir();
	withDevLearningLock(root, () => {
		const data = loadDevLearning(root);
		extractPromptPrefs(data, text);
		observeParams(data, text, Date.now());
		observeClassifier(data, text);
		pruneLearning(data, Date.now());
		saveDevLearning(data, root);
	});
}

export function classifyDevText(home: string, text: string): { category: string; confidence: number } {
	const data = loadDevLearning(home);
	const result = classifyText(data.classifier, text);
	return { category: result.category, confidence: result.confidence };
}

export function devLearningSummary(home = homedir()): string {
	const data = loadDevLearning(home);
	return [
		`episodes: ${data.episodes.length}`,
		`style rules: ${styleRules(data).length}`,
		`pitfalls: ${Object.keys(data.pitfalls).length}`,
		`prompt preferences: ${Object.keys(data.prefs).length}`,
		`bandit contexts: ${Object.keys(data.bandit).length}`,
		`params: ${Object.keys(data.params).length}`,
		`classifier docs: ${data.classifier.docs}`,
	].join(" · ");
}

interface RecorderMessage {
	role?: string;
	content?: unknown;
}

function recorderText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type?: string; text?: string } => block !== null && typeof block === "object")
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("\n");
}

export interface DevSessionRecorder {
	observe(event: {
		type: string;
		callId?: string;
		toolName?: string;
		input?: unknown;
		result?: { isError?: boolean; content?: unknown };
		reason?: string;
		errorMessage?: string;
		messages?: unknown[];
	}): void;
	reset(): void;
}

export function createDevSessionRecorder(
	options: { home?: string; agent?: string; trackPrefs?: boolean } = {},
): DevSessionRecorder {
	const calls = new Map<string, unknown>();
	let signals: string[] = [];
	let failures: string[] = [];
	let styleSamples: Array<{ lang: string; text: string }> = [];
	const langFor = (path: string): string => {
		const lower = path.toLowerCase();
		if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "ts";
		if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs")) return "js";
		if (lower.endsWith(".py")) return "py";
		if (lower.endsWith(".rs")) return "rs";
		if (lower.endsWith(".go")) return "go";
		if (lower.endsWith(".json")) return "json";
		return "code";
	};
	const reset = () => {
		calls.clear();
		signals = [];
		failures = [];
		styleSamples = [];
	};
	return {
		reset,
		observe(event) {
			if (!devGateEnabled()) return;
			if (event.type === "tool_execution_start" && event.callId) {
				calls.set(event.callId, event.input);
				return;
			}
			if (event.type === "tool_execution_end") {
				const failed = event.result?.isError === true;
				signals.push(`${event.toolName ?? "tool"}: ${failed ? "error" : "ok"}`);
				if (failed) {
					const text = recorderText(event.result?.content);
					if (text.trim()) failures.push(text.slice(0, 300));
				} else if (event.toolName === "Write" || event.toolName === "Edit") {
					const input = event.callId ? calls.get(event.callId) : undefined;
					if (input && typeof input === "object") {
						const record = input as { file_path?: unknown; content?: unknown; new_string?: unknown };
						const path = typeof record.file_path === "string" ? record.file_path : "";
						const body =
							event.toolName === "Write"
								? typeof record.content === "string"
									? record.content
									: ""
								: typeof record.new_string === "string"
									? record.new_string
									: "";
						if (path && body) styleSamples.push({ lang: langFor(path), text: body.slice(0, 4000) });
					}
				}
				if (event.callId) calls.delete(event.callId);
				return;
			}
			if (event.type === "agent_end") {
				const messages = (event.messages ?? []) as RecorderMessage[];
				let prompt = "";
				let report = "";
				for (let i = messages.length - 1; i >= 0; i--) {
					const message = messages[i];
					if (!report && message?.role === "assistant") report = recorderText(message.content);
					if (!prompt && message?.role === "user") prompt = recorderText(message.content);
					if (prompt && report) break;
				}
				if (prompt.trim()) {
					try {
						recordDevRun({
							home: options.home,
							agent: options.agent ?? "main",
							prompt,
							report,
							reason: event.reason ?? "completed",
							signals,
							trackStrategy: false,
							trackPrefs: options.trackPrefs,
							styleSamples,
							failureTexts: failures,
						});
					} catch {
						void 0;
					}
				}
				reset();
			}
		},
	};
}
