import { DARK_THEME } from "./dark.ts";
import { deriveTheme, type Theme } from "./tokens.ts";

/**
 * Ink-splat palette: neon green and magenta on a dark background.
 *
 * As with the other tinted theme, the signature colors are kept off the state
 * tokens they would otherwise drown out. Magenta carries the structure —
 * borders, selection — and the neon green stays on `success`, so a
 * green "done" still reads as a state rather than as more decoration. Error
 * takes a plain red, distinct from the magenta accent in both hue and
 * lightness, and warning takes the yellow.
 */
export const SPLATOON: Theme = deriveTheme(DARK_THEME, {
	name: "splatoon",

	text: "#f2f2f2",
	textMuted: "#c4c4d4",
	userInput: "#19d719",
	thinking: "#c4c4d4",

	toolName: "#fa4d95",
	toolArgs: "#c4c4d4",
	toolOutput: "#dcdce4",
	toolBorder: "#d56a9a",

	success: "#19d719",
	warning: "#ffe600",
	error: "#ff2d2d",
	permission: "#c084fc",
	pending: "#c4c4d4",

	diffAdded: "#19d719",
	diffRemoved: "#ff2d2d",
	diffHeader: "#fa4d95",
	codeText: "#dcdce4",
	codeBorder: "#7a2f52",
	// Strings take the cyan instead of the signature green, which is reserved
	// for `success` so a green "done" still reads as state and not decoration.
	syntax: {
		keyword: "#fa4d95",
		string: "#00e5ff",
		comment: "#c4c4d4",
		number: "#ffe600",
		function: "#c084fc",
	},

	tableHeader: "#fa4d95",
	tableBorder: "#d56a9a",

	path: "#00e5ff",
	link: "#00e5ff",
	selection: "#fa4d95",
	border: "#d56a9a",
	accent: "#fa4d95",
	agent: "#00e5ff",

	marks: { success: "✓", warning: "!", error: "✗", pending: "·", selected: "❯", tableColumn: "│" },
	bold: { error: true, warning: false, success: false },
});
