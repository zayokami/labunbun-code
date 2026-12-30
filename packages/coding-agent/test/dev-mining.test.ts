import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harvestEvidence, minePrinciples } from "../src/dev-mining.ts";

function writeJsonl(path: string, records: unknown[]): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
}

describe("read-only session mining", () => {
	test("keeps human directives from all clients and filters tool, sidechain and meta sessions", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-dm-"));
		try {
			writeJsonl(join(home, ".claude", "projects", "p1", "s1.jsonl"), [
				{
					type: "user",
					message: { role: "user", content: "请先复现问题并追到底层根因，不要治标。" },
					sessionId: "c1",
					timestamp: "2026-12-01T10:00:00Z",
				},
				{ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "x" }] }, sessionId: "c1" },
				{ type: "user", isSidechain: true, message: { role: "user", content: "请复现根因" }, sessionId: "c1" },
				{
					type: "user",
					message: { role: "user", content: "<system-reminder>secret reminder</system-reminder>" },
					sessionId: "c1",
				},
			]);
			writeJsonl(join(home, ".codex", "sessions", "2026", "s2.jsonl"), [
				{
					role: "user",
					content: "请先做最小复现，追查底层根因，别只改表象。",
					session_id: "x2",
					timestamp: "2026-12-02T10:00:00Z",
				},
			]);
			writeJsonl(join(home, ".minimax", "v2", "sessions", "m1", "messages.jsonl"), [
				{
					role: "user",
					content: "请追根因，先复现问题，不要治标。",
					sessionId: "m1",
					createdAt: "2026-12-03T10:00:00Z",
				},
			]);
			writeJsonl(join(home, ".labunbun", "projects", "p", "own.jsonl"), [
				{
					type: "user",
					message: { role: "user", content: "我们在讨论会话工作原则和经典理论，请记下来。" },
					sessionId: "meta1",
					timestamp: "2026-12-04T10:00:00Z",
				},
			]);
			const { evidence, scannedSessions } = harvestEvidence({ home, now: Date.parse("2026-12-20T00:00:00Z") });
			expect(scannedSessions).toBe(3);
			expect(evidence.length).toBe(3);
			expect(evidence.every((unit) => unit.categories.includes("root-cause"))).toBe(true);
			expect(evidence.some((unit) => unit.text.includes("secret reminder"))).toBe(false);
			expect(evidence.some((unit) => unit.sessionId === "meta1")).toBe(false);
			expect(new Set(evidence.map((unit) => unit.client))).toEqual(new Set(["claude", "codex", "minimax"]));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("emits a principle only after three independent sessions and keeps quote metadata", () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-dm2-"));
		try {
			for (let i = 1; i <= 3; i++) {
				writeJsonl(join(home, ".claude", "projects", "p", `s${i}.jsonl`), [
					{
						type: "user",
						message: { role: "user", content: `请先复现问题并追到底层根因，不要治标（案例${i}）。` },
						sessionId: `s${i}`,
						timestamp: `2026-12-0${i}T10:00:00Z`,
					},
				]);
			}
			const report = minePrinciples({ home, now: Date.parse("2026-12-20T00:00:00Z") });
			expect(report.principles.length).toBeGreaterThanOrEqual(1);
			const principle = report.principles.find((entry) => entry.theory === "根因分析");
			expect(principle?.evidenceCount).toBe(3);
			expect(principle?.quotes.length).toBe(2);
			expect(principle?.quotes[0]?.sessionId.length).toBe(10);
			expect(report.text).toContain("根因分析");
			expect(report.text).toContain("抽样：");
			expect(report.text).toContain("推断：");
			expect(report.text).toContain("未覆盖：");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
