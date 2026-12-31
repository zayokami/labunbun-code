import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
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
	emptyFtrlClassifier,
	emptyFtrlModel,
	type FtrlModel,
	type FtrlMulticlass,
	ftrlClassify,
	ftrlFeatures,
	ftrlModelStats,
	ftrlPredict,
	ftrlTrain,
	ftrlUpdate,
	normalizeFtrlClassifier,
	normalizeFtrlModel,
} from "./dev-ftrl.ts";
import {
	classifyText,
	emptyClassifier,
	evaluateCondition,
	extractParamObservations,
	labelUserSegment,
	loadHeuristicStore,
	type NaiveBayesModel,
	recordRuleOutcome,
	tokenize,
	trainClassifier,
} from "./dev-heuristics.ts";
import { devGateEnabled } from "./dev-seats.ts";
import { removeSqliteStore, type SqliteSyncSection, sqliteStoreExists, syncLearningToSqlite } from "./dev-store.ts";
import { episodeFeatures } from "./dev-tree.ts";

export interface DevEpisode {
	id: string;
	at: string;
	agent: string;
	prompt: string;
	report: string;
	reason: string;
	signals: string[];
	arm?: string;
	ok?: boolean;
	durationMs?: number;
	tokens?: number;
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

export type DevLearningSection =
	| "episodes"
	| "style"
	| "pitfalls"
	| "prefs"
	| "bandit"
	| "pinnedRules"
	| "params"
	| "classifier"
	| "ftrl"
	| "armFtrl";

export interface DevLearningData {
	episodes: DevEpisode[];
	style: Record<string, Record<string, StyleCell>>;
	pitfalls: Record<string, PitfallEntry>;
	prefs: Record<string, PromptPref>;
	bandit: Record<string, Record<string, BanditCell>>;
	pinnedRules: PinnedRule[];
	params: Record<string, Record<string, ParamEntry>>;
	classifier: NaiveBayesModel;
	ftrl: FtrlMulticlass;
	armFtrl: Record<string, FtrlModel>;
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
	if (!held) throw new Error("dev learning store is locked");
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
	const safe = cleanEpisodeText(text, 4000);
	if (safe.length < 3 || !isSafeLearnedText(safe)) return;
	const label = labelUserSegment(safe);
	trainClassifier(data.classifier, label, safe);
	if (!data.ftrl || typeof data.ftrl !== "object" || !data.ftrl.models) data.ftrl = emptyFtrlClassifier();
	ftrlTrain(data.ftrl, label, safe);
}

function atomicWrite(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, path);
}

export interface LoadDevLearningOptions {
	episodes?: boolean;
	classifier?: boolean;
	sections?: readonly DevLearningSection[];
}

