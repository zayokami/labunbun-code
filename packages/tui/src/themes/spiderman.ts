import { DARK_THEME } from "./dark.ts";
import { deriveTheme, type Theme } from "./tokens.ts";

/**
 * Red-and-blue comic palette on a dark background.
 *
 * The trap in any strongly-tinted theme is letting the signature color swallow
 * a state color: if the accent is the same red as `error`, an error message
 * stops standing out because everything around it is already red. Here the red
 * is reserved for `error`, `diffRemoved`, and the user's own prompt line, while
 * the structural accent — borders, selection, paths — takes the blue.
 * The five state hues stay pairwise distinct (red / amber / green / blue /
 * violet), which the theme tests assert rather than leaving to the eye.
 */
export const SPIDERMAN: Theme = deriveTheme(DARK_THEME, {
	name: "spiderman",

	text: "#f5f5f5",
	textMuted: "#c3c8d8",
	userInput: "#ff4d52",
	thinking: "#c3c8d8",

	toolName: "#f5a3a6",
	toolArgs: "#c3c8d8",
	toolOutput: "#d5d8e5",
	toolBorder: "#6f80d6",

	success: "#00b74a",
	warning: "#ffb300",
	error: "#ff4b50",
	permission: "#c77dff",
	pending: "#c3c8d8",

	diffAdded: "#00b74a",
	diffRemoved: "#e62429",
	diffHeader: "#8ea2ff",
	codeText: "#d5d8e5",
	codeBorder: "#3b4a8f",
	// Keywords take the blue rather than the signature red: the red is spent on
	// `error`, and a code block full of red keywords would bury a real error.
	syntax: {
		keyword: "#8ea2ff",
		string: "#00b74a",
		comment: "#c3c8d8",
		number: "#ffb300",
		function: "#f5a3a6",
	},

	tableHeader: "#8ea2ff",
	tableBorder: "#6f80d6",

	path: "#8ea2ff",
	link: "#8ea2ff",
	selection: "#8ea2ff",
	border: "#6f80d6",
	accent: "#8ea2ff",
	agent: "#56b4e9",

	marks: { success: "✓", warning: "!", error: "✗", pending: "·", selected: "❯", tableColumn: "│" },
	bold: { error: true, warning: false, success: false },
});
