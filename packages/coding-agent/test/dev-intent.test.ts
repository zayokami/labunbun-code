import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnyTool } from "@labunbun/agent";
import {
	assessIntent,
	editDistance,
	findTypoCandidates,
	suggestPathCorrection,
	updateCalibration,
	wrapIntentTools,
} from "../src/dev-intent.ts";

describe("intent calibration", () => {
	test("edit distance and typo candidates find likely misspellings without matching unrelated names", () => {
		expect(editDistance("fodler", "folder")).toBe(1);
		expect(editDistance("folder", "folder")).toBe(0);
		const candidates = findTypoCandidates("fodler", ["folder", "src", "package.json", "builder"]);
		expect(candidates[0]?.suggestion).toBe("folder");
		expect(candidates.some((entry) => entry.suggestion === "builder")).toBe(false);
		expect(findTypoCandidates("folder", ["folder"])).toEqual([]);
	});

	test("low-risk reversible typos are corrected with disclosure, risky ones ask, insistence wins", () => {
		const corrected = assessIntent({ target: "fodler", candidates: ["folder"], reversible: true, risk: "low" });
		expect(corrected.decision).toBe("correct");
		expect(corrected.suggestion).toBe("folder");
		expect(corrected.message).toContain("likely typo");
		const risky = assessIntent({ target: "prod-db", candidates: ["prod-db1"], reversible: false, risk: "high" });
		expect(risky.decision).toBe("ask");
		const insisted = assessIntent({
			target: "fodler",
			candidates: ["folder"],
			reversible: true,
			risk: "low",
			insisted: true,
		});
		expect(insisted.decision).toBe("execute");
		const clean = assessIntent({ target: "folder", candidates: ["folder"], reversible: true, risk: "low" });
		expect(clean.decision).toBe("execute");
		const ambiguous = assessIntent({
			target: "fodler",
			candidates: ["folder", "fodder"],
			reversible: true,
			risk: "low",
		});
		expect(ambiguous.decision).toBe("execute");
	});

	test("calibration shifts thresholds after accepted corrections or insistence", () => {
		const start = { accepted: 0, insisted: 0, threshold: 0.72 };
		const less = updateCalibration(start, "accepted");
		expect(less.threshold).toBeLessThan(start.threshold);
		const more = updateCalibration(start, "insisted");
		expect(more.threshold).toBeGreaterThan(start.threshold);
	});

	test("path suggestion finds a misspelled missing directory and refuses protected or ambiguous targets", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-di-path-"));
		try {
			mkdirSync(join(dir, "folder"));
			mkdirSync(join(dir, "fodder"));
			mkdirSync(join(dir, ".git"));
			const found = suggestPathCorrection(join(dir, "foldr", "note.txt"), dir);
			expect(found?.suggestion).toBe(join(dir, "folder", "note.txt"));
			expect(suggestPathCorrection(join(dir, "folder", "note.txt"), dir)).toBeUndefined();
			expect(suggestPathCorrection(join(dir, "fodler", "note.txt"), dir)).toBeUndefined();
			expect(suggestPathCorrection(join(dir, ".gti", "config"), dir)).toBeUndefined();
			expect(suggestPathCorrection(join(dir, "..", "outside", "x.txt"), dir)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("tool wrapper corrects a reversible new path with a note and asks before risky overwrite", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-di-wrap-"));
		try {
			mkdirSync(join(dir, "folder"));
			writeFileSync(join(dir, "folder", "existing.txt"), "hello", "utf8");
			const calls: unknown[] = [];
			const make = (name: string) =>
				({
					name,
					call: async (input: Record<string, unknown>) => {
						calls.push(input.file_path);
						return { content: [{ type: "text", text: `ok ${String(input.file_path)}` }] };
					},
				}) as unknown as AnyTool;
			const wrapped = wrapIntentTools([make("Write")], { cwd: dir });
			const writeTool = wrapped[0];
			if (!writeTool) throw new Error("wrapped tool missing");
			const prepared = writeTool.prepareInput?.({
				file_path: join(dir, "fodler", "new.txt"),
				content: "x",
			}) as { input?: Record<string, unknown>; notes?: string[]; error?: string } | undefined;
			expect(prepared?.error).toBeUndefined();
			expect(prepared?.input?.file_path).toBe(join(dir, "folder", "new.txt"));
			expect(prepared?.notes?.[0]).toContain("likely typo");
			const created = await writeTool.call(prepared?.input, {} as never);
			expect(calls[0]).toBe(join(dir, "folder", "new.txt"));
			expect(created.isError).not.toBe(true);
			const risky = writeTool.prepareInput?.({
				file_path: join(dir, "fodler", "existing.txt"),
				content: "x",
			}) as { input?: Record<string, unknown>; error?: string } | undefined;
			expect(risky?.error).toBeDefined();
			expect(calls.length).toBe(1);
			expect(writeTool.prepareInput?.({ file_path: join(dir, "folder", "new.txt"), content: "x" })).toBeUndefined();
			const exact = await writeTool.call({ file_path: join(dir, "folder", "new.txt"), content: "x" }, {} as never);
			expect(calls.length).toBe(2);
			expect(exact.content[0]?.type === "text" ? exact.content[0].text : "").toContain("folder");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("Bash wrapper corrects safe command typos, refuses dangerous ones and applies a local build fix on failure", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-di-bash-"));
		try {
			writeFileSync(join(dir, "package.json"), '{"name": "x", "deps": {"a": 1,},}', "utf8");
			const captured: string[] = [];
			const bash = {
				name: "Bash",
				call: async (input: unknown) => {
					const record = input as { command: string };
					captured.push(record.command);
					if (record.command === "bun broken") {
						return {
							content: [{ type: "text", text: "JSONParseError: trailing comma in package.json" }],
							isError: true,
						};
					}
					return { content: [{ type: "text", text: "ok" }], isError: false };
				},
			} as unknown as AnyTool;
			const wrapped = wrapIntentTools([bash], { cwd: dir });
			const tool = wrapped[0];
			if (!tool) throw new Error("wrapped bash missing");
			const prepared = tool.prepareInput?.({ command: "git stauts" }) as
				| { input?: Record<string, unknown>; notes?: string[]; error?: string }
				| undefined;
			expect(prepared?.input?.command).toBe("git status");
			expect(prepared?.notes?.[0]).toContain("local heuristic");
			await tool.call(prepared?.input, {} as never);
			expect(captured[0]).toBe("git status");
			expect(tool.prepareInput?.({ command: "git claen -fd" })).toBeUndefined();
			expect(tool.prepareInput?.({ command: "git pusj" })).toBeUndefined();
			const fixed = await tool.call({ command: "bun broken" }, {} as never);
			expect(
				fixed.content.some((block) => block.type === "text" && block.text.includes("removed trailing JSON comma")),
			).toBe(true);
			expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))).toEqual({ name: "x", deps: { a: 1 } });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
