import { describe, expect, test } from "bun:test";
import { normalizeTerminalSize } from "../src/terminal-size.ts";

describe("normalizeTerminalSize", () => {
	test("keeps positive finite dimensions", () => {
		expect(normalizeTerminalSize({ columns: 112, rows: 40 })).toEqual({ columns: 112, rows: 40 });
		expect(normalizeTerminalSize({ columns: 99.9, rows: 30.2 })).toEqual({ columns: 99, rows: 30 });
	});

	test("falls back on missing, zero, negative or non-finite values", () => {
		expect(normalizeTerminalSize(undefined)).toEqual({ columns: 80, rows: 24 });
		expect(normalizeTerminalSize({})).toEqual({ columns: 80, rows: 24 });
		expect(normalizeTerminalSize({ columns: 0, rows: 0 })).toEqual({ columns: 80, rows: 24 });
		expect(normalizeTerminalSize({ columns: -5, rows: Number.NaN })).toEqual({ columns: 80, rows: 24 });
		expect(normalizeTerminalSize({ columns: Number.POSITIVE_INFINITY, rows: 10 })).toEqual({
			columns: 80,
			rows: 10,
		});
	});
});
