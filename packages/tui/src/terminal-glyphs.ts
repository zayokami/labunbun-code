/**
 * Decorative glyphs selected by terminal capability.
 *
 * The transcript's dots, result lead, battery cells and spinner are UI chrome,
 * not user content. A legacy profile gets single-cell ASCII stand-ins so the
 * layout cannot depend on a font the terminal may not have; width stays equal
 * for every replacement so existing layout measurements remain valid.
 */

import type { TerminalCapabilities } from "./terminal-profile.ts";

/** Spinner frames for a profile, matching the braille ladder's cadence. */
const UNICODE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ASCII_FRAMES = ["|", "/", "-", "\\"] as const;

export function spinnerFrames(capabilities: Pick<TerminalCapabilities, "unicodeGlyphs">): readonly string[] {
	return capabilities.unicodeGlyphs ? UNICODE_FRAMES : ASCII_FRAMES;
}

/** The transcript's tool/assistant dot. */
export function dotGlyph(capabilities: Pick<TerminalCapabilities, "unicodeGlyphs">): string {
	return capabilities.unicodeGlyphs ? "●" : "*";
}

/** The result lead, two columns in from the dot; same width as the Unicode form. */
export function resultLead(capabilities: Pick<TerminalCapabilities, "unicodeGlyphs">): string {
	return capabilities.unicodeGlyphs ? "  ⎿  " : "  +  ";
}

/** Continuation indent under the result lead. */
export function resultIndent(_capabilities: Pick<TerminalCapabilities, "unicodeGlyphs">): string {
	return "     ";
}

/** Battery bar glyphs with the same one-cell width in both modes. */
export function batteryGlyphs(capabilities: Pick<TerminalCapabilities, "unicodeGlyphs">): {
	full: string;
	empty: string;
	cable: string;
} {
	return capabilities.unicodeGlyphs ? { full: "▮", empty: "▯", cable: "+" } : { full: "#", empty: "-", cable: "+" };
}

/** Activity heatmap intensity glyphs: shade blocks or narrow ASCII steps. */
export function activityLevelGlyphs(capabilities: Pick<TerminalCapabilities, "unicodeGlyphs">): readonly string[] {
	return capabilities.unicodeGlyphs ? ["·", "░", "▒", "▓", "█"] : [".", "-", "+", "*", "#"];
}

/** Ink's border style name for a profile. */
export function boxBorderStyle(capabilities: Pick<TerminalCapabilities, "unicodeGlyphs">): "round" | "classic" {
	return capabilities.unicodeGlyphs ? "round" : "classic";
}
