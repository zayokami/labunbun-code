import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { redactSecrets } from "@labunbun/ai";

export type MiningClient = "claude" | "codex" | "minimax" | "labunbun";
export type MiningAxis = "problem" | "decompose" | "verify";

export interface EvidenceUnit {
	client: MiningClient;
	sessionId: string;
	shortSession: string;
	date: string;
	index: number;
	text: string;
	hash: string;
	axes: MiningAxis[];
	categories: string[];
}

export interface PrincipleQuote {
	client: MiningClient;
	date: string;
	sessionId: string;
	text: string;
	hash: string;
}

export interface MinedPrinciple {
	theory: string;
	kernel: string;
	usage: string;
	axis: MiningAxis;
	evidenceCount: number;
	quotes: PrincipleQuote[];
}

export interface MiningReport {
	scannedFiles: number;
	scannedSessions: number;
	evidence: number;
	principles: MinedPrinciple[];
	sampled: string;
	inference: string;
	uncovered: string;
	text: string;
}

interface CategoryDef {
	id: string;
	axis: MiningAxis;
	usage: string;
	theory: string;
	kernel: string;
	patterns: RegExp[];
}

const CATEGORIES: CategoryDef[] = [
	{
		id: "root-cause",
		axis: "problem",
		usage: "遇到故障不先补表象，先复现到最小事实并追到底层根因。",
		theory: "根因分析",
		kernel: "从可复现的事实出发，找到导致问题的根本原因。",
		patterns: [/根因|治标|复现|最小复现|底层(?:原因|事实|逻辑|机制)|root cause|reproduc/i],
	},
	{
		id: "plain-explain",
		axis: "problem",
		usage: "要求把晦涩逻辑用直白的话讲透，用解释暴露理解盲区。",
		theory: "费曼学习法",
		kernel: "能用简单直白的语言讲清楚，才算真正理解。",
		patterns: [/讲透|说人话|直白|通俗|看不懂|解释清楚|讲清楚|explain (?:it )?(?:simply|plainly)/i],
	},
	{
		id: "restraint",
		axis: "problem",
		usage: "面对设计和改动克制新增概念，优先复用现有结构并保持精简。",
		theory: "奥卡姆剃刀",
		kernel: "如无必要，勿增实体。",
		patterns: [
			/不要新增|别新增|多余|复用|精简|尽量少改|最小改动|保持简单|no new (?:concept|abstraction)|reuse|minimal/i,
		],
	},
	{
		id: "conclusion-first",
		axis: "decompose",
		usage: "复杂任务汇报和拆解时先给顶层结论与主干，再展开细节。",
		theory: "金字塔原理",
		kernel: "结论先行，以上统下，先立主干再分枝叶。",
		patterns: [/结论先行|先(?:说|给)结论|先说结果|顶层|主干|overview first|conclusion first|tl;?dr/i],
	},
	{
		id: "key-nodes",
		axis: "decompose",
		usage: "把精力留给决定全局的少数关键节点，常规可逆项直接放行。",
		theory: "二八法则",
		kernel: "抓住约两成关键因素，往往决定约八成结果。",
		patterns: [/不重要|关键(?:节点|路径|问题)|直接做|不用问|可逆|自己决定|prioriti[sz]e|critical path|don'?t ask/i],
	},
	{
		id: "pilot-first",
		axis: "decompose",
		usage: "批量或高成本任务前先做极小样板验证可行性，再决定是否放量。",
		theory: "最小可行产品",
		kernel: "先用最小可行版本验证关键假设，再投入更多资源。",
		patterns: [/先试|小样本|样板|小批量|先跑一个|先验证|pilot|small sample|one first|prototype/i],
	},
	{
		id: "independent-verify",
		axis: "verify",
		usage: "关键产出自评之外再引入独立会话或异构模型背靠背核验。",
		theory: "独立验证",
		kernel: "由未参与的一方独立复核，避免同一视角自证。",
		patterns: [
			/另开(?:一个)?会话|换个模型|异构模型|背靠背|交叉验证|独立(?:核验|验证|审查)|self-?review|separate (?:session|model)|cross-?check/i,
		],
	},
	{
		id: "subtractive-check",
		axis: "verify",
		usage: "对堆叠的规则或技能逐项移除并观察效果，检验其是否真的必要。",
		theory: "控制变量法",
		kernel: "只改变一个因素，观察结果如何随之变化。",
		patterns: [
			/删掉.{0,8}(?:规则|技能|这一条)|移除单项|去掉试试|A\/?B|消融|ablation|remove (?:one|a) (?:rule|skill)|controlled experiment/i,
		],
	},
	{
		id: "accumulate",
		axis: "verify",
		usage: "把重复纠偏持续沉淀成跨会话可复用的资产，而不是每次重新解释。",
		theory: "复利效应",
		kernel: "持续积累的可复用成果会随时间产生复利。",
		patterns: [
			/沉淀|记住|记下来|写进 ?memory|以后都|下次(?:注意|别再)|不要再犯|remember (?:this|that)|save (?:this|it) for later|reusable/i,
		],
	},
];

const DIRECTIVE =
	/(?:不要|别|请|必须|应该|先|再|记住|以后|每次|要求|应该|需要|不能用|只能|do not|don't|never|always|must|should|please|remember|prefer|avoid|use |instead)/iu;
const META_DISCUSSION = /会话工作原则|经典理论|验收标尺|高压缩 ?Prompt|心理模型|思维模型/iu;
const ARCHIVE_EXT = new Set([".gz", ".zip", ".tar", ".7z", ".rar", ".sqlite", ".db"]);
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_RECORDS_PER_FILE = 20_000;
const MAX_EVIDENCE = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function shortHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const out: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as { type?: string; text?: string; content?: unknown };
		if (item.type === "text" && typeof item.text === "string") out.push(item.text);
		else if (item.type === "input_text" && typeof item.text === "string") out.push(item.text);
		else if (typeof item.text === "string" && item.type !== "tool_result" && item.type !== "thinking")
			out.push(item.text);
	}
	return out.join("\n");
}

