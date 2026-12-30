import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
		expect(editDistance("fodler", "folder")).toBe(2);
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
	});

	test("calibration shifts thresholds after accepted corrections or insistence", () => {
		const start = { accepted: 0, insisted: 0, threshold: 0.72 };
		const less = updateCalibration(start, "accepted");
		expect(less.threshold).toBeLessThan(start.threshold);
		const more = updateCalibration(start, "insisted");
		expect(more.threshold).toBeGreaterThan(start.threshold);
	});

	test("path suggestion finds a misspelled missing directory", () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-di-path-"));
		try {
			mkdirSync(join(dir, "folder"));
			const found = suggestPathCorrection(join(dir, "fodler", "note.txt"), dir);
			expect(found?.suggestion).toBe(join(dir, "folder", "note.txt"));
			expect(suggestPathCorrection(join(dir, "folder", "note.txt"), dir)).toBeUndefined();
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
			const created = await writeTool.call({ file_path: join(dir, "fodler", "new.txt"), content: "x" }, {} as never);
			expect(calls[0]).toBe(join(dir, "folder", "new.txt"));
			expect(created.isError).not.toBe(true);
			expect(created.content.some((block) => block.type === "text" && block.text.includes("likely typo"))).toBe(true);
			const risky = await writeTool.call({ file_path: join(dir, "fodler", "existing.txt"), content: "x" }, {} as never);
			expect(risky.isError).toBe(true);
			expect(calls.length).toBe(1);
			const exact = await writeTool.call({ file_path: join(dir, "folder", "new.txt"), content: "x" }, {} as never);
			expect(calls.length).toBe(2);
			expect(exact.content[0]?.type === "text" ? exact.content[0].text : "").toContain("folder");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
