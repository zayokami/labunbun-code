/**
 * The status row's wording: the plain thinking label and the footer's spelling
 * of a finished turn's duration.
 */
import { describe, expect, test } from "bun:test";
import { formatDoneLine, THINKING_LABEL } from "../src/flavor.ts";

describe("the status wording", () => {
	test("the thinking label stays plain however long a thought runs", () => {
		expect(THINKING_LABEL).toBe("Thinking…");
	});

	test("a finished turn spells its duration the way the status row spells time", () => {
		expect(formatDoneLine(0)).toBe("Done in 0s");
		expect(formatDoneLine(65_000)).toBe("Done in 1m 05s");
		expect(formatDoneLine(3_661_000)).toBe("Done in 1h 01m 01s");
	});
});
