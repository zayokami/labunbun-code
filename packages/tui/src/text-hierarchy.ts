/**
 * Semantic text hierarchy for the terminal interface.
 *
 * Components should not invent their own weight and dimming rules. This module
 * maps a level (how important a run is) and a tone (what it means) onto Ink's
 * text props, while consulting the resolved terminal profile so legacy
 * terminals get a readable fallback instead of unsupported attributes.
 *
 * The ladder:
 * - title: one per surface, bold and usually accent-coloured.
 * - section: group labels, bold but quieter than the title.
 * - body: normal reading text; user input and tool names carry their own bold.
 * - secondary: metadata, muted without dimming.
 * - hint: key legends and placeholders, muted and dimmed when supported.
 *
 * Focus (the single selected row or cursor) is separate: it uses inverse video
 * when available so the current choice survives a monochrome terminal.
 */

import { DEFAULT_TERMINAL_CAPABILITIES, type TerminalCapabilities } from "./terminal-profile.ts";
import type { Theme } from "./themes/tokens.ts";

/** Importance of a text run on the screen. */
export const TEXT_LEVELS = ["title", "section", "body", "secondary", "hint"] as const;
export type TextLevel = (typeof TEXT_LEVELS)[number];

/** Meaning that selects a colour token. */
export const TEXT_TONES = [
	"default",
	"accent",
	"user",
	"tool",
	"args",
	"output",
	"thinking",
	"permission",
	"success",
	"warning",
	"error",
	"pending",
	"agent",
] as const;
export type TextTone = (typeof TEXT_TONES)[number];

/** The Ink text props a component spreads onto its Text element. */
export interface TextStyle {
	color: string;
	bold: boolean;
	dimColor: boolean;
	inverse: boolean;
}

const STATE_TONES = new Set<TextTone>(["success", "warning", "error", "permission"]);

function toneColor(tone: TextTone, level: TextLevel, theme: Theme): string {
	switch (tone) {
		case "default":
			return level === "title" || level === "body" ? theme.text : theme.textMuted;
		case "accent":
			return theme.accent;
		case "user":
			return theme.userInput;
		case "tool":
			return theme.toolName;
		case "args":
			return theme.toolArgs;
		case "output":
			return theme.toolOutput;
		case "thinking":
			return theme.thinking;
		case "permission":
			return theme.permission;
		case "success":
			return theme.success;
		case "warning":
			return theme.warning;
		case "error":
			return theme.error;
		case "pending":
			return theme.pending;
		case "agent":
			return theme.agent;
	}
}

function stateBold(tone: TextTone, theme: Theme): boolean {
	switch (tone) {
		case "error":
			return theme.bold.error;
		case "warning":
			return theme.bold.warning;
		case "success":
			return theme.bold.success;
		case "permission":
			return true;
		default:
			return false;
	}
}

/**
 * Resolve one text role. `terminal` defaults to the modern profile so tests
 * and standalone renderers do not have to spell out capabilities they support.
 */
export function resolveTextStyle(
	level: TextLevel,
	tone: TextTone = "default",
	theme: Theme,
	terminal: TerminalCapabilities = DEFAULT_TERMINAL_CAPABILITIES,
): TextStyle {
	const color = toneColor(tone, level, theme);
	const isState = STATE_TONES.has(tone);
	// Hints are the only dimmed level, and state text never dims: a warning or
	// an error must not lose contrast because it sits on a hint row.
	const dimColor = level === "hint" && !isState && terminal.dim;
	let bold = false;
	if (level === "title" || level === "section") bold = true;
	else if (level === "body" && (tone === "user" || tone === "tool")) bold = true;
	if (isState && stateBold(tone, theme)) bold = true;
	return {
		color,
		bold: bold && terminal.bold,
		dimColor,
		inverse: false,
	};
}

/**
 * The one focused run on a surface: the selected row of a picker or dialog,
 * a completion row, or a key on the on-screen keyboard. Inverse is the
 * highlight; the marker (`>`) and accent placement stay the caller's job so
 * the row keeps its layout.
 */
export function resolveFocusStyle(
	theme: Theme,
	terminal: TerminalCapabilities = DEFAULT_TERMINAL_CAPABILITIES,
): TextStyle {
	return {
		color: theme.selection,
		bold: terminal.bold,
		dimColor: false,
		inverse: terminal.inverse,
	};
}

/** Whether a tone is a state colour and therefore must never be dimmed. */
export function isStateTone(tone: TextTone): boolean {
	return STATE_TONES.has(tone);
}