function cleanUserText(text: string): string {
	let cleaned = text;
	for (let i = 0; i < 4; i++) {
		cleaned = cleaned.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ");
		cleaned = cleaned.replace(/<task-scale\b[^>]*>[\s\S]*?<\/task-scale>/gi, " ");
		cleaned = cleaned.replace(/<command-[a-z-]+>[\s\S]*?<\/command-[a-z-]+>/gi, " ");
	}
	cleaned = cleaned.replace(/^<[^>]+>\s*/, "").trim();
	return cleaned.replace(/\s+/g, " ").trim();
}

function looksLikeHumanPrompt(record: Record<string, unknown>): {
	eligible: boolean;
	sessionId?: string;
	timestamp?: number;
	text?: string;
} {
	const msg =
		record.message && typeof record.message === "object" ? (record.message as Record<string, unknown>) : record;
	const role = (msg.role ?? record.role ?? record.type) as string | undefined;
	if (role !== "user" && record.type !== "user") return { eligible: false };
	if (record.type === "tool_result" || msg.role === "tool" || msg.role === "tool_result") return { eligible: false };
	if (record.isMeta === true || record.isSidechain === true || record.parent_tool_use_id || msg.isSidechain === true) {
		return { eligible: false };
	}
	const origin = String(record.origin ?? record.source ?? record.agent ?? "").toLowerCase();
	if (origin.includes("subagent") || origin.includes("background") || origin.includes("system")) {
		return { eligible: false };
	}
	const content = msg.content ?? record.content ?? record.text;
	if (Array.isArray(content) && content.length > 0) {
		const first = content[0] as { type?: string };
		if (first?.type === "tool_result") return { eligible: false };
	}
	const text = textFromContent(content);
	if (!text) return { eligible: false };
	if (
		/\[swarm message|\[subagent|\[task-scale|\[system/i.test(text) &&
		!/^[\s\S]*?<\/system-reminder>[\s\S]*$/.test(text)
	) {
		return { eligible: false };
	}
	const sessionId = String(record.sessionId ?? record.session_id ?? record.session ?? msg.sessionId ?? "");
	const tsRaw = record.timestamp ?? record.createdAt ?? record.created_at ?? record.time ?? msg.timestamp;
	let timestamp: number | undefined;
	if (typeof tsRaw === "number") timestamp = tsRaw < 1e12 ? tsRaw * 1000 : tsRaw;
	else if (typeof tsRaw === "string") {
		const parsed = Date.parse(tsRaw);
		if (Number.isFinite(parsed)) timestamp = parsed;
	}
	return { eligible: true, sessionId: sessionId || undefined, timestamp, text };
}

function parseJsonLines(file: string): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = [];
	let raw = "";
	try {
		if (statSync(file).size > MAX_FILE_BYTES) return out;
		raw = readFileSync(file, "utf8");
	} catch {
		return out;
	}
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				out.push(parsed as Record<string, unknown>);
				if (out.length >= MAX_RECORDS_PER_FILE) break;
			}
		} catch {}
	}
	return out;
}

