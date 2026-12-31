import { DARK_THEME } from "./dark.ts";
import { deriveTheme, type Theme } from "./tokens.ts";

export const NEW_YEAR_2027: Theme = deriveTheme(DARK_THEME, {
	name: "2027元旦",

	text: "#f8f4ea",
	textMuted: "#b8c0d4",
	userInput: "#ffe08a",
	thinking: "#b8c0d4",

	toolName: "#f472b6",
	toolArgs: "#b8c0d4",
	toolOutput: "#efe9dc",
	toolBorder: "#5b4b8a",

	success: "#34d399",
	warning: "#fb923c",
	error: "#f87171",
	permission: "#c084fc",
	pending: "#b8c0d4",
	agent: "#67e8f9",

	diffAdded: "#34d399",
	diffRemoved: "#f87171",
	diffHeader: "#ffd166",
	codeText: "#efe9dc",
	codeBorder: "#4a3d73",
	syntax: {
		keyword: "#ffd166",
		string: "#34d399",
		comment: "#b8c0d4",
		number: "#fb923c",
		function: "#67e8f9",
	},

	tableHeader: "#ffd166",
	tableBorder: "#6d5aa8",

	path: "#67e8f9",
	link: "#67e8f9",
	selection: "#ffb86b",
	border: "#6d5aa8",
	accent: "#ffd166",

	agentTags: ["#67e8f9", "#f472b6", "#ffd166", "#34d399", "#c084fc", "#fb923c"],

	marks: { success: "✓", warning: "!", error: "✗", pending: "✦", selected: "❯", tableColumn: "│" },
	bold: { error: true, warning: false, success: false },
});