export function loadDevLearning(home = homedir(), options: LoadDevLearningOptions = {}): DevLearningData {
	const includeSection = (section: DevLearningSection): boolean =>
		!options.sections || options.sections.includes(section);
	const includeEpisodes = includeSection("episodes") && options.episodes !== false;
	const includeClassifier = includeSection("classifier") && options.classifier !== false;
	const includeFtrl = includeSection("ftrl") && options.classifier !== false;
	const isArray = (value: unknown) => Array.isArray(value);
	const isObject = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
	const episodes = includeEpisodes ? safeReadJson<DevEpisode[]>(storePath(home, "episodes.json"), [], isArray) : [];
	const style = includeSection("style")
		? safeReadJson<DevLearningData["style"]>(storePath(home, "style.json"), {}, isObject)
		: {};
	const pitfalls = includeSection("pitfalls")
		? safeReadJson<DevLearningData["pitfalls"]>(storePath(home, "pitfalls.json"), {}, isObject)
		: {};
	const prefs = includeSection("prefs")
		? safeReadJson<DevLearningData["prefs"]>(storePath(home, "prefs.json"), {}, isObject)
		: {};
	const bandit = includeSection("bandit")
		? safeReadJson<DevLearningData["bandit"]>(storePath(home, "bandit.json"), {}, isObject)
		: {};
	const pinnedRules = includeSection("pinnedRules")
		? safeReadJson<PinnedRule[]>(storePath(home, "rules.json"), [], isArray)
		: [];
	const params = includeSection("params")
		? safeReadJson<DevLearningData["params"]>(storePath(home, "params.json"), {}, isObject)
		: {};
	const classifier = includeClassifier
		? safeReadJson<NaiveBayesModel>(
				storePath(home, "classifier.json"),
				emptyClassifier(),
				(value) =>
					isObject(value) &&
					typeof (value as { docs?: unknown }).docs === "number" &&
					isObject((value as { categories?: unknown }).categories),
			)
		: emptyClassifier();
	const ftrl = includeFtrl
		? safeReadJson<FtrlMulticlass>(storePath(home, "ftrl.json"), emptyFtrlClassifier(), isObject)
		: emptyFtrlClassifier();
	const armFtrlRaw =
		includeSection("armFtrl") && options.classifier !== false
			? safeReadJson<Record<string, unknown>>(storePath(home, "arm-ftrl.json"), {}, isObject)
			: {};
	const cleanArmFtrl: Record<string, FtrlModel> = {};
	if (isObject(armFtrlRaw)) {
		for (const arm of DEV_STRATEGY_ARMS) {
			const normalized = normalizeFtrlModel(armFtrlRaw[arm]);
			if (normalized) cleanArmFtrl[arm] = normalized;
		}
	}
	const isRecord = (value: unknown): value is Record<string, unknown> =>
		value !== null && typeof value === "object" && !Array.isArray(value);
	const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
	const cleanEpisodes = Array.isArray(episodes)
		? episodes
				.filter((entry): entry is DevEpisode => isRecord(entry) && typeof entry.id === "string")
				.map((entry) => ({
					id: entry.id,
					at: typeof entry.at === "string" ? entry.at : "",
					agent: typeof entry.agent === "string" ? entry.agent : "",
					prompt: typeof entry.prompt === "string" ? entry.prompt.slice(0, 1200) : "",
					report: typeof entry.report === "string" ? entry.report.slice(0, 1200) : "",
					reason: typeof entry.reason === "string" ? entry.reason : "",
					signals: Array.isArray(entry.signals)
						? entry.signals.filter((signal): signal is string => typeof signal === "string").slice(0, 50)
						: [],
					...(typeof entry.arm === "string" && (DEV_STRATEGY_ARMS as readonly string[]).includes(entry.arm)
						? { arm: entry.arm }
						: {}),
					...(typeof entry.ok === "boolean" ? { ok: entry.ok } : {}),
					...(finite(entry.durationMs) && entry.durationMs >= 0 ? { durationMs: entry.durationMs } : {}),
					...(finite(entry.tokens) && entry.tokens >= 0 ? { tokens: entry.tokens } : {}),
				}))
		: [];
	const cleanStyle: DevLearningData["style"] = {};
	if (isRecord(style)) {
		for (const [language, table] of Object.entries(style)) {
			if (!isRecord(table)) continue;
			const cleanTable: Record<string, StyleCell> = {};
			for (const [feature, cell] of Object.entries(table)) {
				if (!isRecord(cell) || !finite(cell.total) || !isRecord(cell.counts)) continue;
				const counts: Record<string, number> = {};
				for (const [value, count] of Object.entries(cell.counts)) {
					if (finite(count) && count >= 0) counts[value] = count;
				}
				cleanTable[feature] = { counts, total: cell.total };
			}
			if (Object.keys(cleanTable).length > 0) cleanStyle[language] = cleanTable;
		}
	}
	const cleanPitfalls: DevLearningData["pitfalls"] = {};
	if (isRecord(pitfalls)) {
		for (const [key, value] of Object.entries(pitfalls)) {
			if (isRecord(value) && typeof value.signature === "string" && finite(value.count) && finite(value.lastSeen)) {
				cleanPitfalls[key] = {
					signature: value.signature,
					sample: typeof value.sample === "string" ? value.sample : "",
					count: value.count,
					successes: finite(value.successes) ? value.successes : 0,
					lastSeen: value.lastSeen,
				};
			}
		}
	}
	const cleanPrefs: DevLearningData["prefs"] = {};
	if (isRecord(prefs)) {
		for (const [key, value] of Object.entries(prefs)) {
			if (isRecord(value) && typeof value.text === "string" && finite(value.count) && finite(value.lastSeen)) {
				cleanPrefs[key] = { text: value.text, count: value.count, lastSeen: value.lastSeen };
			}
		}
	}
	const cleanParams: DevLearningData["params"] = {};
	if (isRecord(params)) {
		for (const [key, table] of Object.entries(params)) {
			if (!isRecord(table)) continue;
			const cleanTable: Record<string, ParamEntry> = {};
			for (const [value, entry] of Object.entries(table)) {
				if (isRecord(entry) && finite(entry.count) && finite(entry.lastSeen)) {
					cleanTable[value] = { count: entry.count, lastSeen: entry.lastSeen };
				}
			}
			if (Object.keys(cleanTable).length > 0) cleanParams[key] = cleanTable;
		}
	}
	const cleanBandit: DevLearningData["bandit"] = {};
	if (isRecord(bandit)) {
		for (const [ctx, table] of Object.entries(bandit)) {
			if (!isRecord(table)) continue;
			const cleanTable: Record<string, BanditCell> = {};
			for (const [arm, cell] of Object.entries(table)) {
				if (isRecord(cell) && finite(cell.alpha) && finite(cell.beta) && cell.alpha >= 0 && cell.beta >= 0) {
					cleanTable[arm] = { alpha: cell.alpha, beta: cell.beta };
				}
			}
			if (Object.keys(cleanTable).length > 0) cleanBandit[ctx] = cleanTable;
		}
	}
	const cleanRules = Array.isArray(pinnedRules)
		? pinnedRules.filter(
				(rule): rule is PinnedRule =>
					isRecord(rule) &&
					typeof rule.id === "string" &&
					typeof rule.kind === "string" &&
					typeof rule.text === "string" &&
					finite(rule.createdAt) &&
					isSafeLearnedText(rule.text),
			)
		: [];
	let cleanClassifier = emptyClassifier();
	if (classifier && isRecord(classifier) && finite(classifier.docs) && isRecord(classifier.categories)) {
		const categories: NaiveBayesModel["categories"] = {};
		for (const [category, entry] of Object.entries(classifier.categories)) {
			if (isRecord(entry) && finite(entry.docs) && isRecord(entry.tokens)) {
				const tokens: Record<string, number> = {};
				for (const [token, count] of Object.entries(entry.tokens)) {
					if (finite(count) && count >= 0 && token.length <= 64) tokens[token] = count;
				}
				if (Object.keys(tokens).length > 0) categories[category] = { docs: entry.docs, tokens };
			}
		}
		cleanClassifier = { docs: classifier.docs, categories };
	}
	return {
		episodes: cleanEpisodes,
		style: cleanStyle,
		pitfalls: cleanPitfalls,
		prefs: cleanPrefs,
		bandit: cleanBandit,
		pinnedRules: cleanRules,
		params: cleanParams,
		classifier: cleanClassifier,
		ftrl: normalizeFtrlClassifier(ftrl),
		armFtrl: cleanArmFtrl,
	};
}

