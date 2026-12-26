import { describe, expect, test } from "bun:test";
import {
	DEFAULT_TERMINAL_CAPABILITIES,
	resolveTerminalCapabilities,
	type TerminalCapabilities,
} from "../src/terminal-profile.ts";
import { resolveFocusStyle, resolveTextStyle } from "../src/text-hierarchy.ts";
import { BUILT_IN_THEMES, DARK_THEME, HIGH_CONTRAST_DARK } from "../src/theme.ts";

const legacy = resolveTerminalCapabilities({ override: "vt100+" });

describe("text hierarchy levels", () => {
	test("default colors follow the level", () => {
		expect(resolveTextStyle("title", "default", DARK_THEME).color).toBe(DARK_THEME.text);
		expect(resolveTextStyle("section", "default", DARK_THEME).color).toBe(DARK_THEME.textMuted);
		expect(resolveTextStyle("body", "default", DARK_THEME).color).toBe(DARK_THEME.text);
		expect(resolveTextStyle("secondary", "default", DARK_THEME).color).toBe(DARK_THEME.textMuted);
		expect(resolveTextStyle("hint", "default", DARK_THEME).color).toBe(DARK_THEME.textMuted);
	});

	test("title and section are bold when the terminal supports it", () => {
		expect(resolveTextStyle("title", "accent", DARK_THEME).bold).toBe(true);
		expect(resolveTextStyle("section", "default", DARK_THEME).bold).toBe(true);
		expect(resolveTextStyle("body", "default", DARK_THEME).bold).toBe(false);
		expect(resolveTextStyle("secondary", "default", DARK_THEME).bold).toBe(false);
		expect(resolveTextStyle("hint", "default", DARK_THEME).bold).toBe(false);
	});

	test("user input and tool names carry emphasis in body text", () => {
		expect(resolveTextStyle("body", "user", DARK_THEME).bold).toBe(true);
		expect(resolveTextStyle("body", "tool", DARK_THEME).bold).toBe(true);
		expect(resolveTextStyle("body", "args", DARK_THEME).bold).toBe(false);
		expect(resolveTextStyle("body", "output", DARK_THEME).bold).toBe(false);
	});

	test("a terminal without bold falls back to colour and marks", () => {
		const noBold: TerminalCapabilities = { ...DEFAULT_TERMINAL_CAPABILITIES, bold: false };
		expect(resolveTextStyle("title", "accent", DARK_THEME, noBold).bold).toBe(false);
		expect(resolveTextStyle("body", "tool", DARK_THEME, noBold).bold).toBe(false);
		expect(resolveTextStyle("body", "error", DARK_THEME, noBold).bold).toBe(false);
		expect(resolveTextStyle("body", "error", DARK_THEME, noBold).color).toBe(DARK_THEME.error);
	});

	test("only hints dim, and only when the terminal has dim", () => {
		expect(resolveTextStyle("hint", "default", DARK_THEME).dimColor).toBe(true);
		expect(resolveTextStyle("hint", "default", DARK_THEME, legacy).dimColor).toBe(false);
		expect(resolveTextStyle("secondary", "default", DARK_THEME).dimColor).toBe(false);
		expect(resolveTextStyle("body", "output", DARK_THEME, legacy).dimColor).toBe(false);
		expect(resolveTextStyle("title", "default", DARK_THEME).dimColor).toBe(false);
	});

	test("hint text keeps its muted colour even without dim support", () => {
		const style = resolveTextStyle("hint", "default", DARK_THEME, legacy);
		expect(style).toMatchObject({ color: DARK_THEME.textMuted, dimColor: false });
	});

	test("state text never dims, even on a hint row", () => {
		for (const tone of ["error", "warning", "success", "permission"] as const) {
			const style = resolveTextStyle("hint", tone, DARK_THEME);
			expect(style.dimColor, tone).toBe(false);
			expect(style.color, tone).toBe(DARK_THEME[tone]);
		}
	});

	test("state weight follows the theme's bold flags", () => {
		expect(resolveTextStyle("body", "error", DARK_THEME).bold).toBe(DARK_THEME.bold.error);
		expect(resolveTextStyle("body", "warning", DARK_THEME).bold).toBe(DARK_THEME.bold.warning);
		expect(resolveTextStyle("body", "success", DARK_THEME).bold).toBe(DARK_THEME.bold.success);
		expect(resolveTextStyle("body", "warning", HIGH_CONTRAST_DARK).bold).toBe(true);
		expect(resolveTextStyle("body", "success", HIGH_CONTRAST_DARK).bold).toBe(true);
	});
});

describe("text hierarchy tones", () => {
	test("every tone resolves to its semantic token", () => {
		const expected = {
			accent: DARK_THEME.accent,
			user: DARK_THEME.userInput,
			tool: DARK_THEME.toolName,
			args: DARK_THEME.toolArgs,
			output: DARK_THEME.toolOutput,
			thinking: DARK_THEME.thinking,
			permission: DARK_THEME.permission,
			success: DARK_THEME.success,
			warning: DARK_THEME.warning,
			error: DARK_THEME.error,
			pending: DARK_THEME.pending,
			agent: DARK_THEME.agent,
		} as const;
		for (const [tone, color] of Object.entries(expected)) {
			expect(resolveTextStyle("body", tone as keyof typeof expected, DARK_THEME).color, tone).toBe(color);
		}
	});

	test("no non-focus role requests inverse video", () => {
		for (const theme of BUILT_IN_THEMES.values()) {
			for (const level of ["title", "section", "body", "secondary", "hint"] as const) {
				expect(resolveTextStyle(level, "default", theme).inverse).toBe(false);
			}
		}
	});
});

describe("focus style", () => {
	test("uses inverse video, bold, and the selection colour", () => {
		expect(resolveFocusStyle(DARK_THEME, DEFAULT_TERMINAL_CAPABILITIES)).toEqual({
			color: DARK_THEME.selection,
			bold: true,
			dimColor: false,
			inverse: true,
		});
	});

	test("keeps the marker fallback when inverse is unavailable", () => {
		const noInverse: TerminalCapabilities = { ...DEFAULT_TERMINAL_CAPABILITIES, inverse: false };
		expect(resolveFocusStyle(DARK_THEME, noInverse).inverse).toBe(false);
		expect(resolveFocusStyle(DARK_THEME, noInverse).bold).toBe(true);
		expect(resolveFocusStyle(DARK_THEME, noInverse).color).toBe(DARK_THEME.selection);
	});

	test("legacy profiles keep inverse and bold", () => {
		const style = resolveFocusStyle(DARK_THEME, legacy);
		expect(style.inverse).toBe(true);
		expect(style.bold).toBe(true);
	});
});
