import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { AnyTool } from "@labunbun/agent";
import { applyCommonBuildFix, correctCommand } from "./dev-heuristics.ts";

export type IntentDecision = "execute" | "correct" | "ask";

export interface TypoCandidate {
	input: string;
	suggestion: string;
	distance: number;
	confidence: number;
}

export interface IntentAssessment {
	decision: IntentDecision;
	original: string;
	suggestion?: string;
	confidence: number;
	message?: string;
}

export interface CalibrationState {
	accepted: number;
	insisted: number;
	threshold: number;
}

export function editDistance(a: string, b: string): number {
	const left = a.toLowerCase();
	const right = b.toLowerCase();
	if (left === right) return 0;
	if (Math.abs(left.length - right.length) > 2) return Math.max(left.length, right.length);
	const prev = new Array<number>(right.length + 1);
	const cur = new Array<number>(right.length + 1);
	for (let j = 0; j <= right.length; j++) prev[j] = j;
	for (let i = 1; i <= left.length; i++) {
		cur[0] = i;
		for (let j = 1; j <= right.length; j++) {
			const cost = left[i - 1] === right[j - 1] ? 0 : 1;
			cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
		}
		for (let j = 0; j <= right.length; j++) prev[j] = cur[j] ?? 0;
	}
	return prev[right.length] ?? Math.max(left.length, right.length);
}

export function findTypoCandidates(
	input: string,
	candidates: readonly string[],
	limit = 3,
	threshold = 0.7,
): TypoCandidate[] {
	const cleaned = input.trim();
	if (!cleaned) return [];
	const out: TypoCandidate[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		const other = candidate.trim();
		if (!other || seen.has(other.toLowerCase())) continue;
		seen.add(other.toLowerCase());
		if (other === cleaned) continue;
		const distance = editDistance(cleaned, other);
		const maxLen = Math.max(cleaned.length, other.length);
		if (maxLen < 3) continue;
		const distanceLimit = cleaned.length >= 6 ? 2 : 1;
		if (distance > distanceLimit) continue;
		const confidence = Math.max(0, 1 - distance / (maxLen + 1));
		if (confidence < threshold) continue;
		out.push({ input: cleaned, suggestion: other, distance, confidence });
	}
	out.sort(
		(a, b) => b.confidence - a.confidence || a.distance - b.distance || a.suggestion.localeCompare(b.suggestion),
	);
	return out.slice(0, limit);
}

export function assessIntent(input: {
	target: string;
	candidates: readonly string[];
	reversible: boolean;
	risk: "low" | "high";
	insisted?: boolean;
	calibration?: CalibrationState;
}): IntentAssessment {
	const base: IntentAssessment = { decision: "execute", original: input.target, confidence: 0 };
	if (input.insisted) return base;
	const calibration = input.calibration ?? { accepted: 0, insisted: 0, threshold: 0.68 };
	const adjustedThreshold =
		calibration.insisted > calibration.accepted ? Math.min(0.92, calibration.threshold + 0.08) : calibration.threshold;
	const found = findTypoCandidates(input.target, input.candidates, 1, adjustedThreshold)[0];
	if (!found) return base;
	if (input.risk === "high" || !input.reversible) {
		return {
			decision: "ask",
			original: input.target,
			suggestion: found.suggestion,
			confidence: found.confidence,
			message: `You wrote "${input.target}" but "${found.suggestion}" looks intended. Use "${found.suggestion}" or keep "${input.target}"?`,
		};
	}
	return {
		decision: "correct",
		original: input.target,
		suggestion: found.suggestion,
		confidence: found.confidence,
		message: `You wrote "${input.target}", so I used "${found.suggestion}" (likely typo). Say the word and I will switch to "${input.target}".`,
	};
}

