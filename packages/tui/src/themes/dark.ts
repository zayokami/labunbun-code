import type { Theme } from "./tokens.ts";

/**
 * The default theme, and the base every other built-in derives from. Uses the
 * terminal's named palette rather than hex so it inherits whatever colors the
 * user already configured — a theme meant to be unobtrusive should not fight
 * the terminal it runs in.
 */
export const DARK_THEME: Theme = {
	name: "dark",
	appearance: "dark",

	text: "whiteBright",
	textMuted: "white",
	userInput: "#7cc4ff",
	thinking: "white",

	toolName: "magentaBright",
	toolArgs: "white",
	toolOutput: "white",
	toolBorder: "cyan",

	success: "greenBright",
	warning: "yellowBright",
	error: "redBright",
	permission: "magentaBright",
	pending: "white",
	agent: "#7cc4ff",
	agentTags: [
		"#7cc4ff",
		"greenBright",
		"magentaBright",
		"yellowBright",
		"cyanBright",
		"redBright",
		"white",
		"gray",
		"#ff9f1c",
		"#a78bfa",
		"#34d399",
		"#f472b6",
		"#60a5fa",
		"#facc15",
		"#fb923c",
		"#c084fc",
	],

	diffAdded: "greenBright",
	diffRemoved: "redBright",
	diffHeader: "cyanBright",
	codeText: "white",
	codeBorder: "cyan",
	syntax: {
		keyword: "magentaBright",
		string: "greenBright",
		comment: "white",
		number: "yellowBright",
		function: "#7cc4ff",
	},

	tableHeader: "cyanBright",
	tableBorder: "cyan",

	path: "cyanBright",
	link: "#7cc4ff",
	selection: "cyanBright",
	border: "cyan",
	accent: "cyanBright",

	marks: { success: "✓", warning: "!", error: "✗", pending: "·", selected: "❯", tableColumn: "│" },
	bold: { error: true, warning: false, success: false },
};
