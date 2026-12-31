/**
 * Theme projection for legacy terminal profiles.
 *
 * Built-in themes are authored for modern terminals: named ANSI colours,
 * hex colours, and a few 24-bit palettes. A VT100/VT220 has no colour at all,
 * and an xterm-r6 has eight. Projecting every token before it reaches Ink is
 * better than stripping SGR afterwards: Chalk sees a colour it can render,
 * components still receive the same Theme shape, and the contrast rules stay
 * intact for the palettes that remain.
 */

import type { TerminalCapabilities, TerminalColorDepth } from "./terminal-profile.ts";
import type { Theme, ThemeMarks } from "./themes/tokens.ts";

export type RGB = readonly [number, number, number];

/** ANSI 16 names in palette order; the first eight are the basic colours. */
export const ANSI16_NAMES = [
	"black",
	"red",
	"green",
	"yellow",
	"blue",
	"magenta",
	"cyan",
	"white",
	"blackBright",
	"redBright",
	"greenBright",
	"yellowBright",
	"blueBright",
	"magentaBright",
	"cyanBright",
	"whiteBright",
] as const;

/** Canonical xterm RGB values for the 16 ANSI colours. */
export const ANSI16_RGB: readonly RGB[] = [
	[0, 0, 0],
	[128, 0, 0],
	[0, 128, 0],
	[128, 128, 0],
	[0, 0, 128],
	[128, 0, 128],
	[0, 128, 128],
	[192, 192, 192],
	[128, 128, 128],
	[255, 0, 0],
	[0, 255, 0],
	[255, 255, 0],
	[0, 0, 255],
	[255, 0, 255],
	[0, 255, 255],
	[255, 255, 255],
];

const NAMED_RGB: Readonly<Record<string, RGB>> = {
	black: ANSI16_RGB[0],
	red: ANSI16_RGB[1],
	green: ANSI16_RGB[2],
	yellow: ANSI16_RGB[3],
	blue: ANSI16_RGB[4],
	magenta: ANSI16_RGB[5],
	cyan: ANSI16_RGB[6],
	white: ANSI16_RGB[7],
	gray: ANSI16_RGB[8],
	grey: ANSI16_RGB[8],
	blackBright: ANSI16_RGB[8],
	redBright: ANSI16_RGB[9],
	greenBright: ANSI16_RGB[10],
	yellowBright: ANSI16_RGB[11],
	blueBright: ANSI16_RGB[12],
	magentaBright: ANSI16_RGB[13],
	cyanBright: ANSI16_RGB[14],
	whiteBright: ANSI16_RGB[15],
};

const CUBE_STEPS = [0, 95, 135, 175, 215, 255] as const;

/** The xterm 256-colour palette as RGB triples. */
export const XTERM256_RGB: readonly RGB[] = (() => {
	const out: RGB[] = [...ANSI16_RGB];
	for (let r = 0; r < 6; r++) {
		for (let g = 0; g < 6; g++) {
			for (let b = 0; b < 6; b++) out.push([CUBE_STEPS[r], CUBE_STEPS[g], CUBE_STEPS[b]]);
		}
	}
	for (let i = 0; i < 24; i++) {
		const value = 8 + i * 10;
		out.push([value, value, value]);
	}
	return out;
})();

function clampChannel(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.min(255, Math.round(value))) : 0;
}

/** Parse any Ink/Chalk colour spelling a theme may carry into RGB. */
export function parseThemeColor(value: string): RGB | undefined {
	const trimmed = value.trim();
	const named = NAMED_RGB[trimmed];
	if (named) return named;
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
	if (hex) {
		const raw = hex[1];
		if (raw.length === 3) {
			return [
				Number.parseInt(raw[0] + raw[0], 16),
				Number.parseInt(raw[1] + raw[1], 16),
				Number.parseInt(raw[2] + raw[2], 16),
			];
		}
		return [
			Number.parseInt(raw.slice(0, 2), 16),
			Number.parseInt(raw.slice(2, 4), 16),
			Number.parseInt(raw.slice(4, 6), 16),
		];
	}
	const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(trimmed);
	if (rgb) return [clampChannel(Number(rgb[1])), clampChannel(Number(rgb[2])), clampChannel(Number(rgb[3]))];
	const ansi = /^ansi256\(\s*(\d+)\s*\)$/i.exec(trimmed);
	if (ansi) {
		const index = Math.max(0, Math.min(255, Number(ansi[1])));
		return XTERM256_RGB[index];
	}
	return undefined;
}