function collectFiles(root: string, cutoff: number, out: Array<{ path: string; mtime: number }>, depth = 0): void {
	if (depth > 7 || !existsSync(root)) return;
	let entries: Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) {
			collectFiles(path, cutoff, out, depth + 1);
			continue;
		}
		if (!entry.isFile()) continue;
		if (ARCHIVE_EXT.has(extname(entry.name).toLowerCase())) continue;
		if (!entry.name.endsWith(".jsonl")) continue;
		try {
			const info = statSync(path);
			if (info.mtimeMs >= cutoff) out.push({ path, mtime: info.mtimeMs });
		} catch {}
	}
}

export function classifyEvidence(text: string): { axes: MiningAxis[]; categories: string[] } {
	const categories: string[] = [];
	for (const category of CATEGORIES) {
		if (category.patterns.some((pattern) => pattern.test(text))) categories.push(category.id);
	}
	const axes = [
		...new Set(categories.map((id) => CATEGORIES.find((c) => c.id === id)?.axis).filter(Boolean)),
	] as MiningAxis[];
	return { axes, categories };
}

export function harvestEvidence(
	options: {
		home?: string;
		now?: number;
		days?: number;
		currentSessionId?: string;
		excludeSessionIds?: string[];
		maxFiles?: number;
	} = {},
): { evidence: EvidenceUnit[]; scannedFiles: number; scannedSessions: number } {
	const home = options.home ?? homedir();
	const now = options.now ?? Date.now();
	const days = Math.max(1, Math.min(3650, Math.floor(options.days ?? 180)));
	const cutoff = now - days * DAY_MS;
	const files: Array<{ path: string; mtime: number; client: MiningClient }> = [];
	const roots: Array<[MiningClient, string]> = [
		["minimax", join(home, ".minimax", "v2", "sessions")],
		["claude", join(home, ".claude", "projects")],
		["codex", join(home, ".codex", "sessions")],
		["labunbun", join(home, ".labunbun", "projects")],
	];
	for (const [client, root] of roots) {
		const found: Array<{ path: string; mtime: number }> = [];
		collectFiles(root, cutoff, found);
		for (const item of found) files.push({ ...item, client });
	}
	files.sort((a, b) => b.mtime - a.mtime);
	const limited = files.slice(0, options.maxFiles ?? 1200);
	const exclude = new Set(options.excludeSessionIds ?? []);
	const evidence: EvidenceUnit[] = [];
	const sessions = new Set<string>();
	const rejectedSessions = new Set<string>();
	for (const file of limited) {
		if (evidence.length >= MAX_EVIDENCE) break;
		const records = parseJsonLines(file.path);
		const fileSession = file.path.split(/[\\/]/).slice(-3).join("/");
		for (let i = 0; i < records.length; i++) {
			const record = records[i] as Record<string, unknown>;
			const parsed = looksLikeHumanPrompt(record);
			if (!parsed.eligible || !parsed.text) continue;
			const sessionId = parsed.sessionId ?? fileSession;
			if (exclude.has(sessionId) || (options.currentSessionId && sessionId === options.currentSessionId)) continue;
			if (rejectedSessions.has(sessionId)) continue;
			const cleaned = cleanUserText(parsed.text);
			if (!cleaned || META_DISCUSSION.test(cleaned)) {
				if (META_DISCUSSION.test(cleaned)) rejectedSessions.add(sessionId);
				continue;
			}
			if (cleaned.length < 4 || cleaned.length > 4000) continue;
			if (/(?:^|\s)\/(?:compact|clear|help|resume|model)\b/i.test(cleaned) && cleaned.length < 30) continue;
			const { axes, categories } = classifyEvidence(cleaned);
			if (axes.length === 0) continue;
			if (!DIRECTIVE.test(cleaned)) continue;
			const date = new Date(parsed.timestamp ?? file.mtime).toISOString().slice(0, 10);
			const safe = redactSecrets(cleaned);
			evidence.push({
				client: file.client,
				sessionId,
				shortSession: shortHash(sessionId),
				date,
				index: i,
				text: safe,
				hash: createHash("sha256").update(safe).digest("hex"),
				axes,
				categories,
			});
			sessions.add(sessionId);
			if (evidence.length >= MAX_EVIDENCE) break;
		}
	}
	const filtered = evidence.filter((unit) => !rejectedSessions.has(unit.sessionId));
	return { evidence: filtered, scannedFiles: limited.length, scannedSessions: sessions.size };
}

