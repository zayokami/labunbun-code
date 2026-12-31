import { describe, expect, test } from "bun:test";
import {
	activityLevelGlyphs,
	batteryGlyphs,
	boxBorderStyle,
	dotGlyph,
	resultLead,
	spinnerFrames,
} from "../src/terminal-glyphs.ts";
import {
	DEFAULT_TERMINAL_CAPABILITIES,
	describeTerminalProfile,
	parseTerminalProfileId,
	resolveTerminalCapabilities,
} from "../src/terminal-profile.ts";
import { ASCII_MARKS, parseThemeColor, projectThemeColor, projectThemeForTerminal } from "../src/terminal-theme.ts";
import { DARK_THEME } from "../src/themes/dark.ts";
import { deriveTheme } from "../src/themes/tokens.ts";

describe("terminal profile resolution", () => {
	test("recognises the legacy emulations from TERM", () => {
		expect(resolveTerminalCapabilities({ env: { TERM: "vt100+" } })).toMatchObject({
			id: "vt100+",
			source: "term",
			term: "vt100+",
			color: "none",
			alternateScreen: "none",
			queries: false,
			kittyKeyboard: false,
			unicodeGlyphs: false,
		});
		expect(resolveTerminalCapabilities({ env: { TERM: "vt220" } })).toMatchObject({
			id: "vt220",
			color: "none",
			cursorHide: true,
			bracketedPaste: false,
			keypad: "vt220",
		});
		expect(resolveTerminalCapabilities({ env: { TERM: "xterm-r6" } })).toMatchObject({
			id: "xterm-r6",
			color: "ansi8",
			alternateScreen: "dec47",
			bracketedPaste: false,
			synchronizedOutput: false,
		});
		expect(resolveTerminalCapabilities({ env: { TERM: "xterm" } })).toMatchObject({
			id: "xterm",
			color: "ansi16",
			alternateScreen: "dec1049",
			bracketedPaste: true,
			kittyKeyboard: false,
		});
	});

	test("named aliases map to the same profile", () => {
		expect(parseTerminalProfileId("vt100")).toBe("vt100+");
		expect(parseTerminalProfileId("vt102")).toBeUndefined();
		expect(parseTerminalProfileId("vt200")).toBe("vt220");
		expect(parseTerminalProfileId("vt220-8bit")).toBe("vt220");
		expect(parseTerminalProfileId("xterm-old")).toBe("xterm-r6");
		expect(parseTerminalProfileId("xterm-color")).toBe("xterm");
		expect(parseTerminalProfileId("not-a-terminal")).toBeUndefined();
	});

	test("modern xterm variants keep the existing auto behaviour", () => {
		for (const TERM of ["xterm-256color", "screen", "tmux-256color", "alacritty", undefined]) {
			const profile = resolveTerminalCapabilities({ env: { TERM } });
			expect(profile.id).toBe("auto");
			expect(profile.kittyKeyboard).toBe(true);
			expect(profile.synchronizedOutput).toBe(true);
			expect(profile.color).toBe("truecolor");
		}
		expect(DEFAULT_TERMINAL_CAPABILITIES.id).toBe("auto");
	});

	test("override precedence is flag, then LABUNBUN_TERM, then TERM", () => {
		const env = { TERM: "vt220", LABUNBUN_TERM: "xterm-r6" };
		expect(resolveTerminalCapabilities({ env })).toMatchObject({ id: "xterm-r6", source: "env" });
		expect(resolveTerminalCapabilities({ env, override: "vt100+" })).toMatchObject({ id: "vt100+", source: "flag" });
		expect(resolveTerminalCapabilities({ env, override: "auto" })).toMatchObject({ id: "auto", source: "flag" });
		expect(describeTerminalProfile(resolveTerminalCapabilities({ env }))).toBe(
			"xterm (X11R6) (LABUNBUN_TERM=xterm-r6)",
		);
		expect(describeTerminalProfile(resolveTerminalCapabilities({ env: { TERM: "vt220" } }))).toBe("VT220 (TERM=vt220)");
	});
});

