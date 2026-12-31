import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { AnyTool } from "@labunbun/agent";
import { applyCommonBuildFix, correctCommand, damerauLevenshtein, withinWorkspace } from "./dev-heuristics.ts";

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
	return damerauLevenshtein(a, b);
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
		(a, b) =>
			b.confidence - a.confidence ||
			a.distance - b.distance ||
			(a.suggestion < b.suggestion ? -1 : a.suggestion > b.suggestion ? 1 : 0),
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
	const foundCandidates = findTypoCandidates(input.target, input.candidates, 2, adjustedThreshold);
	const found = foundCandidates[0];
	if (!found) return base;
	const runnerUp = foundCandidates[1];
	if (runnerUp && found.confidence - runnerUp.confidence < 0.08) return base;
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

const PROTECTED_PATH_SEGMENTS = new Set([".git", "node_modules", ".labunbun"]);

export function suggestPathCorrection(target: string, cwd: string): PathSuggestion | undefined {
	const absolute = isAbsolute(target) ? target : resolve(cwd, target);
	if (existsSync(absolute)) return undefined;
	if (!withinWorkspace(cwd, absolute)) return undefined;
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
	const candidates = findTypoCandidates(head, names, 2, 0.7);
	const found = candidates[0];
	if (!found) return undefined;
	const second = candidates[1];
	if (second && found.confidence - second.confidence < 0.08) return undefined;
	if (PROTECTED_PATH_SEGMENTS.has(found.suggestion) && head !== found.suggestion) return undefined;
	if (found.suggestion.startsWith(".") && !head.startsWith(".")) return undefined;
	const suggestion = join(probe, found.suggestion, ...tail.slice(1));
	if (!withinWorkspace(cwd, suggestion)) return undefined;
	return { input: target, suggestion, confidence: found.confidence };
}

const PATH_TOOL_NAMES = new Set(["Read", "Write", "Edit"]);

function resultText(result: { content?: Array<{ type?: string; text?: string }> }): string {
	return (result.content ?? [])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("\n");
}

export interface WrapIntentOptions {
	cwd: string;
	allowWrite?: (path: string) => boolean;
}

export function wrapIntentTools(tools: readonly AnyTool[], options: WrapIntentOptions): AnyTool[] {
	return tools.map((tool) => {
		if (!PATH_TOOL_NAMES.has(tool.name) && tool.name !== "Bash") return tool;
		if (tool.name === "Bash") {
			return {
				...tool,
				prepareInput: (input: unknown) => {
					const record: Record<string, unknown> =
						input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
					if (typeof record.command !== "string") return undefined;
					const corrected = correctCommand(record.command, { cwd: options.cwd });
					if (!corrected) return undefined;
					return {
						input: { ...record, command: corrected.corrected },
						notes: [`[local heuristic] ${corrected.reason}; using corrected command.`],
					};
				},
				call: async (input: unknown, ctx: Parameters<AnyTool["call"]>[1]) => {
					const result = await tool.call(input, ctx);
					if (result.isError !== true) return result;
					const applied = applyCommonBuildFix({
						cwd: options.cwd,
						output: resultText(result),
						allowWrite: options.allowWrite,
					});
					if (!applied) return result;
					return {
						...result,
						content: [
							...result.content,
							{ type: "text" as const, text: `[local heuristic] ${applied.note}; rerun the check.` },
						],
					};
				},
			};
		}
		return {
			...tool,
			prepareInput: (input: unknown) => {
				const record: Record<string, unknown> =
					input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
				const filePath = typeof record.file_path === "string" ? record.file_path : undefined;
				if (!filePath) return undefined;
				const suggestion = suggestPathCorrection(filePath, options.cwd);
				if (!suggestion) return undefined;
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
					return { error: assessment.message ?? `Did you mean ${suggestion.suggestion}?` };
				}
				if (assessment.decision !== "correct" || !assessment.suggestion) return undefined;
				return {
					input: { ...record, file_path: assessment.suggestion },
					notes: [assessment.message ?? `Used ${assessment.suggestion} instead of ${filePath}.`],
				};
			},
		};
	});
}
