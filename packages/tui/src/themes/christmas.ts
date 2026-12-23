import { DARK_THEME } from "./dark.ts";
import { deriveTheme, type Theme } from "./tokens.ts";

/**
 * Christmas palette: evergreen, warm gold, and candy red on a dark background.
 *
 * The structural accent — borders, selection, table headers — takes the gold
 * rather than the red, so `error` keeps its own crimson and the state colors
 * stay distinct: green success, amber warning, red error, holly-berry
 * permission, gold accent, with icy blue for agent and paths. Snow-white text
 * and muted sage metadata keep long transcripts readable without turning the
 * whole screen into a bright holiday card.
 */
export const CHRISTMAS: Theme = deriveTheme(DARK_THEME, {
	name: "christmas",

	text: "#f7f3e8",
	textMuted: "#9aa79c",
	userInput: "#ff8a80",
	thinking: "#9aa79c",

	toolName: "#ff8787",
	toolArgs: "#9aa79c",
	toolOutput: "#e8e4d9",
	toolBorder: "#2f6b4f",

	success: "#2ecc71",
	warning: "#ff9f1c",
	error: "#e63946",
	permission: "#e84393",
	pending: "#9aa79c",
	agent: "#7dd3fc",

	diffAdded: "#2ecc71",
	diffRemoved: "#e63946",
	diffHeader: "#f5c542",
	codeText: "#e8e4d9",
	codeBorder: "#2f6b4f",
	syntax: {
		keyword: "#f5c542",
		string: "#7ee787",
		comment: "#9aa79c",
		number: "#ff9f1c",
		function: "#ff8787",
	},

	tableHeader: "#f5c542",
	tableBorder: "#2f6b4f",

	path: "#7dd3fc",
	link: "#7dd3fc",
	selection: "#f5c542",
	border: "#2f6b4f",
	accent: "#f5c542",

	marks: { success: "✓", warning: "!", error: "✗", pending: "·", selected: "❯", tableColumn: "│" },
	bold: { error: true, warning: false, success: false },
});
