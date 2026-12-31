import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AssistantMessageEvent, type Context, type Model, type StreamFn, userMessage } from "@labunbun/ai";
import {
	type DevLearningData,
	devLearningRoot,
	isSafeLearnedText,
	loadDevLearning,
	saveDevLearning,
	styleRules,
	withDevLearningLock,
} from "./dev-learning.ts";

export interface ProposalRule {
	kind: "style" | "pitfall" | "prompt" | "strategy";
	text: string;
	evidence?: string[];
}

export interface DevProposal {
	id: string;
	createdAt: number;
	source: "local" | "model";
	status: "open" | "adopted" | "rejected";
	rules: ProposalRule[];
	summary: string;
}

interface DistillMeta {
	day: string;
	count: number;
}

function proposalsDir(home: string): string {
	return join(devLearningRoot(home), "proposals");
}

function proposalPath(home: string, id: string): string {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id)) throw new Error("invalid proposal id");
	return join(proposalsDir(home), `${id}.json`);
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(value), "utf8");
	renameSync(tmp, path);
}

function readProposal(home: string, id: string): DevProposal | undefined {
	try {
		const path = proposalPath(home, id);
		if (!existsSync(path)) return undefined;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DevProposal>;
		if (!parsed || typeof parsed.id !== "string" || typeof parsed.createdAt !== "number") return undefined;
		if (parsed.status !== "open" && parsed.status !== "adopted" && parsed.status !== "rejected") return undefined;
		if (parsed.source !== "local" && parsed.source !== "model") return undefined;
		if (!Array.isArray(parsed.rules)) return undefined;
		const rules: ProposalRule[] = [];
		for (const item of parsed.rules) {
			if (!item || typeof item !== "object" || typeof item.text !== "string") continue;
			const kind = (item as ProposalRule).kind;
			if (kind !== "style" && kind !== "pitfall" && kind !== "prompt" && kind !== "strategy") continue;
			const evidence = Array.isArray((item as ProposalRule).evidence)
				? ((item as ProposalRule).evidence ?? []).filter((value): value is string => typeof value === "string")
				: undefined;
			rules.push({ kind, text: item.text, evidence });
		}
		return {
			id: parsed.id,
			createdAt: parsed.createdAt,
			source: parsed.source,
			status: parsed.status,
			rules,
			summary: typeof parsed.summary === "string" ? parsed.summary : "",
		};
	} catch {
		return undefined;
	}
}

export function listProposals(home: string): DevProposal[] {
	const dir = proposalsDir(home);
	if (!existsSync(dir)) return [];
	const out: DevProposal[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const proposal = readProposal(home, name.slice(0, -5));
		if (proposal) out.push(proposal);
	}
	out.sort((a, b) => b.createdAt - a.createdAt);
	return out;
}