function distance(a: RGB, b: RGB): number {
	const dr = a[0] - b[0];
	const dg = a[1] - b[1];
	const db = a[2] - b[2];
	return dr * dr + dg * dg + db * db;
}

export function nearestColorIndex(rgb: RGB, palette: readonly RGB[]): number {
	let best = 0;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (let i = 0; i < palette.length; i++) {
		const next = distance(rgb, palette[i]);
		if (next < bestDistance) {
			best = i;
			bestDistance = next;
		}
	}
	return best;
}

/**
 * Project one theme colour to what `depth` can draw.
 *
 * `""` means "leave the text unstyled", which Ink's colorize treats as unset.
 * Unknown named colours are returned unchanged for truecolor and become
 * unstyled under a reduced palette, because guessing a colour would be worse
 * than losing it.
 */
export function projectThemeColor(value: string, depth: TerminalColorDepth): string {
	if (!value || depth === "truecolor") return value;
	if (depth === "none") return "";
	const rgb = parseThemeColor(value);
	if (!rgb) return "";
	if (depth === "ansi8") return ANSI16_NAMES[nearestColorIndex(rgb, ANSI16_RGB.slice(0, 8))];
	if (depth === "ansi16") return ANSI16_NAMES[nearestColorIndex(rgb, ANSI16_RGB)];
	if (depth === "ansi256") return `ansi256(${nearestColorIndex(rgb, XTERM256_RGB)})`;
	return value;
}

/** ASCII replacements for the decorative marks a legacy terminal cannot draw. */
export const ASCII_MARKS: ThemeMarks = {
	success: "+",
	warning: "!",
	error: "X",
	pending: ".",
	selected: ">",
	tableColumn: "|",
};

/**
 * Project a theme to a terminal's colour and glyph capabilities.
 *
 * The result is a complete Theme: every colour token is converted, the syntax
 * group is converted as a group, and marks become ASCII when the profile has
 * no Unicode glyph support. Objects are immutable and cheap to construct once
 * per mount/theme change.
 */
export function projectThemeForTerminal(theme: Theme, capabilities: TerminalCapabilities): Theme {
	const project = (value: string) => projectThemeColor(value, capabilities.color);
	const unicode = capabilities.unicodeGlyphs;
	const colorKeys: ReadonlyArray<keyof Theme> = [
		"text",
		"textMuted",
		"userInput",
		"thinking",
		"toolName",
		"toolArgs",
		"toolOutput",
		"toolBorder",
		"success",
		"warning",
		"error",
		"permission",
		"pending",
		"agent",
		"diffAdded",
		"diffRemoved",
		"diffHeader",
		"codeText",
		"codeBorder",
		"tableHeader",
		"tableBorder",
		"path",
		"link",
		"selection",
		"border",
		"accent",
	];
	const projected: Record<string, unknown> = {
		name: theme.name,
		appearance: theme.appearance,
		syntax: {
			keyword: project(theme.syntax.keyword),
			string: project(theme.syntax.string),
			comment: project(theme.syntax.comment),
			number: project(theme.syntax.number),
			function: project(theme.syntax.function),
		},
		marks: unicode ? theme.marks : ASCII_MARKS,
		bold: theme.bold,
	};
	for (const key of colorKeys) projected[key] = project(theme[key] as string);
	const agentTags = (theme.agentTags ?? []).map(project).filter((color) => color !== "");
	projected.agentTags = agentTags.length > 0 ? agentTags : [project(theme.agent)];
	return projected as unknown as Theme;
}