describe("theme projection", () => {
	test("parses named, hex, rgb and ansi256 colours", () => {
		expect(parseThemeColor("red")).toEqual([128, 0, 0]);
		expect(parseThemeColor("#ff8000")).toEqual([255, 128, 0]);
		expect(parseThemeColor("#f80")).toEqual([255, 136, 0]);
		expect(parseThemeColor("rgb(1, 2, 3)")).toEqual([1, 2, 3]);
		expect(parseThemeColor("ansi256(196)")).toEqual([255, 0, 0]);
		expect(parseThemeColor("not-a-colour")).toBeUndefined();
	});

	test("quantizes to the profile palette and strips colour when none is available", () => {
		expect(projectThemeColor("#ff0000", "none")).toBe("");
		expect(projectThemeColor("#ff0000", "ansi8")).toBe("red");
		expect(projectThemeColor("#00ff00", "ansi16")).toBe("greenBright");
		expect(projectThemeColor("#ff0000", "ansi256")).toBe("ansi256(9)");
		expect(projectThemeColor("#123456", "truecolor")).toBe("#123456");
	});

	test("projects the theme, syntax group and marks per profile", () => {
		const coloured = deriveTheme(DARK_THEME, { text: "#ff0000", syntax: { keyword: "#00ff00" } });
		const mono = projectThemeForTerminal(coloured, resolveTerminalCapabilities({ env: { TERM: "vt220" } }));
		expect(mono.text).toBe("");
		expect(mono.accent).toBe("");
		expect(mono.syntax.keyword).toBe("");
		expect(mono.marks).toEqual(ASCII_MARKS);
		expect(mono.syntax.comment).toBe("");

		const eight = projectThemeForTerminal(coloured, resolveTerminalCapabilities({ env: { TERM: "xterm-r6" } }));
		expect(eight.text).toBe("red");
		expect(eight.syntax.keyword).toBe("green");
		expect(eight.accent).toBe("cyan");
	});

	test("projects agent tag colours and keeps the agent fallback when none survive", () => {
		const coloured = deriveTheme(DARK_THEME, { agent: "#ff0000", agentTags: ["#ff0000", "#00ff00"] });
		const eight = projectThemeForTerminal(coloured, resolveTerminalCapabilities({ env: { TERM: "xterm-r6" } }));
		expect(eight.agentTags).toEqual(["red", "green"]);

		const empty = deriveTheme(DARK_THEME, { agent: "#ff0000", agentTags: [] });
		const fallback = projectThemeForTerminal(empty, resolveTerminalCapabilities({ env: { TERM: "xterm-r6" } }));
		expect(fallback.agentTags).toEqual(["red"]);

		const mono = projectThemeForTerminal(coloured, resolveTerminalCapabilities({ env: { TERM: "vt220" } }));
		expect(mono.agentTags).toEqual([""]);
	});

	test("glyph helpers preserve widths and switch to ASCII on legacy profiles", () => {
		const modern = DEFAULT_TERMINAL_CAPABILITIES;
		const legacy = resolveTerminalCapabilities({ env: { TERM: "vt220" } });
		expect(resultLead(legacy).length).toBe(resultLead(modern).length);
		expect(dotGlyph(modern)).toBe("●");
		expect(dotGlyph(legacy)).toBe("*");
		expect(batteryGlyphs(legacy)).toEqual({ full: "#", empty: "-", cable: "+" });
		expect(boxBorderStyle(modern)).toBe("round");
		expect(boxBorderStyle(legacy)).toBe("classic");
		expect(spinnerFrames(legacy)).toEqual(["|", "/", "-", "\\"]);
		expect(activityLevelGlyphs(legacy)).toEqual([".", "-", "+", "*", "#"]);
		expect(activityLevelGlyphs(modern)).toEqual(["·", "░", "▒", "▓", "█"]);
	});
});