export function minePrinciples(
	options: Parameters<typeof harvestEvidence>[0] & { minSessions?: number } = {},
): MiningReport {
	const { evidence, scannedFiles, scannedSessions } = harvestEvidence(options);
	const minSessions = options.minSessions ?? 3;
	const principles: MinedPrinciple[] = [];
	for (const category of CATEGORIES) {
		const matching = evidence.filter((unit) => unit.categories.includes(category.id));
		const sessions = new Set(matching.map((unit) => unit.sessionId));
		if (sessions.size < minSessions) continue;
		const uniqueQuotes: PrincipleQuote[] = [];
		const seenText = new Set<string>();
		const sorted = [...matching].sort((a, b) => b.date.localeCompare(a.date) || a.index - b.index);
		for (const unit of sorted) {
			const key = unit.text.toLowerCase().slice(0, 120);
			if (seenText.has(key)) continue;
			seenText.add(key);
			uniqueQuotes.push({
				client: unit.client,
				date: unit.date,
				sessionId: unit.shortSession,
				text: unit.text.slice(0, 220),
				hash: unit.hash,
			});
			if (uniqueQuotes.length >= 2) break;
		}
		if (uniqueQuotes.length < 2) continue;
		principles.push({
			theory: category.theory,
			kernel: category.kernel,
			usage: category.usage,
			axis: category.axis,
			evidenceCount: sessions.size,
			quotes: uniqueQuotes,
		});
	}
	const uniqueTexts = new Set(principles.map((p) => p.theory));
	const coveredAxes = new Set(principles.map((p) => p.axis));
	const lines: string[] = [];
	for (const principle of principles) {
		lines.push(`${principle.theory}（${principle.kernel}）`);
		lines.push(`用法：${principle.usage}`);
		for (const quote of principle.quotes) {
			lines.push(`> "${quote.text}" — ${quote.client}, ${quote.date}, ${quote.sessionId}`);
		}
		lines.push("");
	}
	const sampledDays = Math.max(1, Math.min(3650, Math.floor(options.days ?? 180)));
	const sampled = `抽样：最近 ${sampledDays} 天，扫描 ${scannedFiles} 个会话文件 / ${scannedSessions} 个会话，得到 ${evidence.length} 条人工指令证据。`;
	const inference = `推断：理论名称与原则映射是基于行为特征的归纳，不代表唯一解释。`;
	const missingAxes = (["problem", "decompose", "verify"] as MiningAxis[]).filter((axis) => !coveredAxes.has(axis));
	const uncovered = `未覆盖：${missingAxes.length > 0 ? `缺少 ${missingAxes.join(", ")} 切面的足够证据；` : ""}仅读取本地 JSONL，压缩归档与数据库未读，少于 ${minSessions} 个独立会话的原则未输出。`;
	const text = `${lines.join("\n").trim()}\n\n${sampled}\n${inference}\n${uncovered}`.trim();
	return {
		scannedFiles,
		scannedSessions,
		evidence: evidence.length,
		principles: principles.filter((principle) => uniqueTexts.has(principle.theory)),
		sampled,
		inference,
		uncovered,
		text,
	};
}
