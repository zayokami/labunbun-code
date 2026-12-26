import { describe, expect, test } from "bun:test";
import { inkInteractive } from "../src/app.tsx";

describe("explicit Ink interactive mode", () => {
	test("both sides of a real terminal enable live frames", () => {
		expect(inkInteractive({ isTTY: true }, { isTTY: true })).toBe(true);
	});

	test("a piped stream keeps Ink's non-interactive path", () => {
		expect(inkInteractive({ isTTY: true }, { isTTY: false })).toBe(false);
		expect(inkInteractive({ isTTY: false }, { isTTY: true })).toBe(false);
		expect(inkInteractive({}, {})).toBe(false);
	});
});