const SQLITE_SECTIONS = new Set<DevLearningSection>([
	"episodes",
	"prefs",
	"pitfalls",
	"params",
	"bandit",
	"pinnedRules",
	"classifier",
	"ftrl",
]);

export function saveDevLearning(
	data: DevLearningData,
	home = homedir(),
	options: { only?: readonly DevLearningSection[] } = {},
): void {
	const only = options.only ? new Set(options.only) : undefined;
	const write = (section: DevLearningSection, name: string, text: () => string): void => {
		if (only && !only.has(section)) return;
		atomicWrite(storePath(home, name), text());
	};
	write("episodes", "episodes.json", () => JSON.stringify(data.episodes.slice(-MAX_EPISODES)));
	write("style", "style.json", () => JSON.stringify(data.style));
	write("pitfalls", "pitfalls.json", () => JSON.stringify(data.pitfalls));
	write("prefs", "prefs.json", () => JSON.stringify(data.prefs));
	write("bandit", "bandit.json", () => JSON.stringify(data.bandit));
	write("pinnedRules", "rules.json", () => JSON.stringify(data.pinnedRules));
	write("params", "params.json", () => JSON.stringify(data.params));
	write("classifier", "classifier.json", () => JSON.stringify(data.classifier));
	write("ftrl", "ftrl.json", () => JSON.stringify(data.ftrl ?? emptyFtrlClassifier()));
	write("armFtrl", "arm-ftrl.json", () => JSON.stringify(data.armFtrl ?? {}));
	const sqliteSections = only
		? ([...only].filter((section) => SQLITE_SECTIONS.has(section)) as SqliteSyncSection[])
		: undefined;
	if (only && sqliteSections && sqliteSections.length === 0) return;
	const root = devLearningRoot(home);
	try {
		const existing = sqliteStoreExists(root);
		const snapshot = {
			...data,
			classifierDocs: data.classifier?.docs ?? 0,
			ftrlDocs: data.ftrl?.docs ?? 0,
		};
		syncLearningToSqlite(root, snapshot, existing && sqliteSections ? { only: sqliteSections } : undefined);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!/not a database|malformed|SQLITE_NOTADB|unsupported file format|file is encrypted/i.test(message)) return;
		try {
			removeSqliteStore(root);
			const full = loadDevLearning(home);
			syncLearningToSqlite(root, {
				...full,
				classifierDocs: full.classifier?.docs ?? 0,
				ftrlDocs: full.ftrl?.docs ?? 0,
			});
		} catch {
			void 0;
		}
	}
}

