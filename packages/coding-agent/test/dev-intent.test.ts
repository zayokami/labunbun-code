import { describe, expect, test } from "bun:test";
import { assessIntent, editDistance, findTypoCandidates, updateCalibration } from "../src/dev-intent.ts";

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
});
