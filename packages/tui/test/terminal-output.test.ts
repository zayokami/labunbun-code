import { describe, expect, test } from "bun:test";
import { filterTerminalOutput, installTerminalOutputAdapter, TerminalOutputFilter } from "../src/terminal-output.ts";
import { resolveTerminalCapabilities } from "../src/terminal-profile.ts";

const profile = (term: string) => resolveTerminalCapabilities({ env: { TERM: term } });
const modern = profile("xterm-256color");
const vt220 = profile("vt220");
const vt100 = profile("vt100+");
const xtermR6 = profile("xterm-r6");
const xterm = profile("xterm");

describe("SGR filtering", () => {
	test("modern keeps truecolor and attributes unchanged", () => {
		const sgr = "\x1b[1;3;38;2;10;20;30;48;5;200m";
		expect(filterTerminalOutput(sgr, modern)).toBe(sgr);
	});

	test("monochrome drops colours and unsupported attributes, keeping bold/underline/inverse", () => {
		expect(filterTerminalOutput("\x1b[38;2;255;0;0mtext", vt220)).toBe("text");
		expect(filterTerminalOutput("\x1b[1;3;4;7;9;31mtext", vt220)).toBe("\x1b[1;4;7mtext");
		expect(filterTerminalOutput("\x1b[31;1;4mtext\x1b[0m", vt100)).toBe("\x1b[1;4mtext\x1b[0m");
		expect(filterTerminalOutput("\x1b[0m", vt220)).toBe("\x1b[0m");
	});

	test("xterm-r6 quantizes truecolor and 256-colour values to the eight-colour palette", () => {
		expect(filterTerminalOutput("\x1b[38;2;255;0;0mA", xtermR6)).toBe("\x1b[31mA");
		expect(filterTerminalOutput("\x1b[38;5;196mA", xtermR6)).toBe("\x1b[31mA");
		expect(filterTerminalOutput("\x1b[48;2;0;128;0mA", xtermR6)).toBe("\x1b[42mA");
		expect(filterTerminalOutput("\x1b[34mA", xtermR6)).toBe("\x1b[34mA");
	});

	test("xterm keeps the sixteen ANSI colours and maps 256/truecolor down", () => {
		expect(filterTerminalOutput("\x1b[94mA", xterm)).toBe("\x1b[94mA");
		expect(filterTerminalOutput("\x1b[38;2;255;0;0mA", xterm)).toBe("\x1b[91mA");
		expect(filterTerminalOutput("\x1b[38;5;196mA", xterm)).toBe("\x1b[91mA");
	});

	test("240 - 255 grayscale and malformed extended colour survive safely", () => {
		expect(filterTerminalOutput("\x1b[38;2;1;2mA", modern)).toBe("A");
		expect(filterTerminalOutput("plain text", vt220)).toBe("plain text");
	});
});

describe("protocol sequence filtering", () => {
	test("legacy profiles strip kitty, bracketed paste, sync output, cursor hide, and OSC chrome", () => {
		const input =
			"\x1b[?u\x1b[>1u" +
			"\x1b[?2004h" +
			"\x1b[?2026hframe\x1b[?2026l" +
			"\x1b[?25l" +
			"\x1b]0;title\x07" +
			"\x1b]9;notice\x07" +
			"\x1b[?1049hmain";
		expect(filterTerminalOutput(input, vt220)).toBe("frame\x1b[?25lmain");
	});

	test("xterm-r6 maps 1049 to save/restore plus DEC 47", () => {
		expect(filterTerminalOutput("\x1b[?1049hA\x1b[?1049l", xtermR6)).toBe("\x1b7\x1b[?47hA\x1b[?47l\x1b8");
	});

	test("xterm keeps 1049 and bracketed paste, but still drops kitty negotiation and sync output", () => {
		expect(filterTerminalOutput("\x1b[?1049h\x1b[?2004h\x1b[?2026h\x1b[?uA", xterm)).toBe("\x1b[?1049h\x1b[?2004hA");
	});

	test("legacy profiles strip terminal queries and keep ordinary cursor/erase sequences", () => {
		expect(filterTerminalOutput("\x1b[c\x1b[6n\x1b[2J\x1b[1;1H", vt220)).toBe("\x1b[2J\x1b[1;1H");
		expect(filterTerminalOutput("\x1b[3J", vt220)).toBe("");
		expect(filterTerminalOutput("\x1b[3J", modern)).toBe("\x1b[3J");
	});

	test("OSC 8 hyperlinks and OSC 52 clipboard are stripped on legacy profiles", () => {
		expect(filterTerminalOutput("\x1b]8;;https://example.test\x07link\x1b]8;;\x07", vt220)).toBe("link");
		expect(filterTerminalOutput("\x1b]52;c;YWJj\x07", vt220)).toBe("");
		expect(filterTerminalOutput("\x1b]0;title\x07", xterm)).toBe("\x1b]0;title\x07");
	});
});

describe("streaming and adapter", () => {
	test("an escape sequence split across chunks is buffered, not leaked", () => {
		const filter = new TerminalOutputFilter(vt220);
		expect(filter.push("\x1b[38;2;25")).toBe("");
		expect(filter.push("5;0;0mred\x1b[2")).toBe("red");
		expect(filter.push("J")).toBe("\x1b[2J");
		expect(filter.flush()).toBe("");
	});

	test("oversized pending data is passed through rather than held forever", () => {
		const filter = new TerminalOutputFilter(vt220, { maxPending: 8 });
		expect(filter.push("\x1b]0;this is longer than the pending cap")).toContain("\x1b]0;");
	});

	test("installTerminalOutputAdapter wraps write and end and can be restored", () => {
		const writes: string[] = [];
		let ended = false;
		const stream = {
			write(data: unknown) {
				writes.push(typeof data === "string" ? data : Buffer.from(data as Buffer).toString("utf8"));
				return true;
			},
			end() {
				ended = true;
			},
		};
		const restore = installTerminalOutputAdapter(stream, vt220);
		stream.write("\x1b[31mred\x1b[0m\x1b[?2004h");
		stream.write(Buffer.from("\x1b[?2026h", "utf8"));
		stream.end();
		expect(writes).toEqual(["red\x1b[0m"]);
		expect(ended).toBe(true);
		restore();

		const after: string[] = [];
		stream.write = (data: unknown) => {
			after.push(String(data));
			return true;
		};
		stream.write("\x1b[31mraw\x1b[0m");
		expect(after).toEqual(["\x1b[31mraw\x1b[0m"]);
	});
});