function saveProposal(home: string, proposal: DevProposal): void {
	writeJson(proposalPath(home, proposal.id), proposal);
}

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const CONTROL_CHARS = new RegExp(
	`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
	"g",
);
const BIDI_CHARS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function cleanRuleText(text: string): string {
	return text
		.replace(ANSI_ESCAPE, "")
		.replace(CONTROL_CHARS, " ")
		.replace(BIDI_CHARS, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 240);
}

function nextProposalId(home: string, now: number): string {
	const base = `p${now.toString(36)}`;
	let id = base;
	let n = 1;
	while (existsSync(proposalPath(home, id))) {
		id = `${base}-${n++}`;
	}
	return id;
}

export function proposeLocal(home: string, now = Date.now()): DevProposal | undefined {
	const data = loadDevLearning(home);
	const known = new Set(
		listProposals(home).flatMap((proposal) => proposal.rules.map((rule) => rule.text.trim().toLowerCase())),
	);
	const existingPinned = new Set(data.pinnedRules.map((rule) => rule.text.trim().toLowerCase()));
	const rules: ProposalRule[] = [];
	const push = (kind: ProposalRule["kind"], text: string, evidence: string[]) => {
		const cleaned = cleanRuleText(text);
		const key = cleaned.toLowerCase();
		if (cleaned.length < 6 || !isSafeLearnedText(cleaned) || known.has(key) || existingPinned.has(key)) return;
		const cleanEvidence = evidence
			.map((item) => cleanRuleText(item))
			.filter((item) => item.length >= 3 && isSafeLearnedText(item));
		if (cleanEvidence.length === 0) return;
		known.add(key);
		rules.push({ kind, text: cleaned, evidence: cleanEvidence.slice(0, 3) });
	};
	for (const rule of styleRules(data).slice(0, 4)) push("style", `Keep consistent style: ${rule}`, [rule]);
	const pitfalls = Object.values(data.pitfalls)
		.sort((a, b) => b.count - a.count)
		.slice(0, 4);
	for (const entry of pitfalls) {
		if (entry.count >= 2) {
			push("pitfall", `Before retrying "${entry.signature}", check the prior fix first.`, [entry.signature]);
		}
	}
	const prefs = Object.values(data.prefs)
		.sort((a, b) => b.count - a.count)
		.slice(0, 4);
	for (const pref of prefs) {
		if (pref.count >= 2) push("prompt", pref.text, [pref.text]);
	}
	if (rules.length === 0) return undefined;
	const proposal: DevProposal = {
		id: nextProposalId(home, now),
		createdAt: now,
		source: "local",
		status: "open",
		rules,
		summary: `${rules.length} local learning rule(s) proposed from recorded episodes.`,
	};
	saveProposal(home, proposal);
	return proposal;
}

export function adoptProposal(home: string, id: string, now = Date.now()): DevProposal | undefined {
	const proposal = readProposal(home, id);
	if (proposal?.status !== "open") return proposal;
	return withDevLearningLock(home, () => {
		const data = loadDevLearning(home);
		const existing = new Set(data.pinnedRules.map((rule) => rule.text.trim().toLowerCase()));
		for (const rule of proposal.rules) {
			const cleaned = cleanRuleText(rule.text);
			if (cleaned !== rule.text || cleaned.length < 6) continue;
			if (rule.kind !== "style" && rule.kind !== "pitfall" && rule.kind !== "prompt" && rule.kind !== "strategy") {
				continue;
			}
			const evidence = (rule.evidence ?? []).filter((item) => typeof item === "string" && item.trim().length >= 3);
			if (evidence.length === 0) continue;
			if (existing.has(cleaned.toLowerCase()) || !isSafeLearnedText(cleaned)) continue;
			existing.add(cleaned.toLowerCase());
			data.pinnedRules.push({
				id: `r${createHash("sha256").update(rule.text).digest("hex").slice(0, 8)}`,
				kind: rule.kind,
				text: rule.text,
				createdAt: now,
			});
		}
		saveDevLearning(data, home, { only: ["pinnedRules"] });
		const next: DevProposal = { ...proposal, status: "adopted" };
		saveProposal(home, next);
		return next;
	});
}

export function rejectProposal(home: string, id: string): DevProposal | undefined {
	const proposal = readProposal(home, id);
	if (proposal?.status !== "open") return proposal;
	const next: DevProposal = { ...proposal, status: "rejected" };
	saveProposal(home, next);
	return next;
}

function parseRulesFromText(text: string): ProposalRule[] {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
	const candidates = fenced ? [fenced[1] ?? ""] : [];
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as { rules?: unknown };
			if (!Array.isArray(parsed.rules)) continue;
			const out: ProposalRule[] = [];
			const seen = new Set<string>();
			for (const item of parsed.rules) {
				if (!item || typeof item !== "object") continue;
				const rule = item as { kind?: unknown; text?: unknown; evidence?: unknown };
				if (
					(rule.kind !== "style" && rule.kind !== "pitfall" && rule.kind !== "prompt" && rule.kind !== "strategy") ||
					typeof rule.text !== "string"
				) {
					continue;
				}
				const cleaned = cleanRuleText(rule.text);
				if (cleaned.length < 6 || seen.has(cleaned) || !isSafeLearnedText(cleaned)) continue;
				const evidence = Array.isArray(rule.evidence)
					? rule.evidence
							.filter((value): value is string => typeof value === "string")
							.map((value) => cleanRuleText(value).slice(0, 120))
							.filter((value) => value.length >= 3 && isSafeLearnedText(value))
					: [];
				if (evidence.length === 0) continue;
				seen.add(cleaned);
				out.push({ kind: rule.kind, text: cleaned, evidence: evidence.slice(0, 3) });
				if (out.length >= 8) break;
			}
			return out;
		} catch {}
	}
	return [];
}

function localSummary(data: DevLearningData): string {
	const lines: string[] = [];
	const styles = styleRules(data);
	if (styles.length > 0) lines.push(`style rules: ${styles.join(" | ")}`);
	const pitfalls = Object.values(data.pitfalls)
		.sort((a, b) => b.count - a.count)
		.slice(0, 10);
	for (const entry of pitfalls) lines.push(`pitfall ${entry.count}x: ${entry.signature}`);
	const prefs = Object.values(data.prefs)
		.sort((a, b) => b.count - a.count)
		.slice(0, 10);
	for (const pref of prefs) lines.push(`preference ${pref.count}x: ${pref.text}`);
	for (const episode of data.episodes.slice(-8)) {
		lines.push(
			`episode ${episode.agent} ${episode.reason}: ${episode.prompt.slice(0, 120)} => ${episode.report.slice(0, 120)}`,
		);
	}
	return lines.join("\n").slice(0, 4000);
}

function metaPath(home: string): string {
	return join(devLearningRoot(home), "distill.json");
}

function readMeta(home: string, today: string): DistillMeta {
	try {
		const path = metaPath(home);
		if (!existsSync(path)) return { day: today, count: 0 };
		const parsed = JSON.parse(readFileSync(path, "utf8")) as DistillMeta;
		if (parsed.day !== today) return { day: today, count: 0 };
		return { day: today, count: parsed.count ?? 0 };
	} catch {
		return { day: today, count: 0 };
	}
}

export async function distillWithModel(options: {
	home: string;
	streamFn: StreamFn;
	model: Model;
	maxPerDay?: number;
	now?: number;
}): Promise<{ proposal?: DevProposal; error?: string; skipped?: string }> {
	const now = options.now ?? Date.now();
	const today = new Date(now).toISOString().slice(0, 10);
	const maxPerDay = options.maxPerDay ?? 3;
	const data = loadDevLearning(options.home);
	const summary = localSummary(data);
	if (!summary.trim()) {
		return { skipped: "not enough local data to distill" };
	}
	let reserved = false;
	try {
		reserved = withDevLearningLock(options.home, () => {
			const meta = readMeta(options.home, today);
			if (meta.count >= maxPerDay) return false;
			writeJson(metaPath(options.home), { day: today, count: meta.count + 1 } satisfies DistillMeta);
			return true;
		});
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	if (!reserved) return { skipped: `daily model budget reached (${maxPerDay})` };
	let committed = false;
	const release = () => {
		if (committed) return;
		committed = true;
		try {
			withDevLearningLock(options.home, () => {
				const meta = readMeta(options.home, today);
				if (meta.count > 0)
					writeJson(metaPath(options.home), { day: today, count: meta.count - 1 } satisfies DistillMeta);
			});
		} catch {
			void 0;
		}
	};
	try {
		const context: Context = {
			systemPrompt:
				'You extract concise, evidence-based rules from redacted local development notes. Reply with JSON only: {"rules":[{"kind":"style"|"pitfall"|"prompt"|"strategy","text":"...","evidence":["..."]}]}. At most 8 rules, each at most 220 characters, evidence must be a non-empty substring of the notes.',
			messages: [userMessage(summary)],
			tools: [],
		};
		let text = "";
		let errorMessage: string | undefined;
		try {
			for await (const event of options.streamFn(options.model, context, {})) {
				const typed = event as AssistantMessageEvent;
				if (typed.type === "done") {
					text = typed.message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n");
				} else if (typed.type === "error") {
					errorMessage = typed.message.errorMessage ?? "model error";
				}
			}
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : String(error);
		}
		if (errorMessage) return { error: errorMessage };
		const parsed = parseRulesFromText(text).filter((rule) => {
			if (!rule.evidence || rule.evidence.length === 0) return false;
			return rule.evidence.every((item) => item.length >= 3 && summary.includes(item));
		});
		if (parsed.length === 0) return { error: "distilled answer contained no valid rules" };
		const proposal = withDevLearningLock(options.home, () => {
			const existing = new Set<string>([
				...loadDevLearning(options.home).pinnedRules.map((rule) => rule.text.trim().toLowerCase()),
				...listProposals(options.home).flatMap((item) => item.rules.map((rule) => rule.text.trim().toLowerCase())),
			]);
			const rules = parsed.filter((rule) => {
				const key = rule.text.trim().toLowerCase();
				if (existing.has(key)) return false;
				existing.add(key);
				return true;
			});
			if (rules.length === 0) return undefined;
			const next: DevProposal = {
				id: nextProposalId(options.home, now),
				createdAt: now,
				source: "model",
				status: "open",
				rules,
				summary: `${rules.length} model-distilled rule(s) from redacted local notes.`,
			};
			saveProposal(options.home, next);
			return next;
		});
		if (!proposal) return { error: "distilled answer contained no new rules" };
		committed = true;
		return { proposal };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	} finally {
		release();
	}
}

export function formatProposal(proposal: DevProposal): string {
	const lines = [`${proposal.id} [${proposal.status}] (${proposal.source}) ${proposal.summary}`];
	for (const rule of proposal.rules) {
		lines.push(`  - ${rule.kind}: ${rule.text}`);
		if (rule.evidence && rule.evidence.length > 0) {
			lines.push(`    evidence: ${rule.evidence.map((item) => JSON.stringify(item.slice(0, 90))).join(", ")}`);
		}
	}
	if (proposal.status === "open") lines.push(`  next: /dev adopt ${proposal.id} · /dev reject ${proposal.id}`);
	else if (proposal.status === "rejected") lines.push("  rejected proposals are remembered and not regenerated.");
	return lines.join("\n");
}
