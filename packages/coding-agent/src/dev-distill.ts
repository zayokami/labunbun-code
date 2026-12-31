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
	if (!/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error("invalid proposal id");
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
		const parsed = JSON.parse(readFileSync(path, "utf8")) as DevProposal;
		return parsed && Array.isArray(parsed.rules) ? parsed : undefined;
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

function cleanRuleText(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 240);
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
	const open = new Set(
		listProposals(home)
			.filter((proposal) => proposal.status === "open")
			.flatMap((proposal) => proposal.rules.map((rule) => rule.text)),
	);
	const existingPinned = new Set(data.pinnedRules.map((rule) => rule.text));
	const rules: ProposalRule[] = [];
	const push = (kind: ProposalRule["kind"], text: string, evidence: string[]) => {
		const cleaned = cleanRuleText(text);
		if (!cleaned || !isSafeLearnedText(cleaned) || open.has(cleaned) || existingPinned.has(cleaned)) return;
		open.add(cleaned);
		rules.push({ kind, text: cleaned, evidence: evidence.slice(0, 3) });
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
		const existing = new Set(data.pinnedRules.map((rule) => rule.text));
		for (const rule of proposal.rules) {
			if (existing.has(rule.text) || !isSafeLearnedText(rule.text)) continue;
			existing.add(rule.text);
			data.pinnedRules.push({
				id: `r${createHash("sha256").update(rule.text).digest("hex").slice(0, 8)}`,
				kind: rule.kind,
				text: rule.text,
				createdAt: now,
			});
		}
		saveDevLearning(data, home);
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
				seen.add(cleaned);
				const evidence = Array.isArray(rule.evidence)
					? rule.evidence
							.filter((value): value is string => typeof value === "string")
							.map((value) => value.slice(0, 120))
					: undefined;
				out.push({ kind: rule.kind, text: cleaned, evidence });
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
	const reserved = withDevLearningLock(options.home, () => {
		const meta = readMeta(options.home, today);
		if (meta.count >= maxPerDay) return false;
		writeJson(metaPath(options.home), { day: today, count: meta.count + 1 } satisfies DistillMeta);
		return true;
	});
	if (!reserved) return { skipped: `daily model budget reached (${maxPerDay})` };
	const release = () => {
		withDevLearningLock(options.home, () => {
			const meta = readMeta(options.home, today);
			if (meta.count > 0)
				writeJson(metaPath(options.home), { day: today, count: meta.count - 1 } satisfies DistillMeta);
		});
	};
	const context: Context = {
		systemPrompt:
			'You extract concise, evidence-based rules from redacted local development notes. Reply with JSON only: {"rules":[{"kind":"style"|"pitfall"|"prompt"|"strategy","text":"...","evidence":["..."]}]}. At most 8 rules, each at most 220 characters, evidence must be a substring of the notes.',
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
	if (errorMessage) {
		release();
		return { error: errorMessage };
	}
	const rules = parseRulesFromText(text).filter((rule) => {
		if (!rule.evidence || rule.evidence.length === 0) return true;
		return rule.evidence.every((item) => summary.includes(item));
	});
	if (rules.length === 0) {
		release();
		return { error: "distilled answer contained no valid rules" };
	}
	try {
		const proposal = withDevLearningLock(options.home, () => {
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
		return { proposal };
	} catch (error) {
		release();
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

export function formatProposal(proposal: DevProposal): string {
	const lines = [`${proposal.id} [${proposal.status}] (${proposal.source}) ${proposal.summary}`];
	for (const rule of proposal.rules) lines.push(`  - ${rule.kind}: ${rule.text}`);
	return lines.join("\n");
}
