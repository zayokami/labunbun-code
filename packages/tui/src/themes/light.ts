import type { Theme } from "./tokens.ts";

/**
 * Light theme. Unlike the dark base this uses explicit hex values rather than
 * the terminal's named palette: on a white background the named colors are
 * where readability actually breaks down — `yellow` all but disappears, and
 * bright variants of red and green wash out — so the shades are pinned here
 * instead of inherited.
 */
export const LIGHT_THEME: Theme = {
	name: "light",
	appearance: "light",

	text: "black",
	textMuted: "#57606a",
	userInput: "#0550ae",
	thinking: "#57606a",

	toolName: "#bf3989",
	toolArgs: "#57606a",
	toolOutput: "#57606a",
	toolBorder: "#6e7781",

	success: "#1a7f37",
	warning: "#9a6700",
	error: "#cf222e",
	permission: "#8250df",
	pending: "#57606a",
	agent: "#0550ae",
	agentTags: [
		"#0550ae",
		"#1a7f37",
		"#8250df",
		"#9a6700",
		"#0969da",
		"#cf222e",
		"#6639ba",
		"#116329",
		"#b35900",
		"#0f766e",
		"#be185d",
		"#4338ca",
		"#15803d",
		"#a21caf",
		"#0369a1",
		"#4d7c0f",
	],

	diffAdded: "#1a7f37",
	diffRemoved: "#cf222e",
	diffHeader: "#0969da",
	codeText: "#57606a",
	codeBorder: "#8c959f",
	syntax: {
		keyword: "#cf222e",
		string: "#0a3069",
		comment: "#6e7781",
		number: "#0550ae",
		function: "#8250df",
	},

	tableHeader: "#0969da",
	tableBorder: "#6e7781",

	path: "#0969da",
	link: "#0550ae",
	selection: "#0969da",
	border: "#6e7781",
	accent: "#0969da",

	marks: { success: "✓", warning: "!", error: "✗", pending: "·", selected: "❯", tableColumn: "│" },
	bold: { error: true, warning: false, success: false },
};