export function repairDevSqliteMirror(home = homedir()): boolean {
	const root = devLearningRoot(home);
	const full = loadDevLearning(home);
	removeSqliteStore(root);
	syncLearningToSqlite(root, {
		...full,
		classifierDocs: full.classifier?.docs ?? 0,
		ftrlDocs: full.ftrl?.docs ?? 0,
	});
	return true;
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
			"ftrl.json",
			"arm-ftrl.json",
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
								: name === "ftrl.json"
									? JSON.stringify(emptyFtrlClassifier())
									: "{}",
						"utf8",
					);
				} catch {
					void 0;
				}
			}
		}
		for (const name of ["heuristics.json", "distill.json"]) {
			try {
				rmSync(join(root, name), { force: true });
			} catch {
				void 0;
			}
		}
		for (const name of ["proposals", "compiled"]) {
			try {
				rmSync(join(root, name), { recursive: true, force: true });
			} catch {
				void 0;
			}
		}
		try {
			for (const name of readdirSync(root)) {
				if (name.includes(".corrupt-")) rmSync(join(root, name), { force: true });
			}
		} catch {
			void 0;
		}
		removeSqliteStore(root);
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
	const prose = redactSecrets(text)
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`\n]*`/g, " ");
	const parts = prose
		.split(/\r?\n|(?<=[。！？；;])|(?<=[.!?])\s+/u)
		.map((part) => part.replace(/\s+/g, " ").trim())
		.filter((part) => part.length >= 4 && part.length <= 160);
	const persistent =
		/(\b(?:always|never|prefer|remember|avoid|must|don't|do not|from now on|by default|unless i ask)\b|以后|今后|永远|总是|不要|别用|别再|记住|必须|优先|避免|默认|除非我)/iu;
	const oneOff = /^(?:please\s+)?(?:fix|debug|check|review|run|open|show|explain|帮我|请|麻烦)(?:\s|$)/iu;
	for (const part of parts) {
		if (!persistent.test(part)) continue;
		if (oneOff.test(part) && !/(不要|别|记住|以后|永远|总是|避免|always|never|prefer|avoid|remember)/iu.test(part))
			continue;
		if (/[?？]$/.test(part)) continue;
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
			const incoming = new Set(tokenize(textOut));
			let merged = false;
			for (const pref of Object.values(data.prefs)) {
				if (!pref || typeof pref.text !== "string") continue;
				const current = new Set(tokenize(pref.text));
				if (current.size === 0 || incoming.size === 0) continue;
				let hit = 0;
				for (const token of incoming) if (current.has(token)) hit++;
				const similarity = hit / (incoming.size + current.size - hit);
				if (similarity < 0.82) continue;
				pref.count += 1;
				pref.lastSeen = now;
				pref.text = textOut;
				merged = true;
				break;
			}
			if (!merged) data.prefs[key] = { text: textOut, count: 1, lastSeen: now };
		}
	}
	for (const [key, pref] of Object.entries(data.prefs)) {
		if (now - pref.lastSeen > PREF_DECAY_MS * 6) delete data.prefs[key];
	}
	const ranked = Object.entries(data.prefs).sort((a, b) => b[1].count - a[1].count || b[1].lastSeen - a[1].lastSeen);
	for (const [key] of ranked.slice(MAX_PREFS)) delete data.prefs[key];
}

function hasArmKeyword(text: string, words: string, cjk: string): boolean {
	return new RegExp(`\\b(?:${words})\\b`, "iu").test(text) || new RegExp(cjk, "u").test(text);
}

