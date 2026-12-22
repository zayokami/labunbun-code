import { describe, expect, test } from "bun:test";
import {
	createKeypadNormalizer,
	dropLastChar,
	enterRawModeEarly,
	normalizeKeypadInput,
	normalizeKeypadSequences,
} from "../src/terminal-input.ts";

describe("dropLastChar", () => {
	test("removes one ASCII or CJK character", () => {
		expect(dropLastChar("abc")).toBe("ab");
		expect(dropLastChar("你好")).toBe("你");
	});

	test("removes a whole emoji, not half of its surrogate pair", () => {
		expect(dropLastChar("ok😀")).toBe("ok");
		expect("ok😀".slice(0, -1)).not.toBe("ok");
	});

	test("removes a base character together with its combining mark", () => {
		expect(dropLastChar("aé")).toBe("a");
	});

	test("an empty string stays empty", () => {
		expect(dropLastChar("")).toBe("");
	});
});

describe("enterRawModeEarly", () => {
	test("switches a TTY to raw mode, so the kitty query answer is read and not echoed", () => {
		const calls: boolean[] = [];
		const entered = enterRawModeEarly({ isTTY: true, setRawMode: (mode) => calls.push(mode) });
		expect(entered).toBe(true);
		expect(calls).toEqual([true]);
	});

	test("leaves a stream that is not a TTY alone", () => {
		const calls: boolean[] = [];
		expect(enterRawModeEarly({ isTTY: false, setRawMode: (mode) => calls.push(mode) })).toBe(false);
		expect(enterRawModeEarly({ setRawMode: (mode) => calls.push(mode) })).toBe(false);
		expect(calls).toEqual([]);
	});

	test("leaves a stream that cannot switch modes alone", () => {
		expect(enterRawModeEarly({ isTTY: true })).toBe(false);
	});

	test("a stream that refuses the switch is not an error", () => {
		const refusing = {
			isTTY: true,
			setRawMode: () => {
				throw new Error("EIO");
			},
		};
		expect(enterRawModeEarly(refusing)).toBe(false);
	});
});

describe("keypad kitty keyboard sequences", () => {
	test("a keypad slash arrives as the character a legacy terminal sends", () => {
		expect(normalizeKeypadSequences("\x1b[57410u")).toBe("/");
		expect(normalizeKeypadSequences("\x1b[57410;1u")).toBe("/");
		expect(normalizeKeypadSequences("\x1b[57410;2u")).toBe("/");
		// Num Lock is reported in the kitty modifier field (bit 128): ;129 is
		// Num Lock with no shortcut modifier.
		expect(normalizeKeypadSequences("\x1b[57410;129u")).toBe("/");
		expect(normalizeKeypadSequences("\x1b[57411;129u\x1b[57412;129u\x1b[57413;129u")).toBe("*-+");
	});

	test("other keypad keys become their typed characters and legacy navigation sequences", () => {
		expect(normalizeKeypadSequences("\x1b[57399u\x1b[57408u\x1b[57409u\x1b[57413u")).toBe("09.+");
		expect(normalizeKeypadSequences("\x1b[57410u\x1b[57411u\x1b[57412u\x1b[57413u")).toBe("/*-+");
		expect(normalizeKeypadSequences("\x1b[57414u")).toBe("\r");
		expect(normalizeKeypadSequences("\x1b[57417u\x1b[57419u\x1b[57426u")).toBe("\x1b[D\x1b[A\x1b[3~");
	});

	test("application keypad sequences without kitty protocol also work", () => {
		expect(normalizeKeypadSequences("\x1bOo\x1bOp\x1bOn\x1bOM")).toBe("/0.\x1bOM");
	});

	test("leaves ordinary text and unmodified kitty keys alone", () => {
		expect(normalizeKeypadSequences("/th")).toBe("/th");
		expect(normalizeKeypadSequences("\x1b[13;2u")).toBe("\x1b[13;2u");
		expect(normalizeKeypadSequences("\x1b[57410;5u")).toBe("\x1b[57410;5u");
	});

	test("a keypad sequence split across reads is held until its final byte", () => {
		const normalize = createKeypadNormalizer();
		expect(normalize("\x1b[574")).toBe("");
		expect(normalize("10u")).toBe("/");
		expect(normalize("/")).toBe("/");
	});

	test("a keypad slash reaches a prompt handler through the stream wrapper", async () => {
		const chunks = ["\x1b[57410u", "x"];
		const fake = {
			isTTY: true,
			setRawMode: () => {},
			read: () => chunks.shift() ?? null,
		} as unknown as NodeJS.ReadStream;
		const wrapped = normalizeKeypadInput(fake);
		expect(wrapped.read()).toBe("/");
		expect(wrapped.read()).toBe("x");
		expect(wrapped.read()).toBeNull();
	});
});
