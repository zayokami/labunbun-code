import { describe, expect, test } from "bun:test";
import { clearScreenFor } from "../src/components/REPL.tsx";
import { detectAppearance } from "../src/detect-appearance.ts";
import { notificationSequence } from "../src/notify.ts";
import { StyleTable } from "../src/render/cell-style.ts";
import { TerminalScreen } from "../src/render/terminal-screen.ts";
import { createKeypadNormalizer } from "../src/terminal-input.ts";
import { resolveTerminalCapabilities } from "../src/terminal-profile.ts";

const profile = (term: string) => resolveTerminalCapabilities({ env: { TERM: term } });

describe("renderer capability adaptation", () => {
	test("VT220 screen has no alternate screen, no sync markers and no truecolor", () => {
		const writes: string[] = [];
		const screen = new TerminalScreen({
			stream: { write: (data) => writes.push(data) },
			columns: 4,
			rows: 2,
			capabilities: profile("vt220"),
		});
		expect(writes.join("")).not.toContain("?1049h");
		expect(writes.join("")).not.toContain("?2026h");
		screen.paint((back, styles) => {
			const style = styles.intern({ fg: [255, 0, 0], bold: true, italic: true });
			back.setCell(0, 0, "A", style);
		});
		const painted = writes.join("");
		expect(painted).not.toContain("38;2");
		expect(painted).not.toContain("?2026");
		expect(painted).not.toContain("3m");
		screen.dispose();
	});

	test("xterm-r6 maps alternate screen to save/restore and DEC 47 and quantizes colour", () => {
		const writes: string[] = [];
		const styles = new StyleTable(profile("xterm-r6"));
		expect(styles.sgr(styles.intern({ fg: [255, 0, 0] }))).toBe("\x1b[0;31m");
		const screen = new TerminalScreen({
			stream: { write: (data) => writes.push(data) },
			columns: 4,
			rows: 2,
			capabilities: profile("xterm-r6"),
		});
		expect(writes).toEqual(["\x1b7\x1b[?47h", "\x1b[?25l"]);
		screen.dispose();
		expect(writes.slice(-3)).toEqual(["\x1b[0m", "\x1b[?47l\x1b8", "\x1b[?25h"]);
	});
});

describe("input compatibility", () => {
	test("legacy normalizer converts 8-bit C1 controls and keypad enter", () => {
		const normalize = createKeypadNormalizer({ legacy: true });
		expect(normalize("\u009bA")).toBe("\x1b[A");
		expect(normalize("\u008fA")).toBe("\x1bOA");
		expect(normalize("\u009d0;t")).toBe("\x1b]0;t");
		expect(normalize("\x1bOM")).toBe("\r");
		expect(normalize("\x1b[57410u")).toBe("/");
		// Partial CSI still survives across chunks.
		expect(normalize("\x1b[574")).toBe("");
		expect(normalize("10u")).toBe("/");
	});

	test("modern normalizer leaves a bare keypad-enter sequence alone", () => {
		const normalize = createKeypadNormalizer();
		expect(normalize("\x1bOM")).toBe("\x1bOM");
	});
});

describe("terminal chrome fallbacks", () => {
	test("clearScreenFor removes 3J on legacy profiles", () => {
		expect(clearScreenFor(profile("vt220"))).toBe("\x1b[2J\x1b[H");
		expect(clearScreenFor(profile("xterm-r6"))).toBe("\x1b[2J\x1b[H");
		expect(clearScreenFor(profile("xterm-256color"), true)).toBe("\x1b[2J\x1b[H");
	});

	test("notificationSequence respects profile delivery mode", () => {
		expect(notificationSequence("done", { TERM_PROGRAM: "kitty" }, profile("vt220"))).toBe("\x07");
		expect(notificationSequence("done", { TERM_PROGRAM: "kitty" }, { notifications: "none" })).toBe("");
		expect(notificationSequence("done", { TERM_PROGRAM: "kitty" }, profile("xterm-256color"))).toBe("\x1b]9;done\x07");
	});

	test("detectAppearance sends no query under a profile that cannot answer them", async () => {
		const writes: string[] = [];
		const stdin = {
			isTTY: true,
			isRaw: false,
			isPaused: () => true,
			readableFlowing: false,
			setRawMode: () => {},
			on: () => {},
			removeAllListeners: () => {},
			listeners: () => [],
			off: () => {},
			pause: () => {},
			resume: () => {},
		};
		const stdout = { isTTY: true, write: (data: string) => writes.push(data) };
		const appearance = await detectAppearance({
			stdin: stdin as never,
			stdout: stdout as never,
			env: {},
			capabilities: profile("vt220"),
		});
		expect(appearance).toBe("dark");
		expect(writes).toEqual([]);
	});
});