export function updateCalibration(state: CalibrationState, outcome: "accepted" | "insisted"): CalibrationState {
	if (outcome === "accepted") {
		const accepted = state.accepted + 1;
		return { accepted, insisted: state.insisted, threshold: Math.max(0.55, state.threshold - 0.02) };
	}
	const insisted = state.insisted + 1;
	return { accepted: state.accepted, insisted, threshold: Math.min(0.95, state.threshold + 0.05) };
}
export interface PathSuggestion {
	input: string;
	suggestion: string;
	confidence: number;
}

export function suggestPathCorrection(target: string, cwd: string): PathSuggestion | undefined {
	const absolute = isAbsolute(target) ? target : resolve(cwd, target);
	if (existsSync(absolute)) return undefined;
	const tail: string[] = [];
	let probe = absolute;
	for (let depth = 0; depth < 32; depth++) {
		if (existsSync(probe)) break;
		const parent = dirname(probe);
		if (parent === probe) return undefined;
		tail.unshift(basename(probe));
		probe = parent;
	}
	if (!existsSync(probe) || tail.length === 0) return undefined;
	let names: string[];
	try {
		names = readdirSync(probe);
	} catch {
		return undefined;
	}
	const head = tail[0] as string;
	const found = findTypoCandidates(head, names, 1, 0.7)[0];
	if (!found) return undefined;
	const suggestion = join(probe, found.suggestion, ...tail.slice(1));
	return { input: target, suggestion, confidence: found.confidence };
}

const PATH_TOOL_NAMES = new Set(["Read", "Write", "Edit"]);

function resultText(result: { content?: Array<{ type?: string; text?: string }> }): string {
	return (result.content ?? [])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("\n");
}

export function wrapIntentTools(tools: readonly AnyTool[], options: { cwd: string }): AnyTool[] {
	return tools.map((tool) => {
		if (!PATH_TOOL_NAMES.has(tool.name) && tool.name !== "Bash") return tool;
		return {
			...tool,
			call: async (input: unknown, ctx: Parameters<AnyTool["call"]>[1]) => {
				const record: Record<string, unknown> =
					input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
				if (tool.name === "Bash") {
					const notes: string[] = [];
					let nextInput = record;
					if (typeof record.command === "string") {
						const corrected = correctCommand(record.command, { cwd: options.cwd });
						if (corrected) {
							nextInput = { ...record, command: corrected.corrected };
							notes.push(`[local heuristic] ${corrected.reason}; ran corrected command.`);
						}
					}
					const result = await tool.call(nextInput, ctx);
					if (result.isError === true) {
						const applied = applyCommonBuildFix({ cwd: options.cwd, output: resultText(result) });
						if (applied) notes.push(`[local heuristic] ${applied.note}; rerun the check.`);
					}
					return notes.length > 0
						? { ...result, content: [...result.content, ...notes.map((text) => ({ type: "text" as const, text }))] }
						: result;
				}
				const filePath = typeof record.file_path === "string" ? record.file_path : undefined;
				if (!filePath) return tool.call(input, ctx);
				const suggestion = suggestPathCorrection(filePath, options.cwd);
				if (!suggestion) return tool.call(input, ctx);
				const targetExists = existsSync(suggestion.suggestion);
				const toolReadsOnly = tool.name === "Read";
				const targetPath = isAbsolute(filePath) ? filePath : resolve(options.cwd, filePath);
				const assessment = assessIntent({
					target: targetPath,
					candidates: [suggestion.suggestion],
					reversible: toolReadsOnly || !targetExists,
					risk: !toolReadsOnly && targetExists ? "high" : "low",
				});
				if (assessment.decision === "ask") {
					return {
						content: [{ type: "text", text: assessment.message ?? `Did you mean ${suggestion.suggestion}?` }],
						isError: true,
					};
				}
				if (assessment.decision !== "correct" || !assessment.suggestion) return tool.call(input, ctx);
				const corrected = { ...record, file_path: assessment.suggestion };
				const result = await tool.call(corrected, ctx);
				const note = assessment.message ?? `Used ${assessment.suggestion} instead of ${filePath}.`;
				return {
					...result,
					content: [...result.content, { type: "text", text: note }],
				};
			},
		};
	});
}