export function armForContext(prompt: string): string {
	const lower = prompt.toLowerCase();
	const kind = hasArmKeyword(lower, "explain|why|what|how|review", "分析|为什么|怎么|解释|审查") ? "answer" : "change";
	const scale = hasArmKeyword(lower, "every|all|entire|refactor|rewrite|migrate", "所有|全部|重构|迁移")
		? "complex"
		: prompt.length < 140
			? "small"
			: "standard";
	const error = hasArmKeyword(lower, "error|fail|exception|bug", "报错|失败|异常") ? "err" : "ok";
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

const ARM_FTRL_MIN_UPDATES = 3;
const ARM_FTRL_WEIGHT = 0.35;

function armFeatures(prompt: string): string[] {
	const context = armForContext(prompt);
	const features = [`ctx:${context}`];
	for (const feature of ftrlFeatures(prompt, "arm")) {
		if (feature === "~bias") continue;
		features.push(feature);
	}
	return features;
}

export function observeStrategyOutcome(data: DevLearningData, prompt: string, arm: DevStrategyArm, ok: boolean): void {
	if (!data.armFtrl || typeof data.armFtrl !== "object") data.armFtrl = {};
	const model = data.armFtrl[arm] ?? emptyFtrlModel();
	ftrlUpdate(model, armFeatures(prompt), ok ? 1 : 0);
	data.armFtrl[arm] = model;
}

export function selectStrategy(data: DevLearningData, prompt: string, seed: string): DevStrategyArm {
	const ctx = keyFor(armForContext(prompt));
	let table = data.bandit[ctx];
	if (!table) {
		table = {};
		data.bandit[ctx] = table;
	}
	const armModels = data.armFtrl && typeof data.armFtrl === "object" ? data.armFtrl : {};
	let features: string[] | undefined;
	const cells: Array<{ arm: DevStrategyArm; cell: BanditCell; mean: number; score: number; trials: number }> = [];
	for (let i = 0; i < DEV_STRATEGY_ARMS.length; i++) {
		const arm = DEV_STRATEGY_ARMS[i] as DevStrategyArm;
		let cell = table[arm];
		if (!cell) {
			cell = { alpha: 1, beta: 1 };
			table[arm] = cell;
		}
		const mean = armMean(cell);
		const model = armModels[arm];
		let score = mean;
		if (model && model.updates >= ARM_FTRL_MIN_UPDATES) {
			features ??= armFeatures(prompt);
			const predicted = ftrlPredict(model, features);
			score = mean * (1 - ARM_FTRL_WEIGHT) + predicted * ARM_FTRL_WEIGHT;
		}
		cells.push({ arm, cell, mean, score, trials: armTrials(cell) });
	}
	let leader = cells[0] as (typeof cells)[number];
	for (const entry of cells) {
		const entryScore = entry.score - (entry.trials < WARMUP_TRIALS ? 0.25 : 0);
		const leaderScore = leader.score - (leader.trials < WARMUP_TRIALS ? 0.25 : 0);
		if (entryScore > leaderScore) leader = entry;
	}
	for (const entry of cells) {
		if (entry === leader) continue;
		const challengerUsable = entry.trials >= WARMUP_TRIALS && entry.score > leader.score + SWITCH_MARGIN;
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
			const ratio = Math.max(1, leader.score / Math.max(0.05, entry.score));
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

function overlapTokens(text: string, queryTokens: ReadonlySet<string>): number {
	const left = new Set(tokenize(text));
	if (left.size === 0 || queryTokens.size === 0) return 0;
	let hit = 0;
	for (const token of left) if (queryTokens.has(token)) hit++;
	return hit / Math.sqrt(left.size * queryTokens.size);
}

const PARAM_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const RECENCY_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;

export interface RankedParam {
	value: string;
	count: number;
	lastSeen: number;
	score: number;
}

export function rankParamValues(table: Record<string, ParamEntry>, now = Date.now()): RankedParam[] {
	const out: RankedParam[] = [];
	for (const [value, entry] of Object.entries(table)) {
		if (!entry || !Number.isFinite(entry.count) || entry.count <= 0) continue;
		const age = Math.max(0, now - (Number.isFinite(entry.lastSeen) ? entry.lastSeen : 0));
		const decay = 0.5 ** (age / PARAM_HALF_LIFE_MS);
		out.push({
			value,
			count: entry.count,
			lastSeen: entry.lastSeen,
			score: entry.count * decay + entry.count * 0.001,
		});
	}
	out.sort(
		(a, b) =>
			b.score - a.score ||
			b.count - a.count ||
			b.lastSeen - a.lastSeen ||
			(a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
	);
	return out;
}

export type DevPlaybookKind = "rule" | "style" | "preference" | "pitfall" | "param" | "arm";

export interface DevPlaybookItem {
	kind: DevPlaybookKind;
	line: string;
	score: number;
	relevance: number;
}

export interface DevPlaybookPlan {
	text: string;
	arm: DevStrategyArm | undefined;
	items?: DevPlaybookItem[];
}

const PLAYBOOK_KIND_ORDER: Record<DevPlaybookKind, number> = {
	rule: 0,
	style: 1,
	preference: 2,
	pitfall: 3,
	param: 4,
	arm: 5,
};

export function rankPlaybookItems(
	data: DevLearningData,
	query: string,
	options: { now?: number } = {},
): DevPlaybookItem[] {
	const now = options.now ?? Date.now();
	const recency = (lastSeen: number): number =>
		Number.isFinite(lastSeen) ? 0.5 ** (Math.max(0, now - lastSeen) / RECENCY_HALF_LIFE_MS) : 0;
	const items: DevPlaybookItem[] = [];
	const queryTokens = new Set(tokenize(query));
	for (const rule of data.pinnedRules) {
		if (!isSafeLearnedText(rule.text)) continue;
		const relevance = overlapTokens(rule.text, queryTokens);
		items.push({
			kind: "rule",
			line: `- rule (${rule.kind}): ${rule.text}`,
			score: 1000 + relevance * 50,
			relevance,
		});
	}
	for (const rule of styleRules(data)) {
		const relevance = overlapTokens(rule, queryTokens);
		items.push({
			kind: "style",
			line: `- style: ${rule}`,
			score: 500 + relevance * 40,
			relevance,
		});
	}
	for (const pref of Object.values(data.prefs)) {
		if (!pref || !isSafeLearnedText(pref.text)) continue;
		const relevance = overlapTokens(pref.text, queryTokens);
		if (pref.count < 2 && relevance <= 0.08) continue;
		items.push({
			kind: "preference",
			line: `- user preference: ${pref.text}`,
			score: 400 + relevance * 150 + Math.min(20, pref.count) * 4 + recency(pref.lastSeen) * 15,
			relevance,
		});
	}
	for (const entry of Object.values(data.pitfalls)) {
		if (!entry || !isSafeLearnedText(entry.signature)) continue;
		const relevance = overlapTokens(entry.signature, queryTokens);
		if (entry.count < 2 && relevance <= 0.08) continue;
		items.push({
			kind: "pitfall",
			line: `- pitfall (${entry.count}x): when "${entry.signature}" appears, check the prior fix before retrying.`,
			score: 300 + relevance * 120 + Math.min(20, entry.count) * 3 + recency(entry.lastSeen) * 10,
			relevance,
		});
	}
	const avoided = new Map<string, Set<string>>();
	for (const [key, table] of Object.entries(data.params)) {
		if (!/^avoid/.test(key)) continue;
		const base = key.slice(5);
		const first = base.charAt(0);
		const positiveKey = first ? first.toLowerCase() + base.slice(1) : base;
		const values = avoided.get(positiveKey) ?? new Set<string>();
		for (const [value, entry] of Object.entries(table)) {
			if (entry && entry.count >= 2) values.add(value.toLowerCase());
		}
		avoided.set(positiveKey, values);
	}
	for (const [key, table] of Object.entries(data.params)) {
		const ranked = rankParamValues(table, now);
		const top = ranked[0];
		const second = ranked[1];
		if (!top || top.count < 2) continue;
		if (second && Math.abs(second.score - top.score) < 1e-9) continue;
		if (avoided.get(key)?.has(top.value.toLowerCase())) continue;
		if (!isSafeLearnedText(`${key}:${top.value}`)) continue;
		const avoid = /^avoid/i.test(key);
		const label = avoid
			? `- avoid ${key.replace(/^avoid/i, "").replace(/^[A-Z]/, (c) => c.toLowerCase())}`
			: `- param ${key}`;
		const relevance = overlapTokens(`${key} ${top.value}`, queryTokens);
		items.push({
			kind: "param",
			line: `${label}: ${top.value} (${top.count}x)`,
			score: 200 + relevance * 80 + Math.min(20, top.score) * 5 + Math.min(20, top.count) * 2,
			relevance,
		});
	}
	items.sort(
		(a, b) =>
			b.score - a.score ||
			PLAYBOOK_KIND_ORDER[a.kind] - PLAYBOOK_KIND_ORDER[b.kind] ||
			(a.line < b.line ? -1 : a.line > b.line ? 1 : 0),
	);
	return items;
}

export function buildDevPlaybookPlan(
	agent: string,
	query: string,
	options: { home?: string; budgetChars?: number; now?: number } = {},
): DevPlaybookPlan {
	if (!devGateEnabled()) return { text: "", arm: undefined };
	const data = loadDevLearning(options.home ?? homedir(), {
		sections: ["style", "pitfalls", "prefs", "bandit", "pinnedRules", "params"],
	});
	const budget = Math.max(0, options.budgetChars ?? 900);
	const now = options.now ?? Date.now();
	const ctx = keyFor(armForContext(query));
	const table = data.bandit[ctx];
	let arm: DevStrategyArm | undefined;
	if (table && Object.values(table).some((cell) => armTrials(cell) >= WARMUP_TRIALS)) {
		arm = selectStrategy(data, query, `${agent}:${query.slice(0, 64)}`);
	}
	const candidates = rankPlaybookItems(data, query, { now });
	if (arm) {
		candidates.push({
			kind: "arm",
			line: `- preferred approach for this context: ${arm}`,
			score: 450,
			relevance: 0,
		});
		candidates.sort(
			(a, b) =>
				b.score - a.score ||
				PLAYBOOK_KIND_ORDER[a.kind] - PLAYBOOK_KIND_ORDER[b.kind] ||
				(a.line < b.line ? -1 : a.line > b.line ? 1 : 0),
		);
	}
	const header = "# Internal playbook\n";
	const lines: string[] = [];
	const selected: DevPlaybookItem[] = [];
	let used = 0;
	for (const item of candidates) {
		const extra = item.line.length + (lines.length > 0 ? 1 : header.length);
		if (used + extra > budget) continue;
		lines.push(item.line);
		selected.push(item);
		used += extra;
	}
	if (lines.length === 0) return { text: "", arm: undefined, items: [] };
	return { text: `${header}${lines.join("\n")}`, arm, items: selected };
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
	durationMs?: number;
	tokens?: number;
}): { recorded: boolean; arm?: DevStrategyArm } {
	if (!devGateEnabled()) return { recorded: false };
	const home = input.home ?? homedir();
	return withDevLearningLock(home, () => {
		const data = loadDevLearning(home);
		const prompt = cleanEpisodeText(input.prompt, 600);
		const report = cleanEpisodeText(input.report, 900);
		const signals = (input.signals ?? []).map((signal) => cleanEpisodeText(signal, 200));
		const signalError = signals.some((signal) => /(^|[:\s])(error|fail(?:ed|ure)?|exception)\b/i.test(signal));
		const ok = input.reason === "completed" && !signalError && !/\b(fail(?:ed|ure)?|error|exception)\b/i.test(report);
		const trackStrategy = input.trackStrategy !== false;
		const arm =
			input.arm ??
			(trackStrategy
				? selectStrategy(data, prompt, `${input.agent}:${data.episodes.length}:${prompt.slice(0, 64)}`)
				: undefined);
		if (trackStrategy && arm) rewardStrategy(data, input.prompt, arm, ok ? 1 : 0.15);
		if (arm) observeStrategyOutcome(data, prompt, arm, ok);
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
			extractPromptPrefs(data, prompt);
			observeParams(data, prompt, Date.now());
			observeClassifier(data, prompt);
		}
		const episode: DevEpisode = {
			id: `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
			at: new Date().toISOString(),
			agent: input.agent,
			prompt,
			report,
			reason: input.reason,
			signals,
			...(arm ? { arm } : {}),
			ok,
			...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0
				? { durationMs: input.durationMs }
				: {}),
			...(typeof input.tokens === "number" && Number.isFinite(input.tokens) && input.tokens >= 0
				? { tokens: input.tokens }
				: {}),
		};
		data.episodes.push(episode);
		pruneLearning(data, Date.now());
		saveDevLearning(data, home, {
			only: ["episodes", "style", "pitfalls", "prefs", "bandit", "params", "classifier", "ftrl", "armFtrl"],
		});
		const storeRoot = devLearningRoot(home);
		try {
			const store = loadHeuristicStore(storeRoot);
			if (store.rules.length > 0) {
				const features = episodeFeatures(episode);
				const actual = ok ? "ok" : "fail";
				for (const rule of store.rules) {
					if (rule.action.type !== "predict-outcome" || rule.status === "retired") continue;
					if (typeof rule.action.value !== "string") continue;
					if (rule.action.value !== "ok" && rule.action.value !== "fail") continue;
					if (!evaluateCondition(rule.when, features)) continue;
					recordRuleOutcome(storeRoot, rule.id, rule.action.value === actual ? "success" : "failure", Date.now());
				}
			}
		} catch {
			void 0;
		}
		return { recorded: true, arm };
	});
}

export function recordDevUserMessage(home: string | undefined, text: string): void {
	if (!devGateEnabled()) return;
	const root = home ?? homedir();
	try {
		withDevLearningLock(
			root,
			() => {
				const hasSqlite = sqliteStoreExists(devLearningRoot(root));
				const data = hasSqlite
					? loadDevLearning(root, { sections: ["prefs", "params", "classifier", "ftrl"] })
					: loadDevLearning(root);
				const safe = cleanEpisodeText(text, 4000);
				extractPromptPrefs(data, safe);
				observeParams(data, safe, Date.now());
				observeClassifier(data, safe);
				pruneLearning(data, Date.now());
				saveDevLearning(data, root, { only: ["prefs", "params", "classifier", "ftrl"] });
			},
			12,
		);
	} catch {
		void 0;
	}
}

export function classifyDevText(home: string, text: string): { category: string; confidence: number } {
	const data = loadDevLearning(home, { sections: ["classifier"] });
	const result = classifyText(data.classifier, text);
	return { category: result.category, confidence: result.confidence };
}

export function classifyDevTextFtrl(home: string, text: string): { category: string; confidence: number } {
	const data = loadDevLearning(home, { sections: ["ftrl"] });
	const result = ftrlClassify(data.ftrl ?? emptyFtrlClassifier(), text);
	return { category: result.category, confidence: result.confidence };
}

export function devFtrlSummary(home = homedir()): string {
	const data = loadDevLearning(home, { sections: ["ftrl", "armFtrl"] });
	const stats = ftrlModelStats(data.ftrl ?? emptyFtrlClassifier());
	const arms = Object.entries(data.armFtrl ?? {})
		.map(([arm, model]) => `${arm}:${model.updates}`)
		.join(",");
	return `ftrl docs=${stats.docs} categories=${stats.categories} weights=${stats.weights} armModels=${arms || "none"}`;
}

export interface DevArmReplayStat {
	trials: number;
	successes: number;
	rate: number;
}

export interface DevEpisodeReplay {
	outcomeEpisodes: number;
	arms: Record<string, DevArmReplayStat>;
	loggedReward: number;
	bestFixedArm?: string;
	bestFixedReward: number;
	regret: number;
	dev: { episodes: number; reward: number; rate: number };
	sealed: { episodes: number; reward: number; rate: number };
	drift: number;
	totalDurationMs: number;
	avgDurationMs: number;
	totalTokens: number;
	tokensPerSuccess: number;
}

export function replayDevEpisodes(data: DevLearningData): DevEpisodeReplay {
	const rows = data.episodes.filter(
		(episode): episode is DevEpisode & { arm: string; ok: boolean } =>
			typeof episode.arm === "string" && typeof episode.ok === "boolean",
	);
	const arms: Record<string, DevArmReplayStat> = {};
	let loggedReward = 0;
	let totalDurationMs = 0;
	let totalTokens = 0;
	for (const row of rows) {
		const stat = arms[row.arm] ?? { trials: 0, successes: 0, rate: 0 };
		stat.trials += 1;
		stat.successes += row.ok ? 1 : 0;
		stat.rate = stat.successes / stat.trials;
		arms[row.arm] = stat;
		if (row.ok) loggedReward += 1;
		if (typeof row.durationMs === "number" && Number.isFinite(row.durationMs)) totalDurationMs += row.durationMs;
		if (typeof row.tokens === "number" && Number.isFinite(row.tokens)) totalTokens += row.tokens;
	}
	let bestFixedArm: string | undefined;
	let bestFixedReward = 0;
	const n = rows.length;
	for (const arm of Object.keys(arms).sort()) {
		const stat = arms[arm];
		if (!stat) continue;
		const reward = stat.rate * n;
		if (bestFixedArm === undefined || reward > bestFixedReward + 1e-9) {
			bestFixedArm = arm;
			bestFixedReward = reward;
		}
	}
	const devCount = Math.ceil(n * 0.6);
	let devReward = 0;
	let sealedReward = 0;
	for (let i = 0; i < n; i++) {
		const row = rows[i];
		if (!row?.ok) continue;
		if (i < devCount) devReward++;
		else sealedReward++;
	}
	const sealedCount = n - devCount;
	const devRate = devCount > 0 ? devReward / devCount : 0;
	const sealedRate = sealedCount > 0 ? sealedReward / sealedCount : 0;
	return {
		outcomeEpisodes: n,
		arms,
		loggedReward,
		bestFixedArm,
		bestFixedReward,
		regret: Math.max(0, bestFixedReward - loggedReward),
		dev: { episodes: devCount, reward: devReward, rate: devRate },
		sealed: { episodes: sealedCount, reward: sealedReward, rate: sealedRate },
		drift: sealedCount > 0 && devCount > 0 ? sealedRate - devRate : 0,
		totalDurationMs,
		avgDurationMs: n > 0 ? totalDurationMs / n : 0,
		totalTokens,
		tokensPerSuccess: loggedReward > 0 ? totalTokens / loggedReward : 0,
	};
}

export function formatDevReplay(report: DevEpisodeReplay): string {
	if (report.outcomeEpisodes === 0) return "No episodes with recorded strategy outcomes.";
	const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
	const arms = Object.entries(report.arms)
		.sort((a, b) => b[1].rate - a[1].rate || b[1].trials - a[1].trials || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.map(([arm, stat]) => `${arm} ${stat.successes}/${stat.trials} (${pct(stat.rate)})`);
	const lines = [
		`episodes: ${report.outcomeEpisodes} · logged reward: ${report.loggedReward} · best fixed: ${report.bestFixedArm ?? "none"} ${report.bestFixedReward.toFixed(2)} · regret: ${report.regret.toFixed(2)}`,
		`dev: ${report.dev.reward}/${report.dev.episodes} (${pct(report.dev.rate)}) · sealed: ${report.sealed.reward}/${report.sealed.episodes} (${pct(report.sealed.rate)}) · drift: ${(report.drift * 100).toFixed(1)}pp`,
		`arms: ${arms.join(" · ")}`,
	];
	if (report.totalDurationMs > 0 || report.totalTokens > 0) {
		lines.push(
			`metrics: avg ${report.avgDurationMs.toFixed(1)}ms/episode · ${report.totalTokens} tokens · ${report.tokensPerSuccess.toFixed(1)} tokens/success`,
		);
	}
	return lines.join("\n");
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
		`ftrl docs: ${data.ftrl?.docs ?? 0}`,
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
