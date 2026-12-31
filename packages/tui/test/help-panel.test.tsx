import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import { HelpView } from "../src/components/HelpView.tsx";
import { MessageList } from "../src/components/MessageList.tsx";
import {
	conciseHelpDescription,
	HELP_DESCRIPTION_MAX,
	HELP_GROUP_ORDER,
	helpGroupFor,
	helpPanelData,
	helpText,
	splitCommandDescription,
	suggestCommands,
	suggestionTable,
} from "../src/help-panel.ts";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";

const suggestions: Array<[string, string]> = [
	["/btw", "Ask a side question: /btw [question]"],
	["/gamepad", "Control the session from a controller: /gamepad [on|off|status]"],
	["/model", "Show or switch the model: /model [provider/id]"],
	["/skill-review", "Review the current diff before shipping"],
	["/custom-tool", "A plugin command with no group of its own"],
];

describe("splitCommandDescription", () => {
	test("lifts the usage suffix off a description", () => {
		expect(splitCommandDescription("/model", "Show or switch the model: /model [provider/id]")).toEqual({
			description: "Show or switch the model",
			usage: "[provider/id]",
		});
	});

	test("keeps a description that names no usage", () => {
		expect(splitCommandDescription("/clear", "Clear transcript")).toEqual({
			description: "Clear transcript",
		});
	});

	test("does not split on a command name that is only a prefix", () => {
		expect(splitCommandDescription("/map", "Ranked map: /map-refresh is separate")).toEqual({
			description: "Ranked map: /map-refresh is separate",
		});
	});
});

describe("conciseHelpDescription", () => {
	test("leaves a short line alone", () => {
		expect(conciseHelpDescription("Switch model")).toBe("Switch model");
	});

	test("cuts a long skill description at its first clause", () => {
		expect(
			conciseHelpDescription(
				"Use when investigating a binary, package, bundle, or app: classify each conclusion as observed, inferred, or unknown.",
			),
		).toBe("Use when investigating a binary, package, bundle, or app");
	});

	test("cuts an unpunctuated long line at a word boundary", () => {
		const result = conciseHelpDescription(
			"Orchestrate a thorough code review by fanning out one subagent per code-review leaf skill then merge into a report",
		);
		expect(result.endsWith("…")).toBe(true);
		expect(result.length).toBeLessThanOrEqual(HELP_DESCRIPTION_MAX);
	});
});

describe("helpPanelData", () => {
	test("groups every command once, in the declared group order", () => {
		const data = helpPanelData(suggestions, "vim");
		const seen = data.groups.flatMap((group) => group.commands.map((command) => command.name));
		for (const [name] of suggestionTable(suggestions)) {
			expect(
				seen.filter((seenName) => seenName === name),
				`${name} appears once`,
			).toHaveLength(1);
		}
		const order = data.groups.map((group) => group.title);
		expect(order).toEqual([...HELP_GROUP_ORDER].filter((title) => order.includes(title)));
		expect(data.groups.find((group) => group.title === "Model & permissions")?.commands.map((c) => c.name)).toEqual([
			"/model",
		]);
		expect(data.groups.find((group) => group.title === "Skills & plugins")?.commands.map((c) => c.name)).toEqual([
			"/skill-review",
		]);
		expect(data.groups.find((group) => group.title === "Other")?.commands.map((c) => c.name)).toEqual(["/custom-tool"]);
		expect(data.total).toBe(suggestionTable(suggestions).length);
		expect(data.editor?.label).toBe("vim");
	});

	test("carries no editor row when neither modal editor is on", () => {
		expect(helpPanelData(suggestions).editor).toBeUndefined();
		expect(helpPanelData(suggestions, "emacs").editor?.label).toBe("emacs");
	});

	test("classifies skills and unknown commands separately", () => {
		expect(helpGroupFor("/skill-code-review")).toBe("Skills & plugins");
		expect(helpGroupFor("/not-registered")).toBe("Other");
	});

	test("the plain-text fallback lists the same commands the panel draws", () => {
		const plain = helpText(suggestions);
		for (const group of helpPanelData(suggestions).groups) {
			for (const command of group.commands) {
				expect(plain).toContain(command.name);
			}
		}
	});
});

describe("help search and command suggestions", () => {
	test("helpPanelData filters commands by name or description", () => {
		const data = helpPanelData(suggestions, "none", "model");
		expect(data.total).toBe(1);
		expect(data.query).toBe("model");
		expect(data.groups.flatMap((group) => group.commands.map((command) => command.name))).toEqual(["/model"]);
		expect(helpText(suggestions, "none", "model")).toContain('Commands matching "model":');
		expect(helpText(suggestions, "none", "model")).not.toContain("/btw");
		expect(helpText(suggestions, "none", "zzzz")).toContain('No commands match "zzzz"');
	});

	test("suggestCommands finds close spellings and prefix matches", () => {
		expect(suggestCommands("/modle", suggestions)).toContain("/model");
		expect(suggestCommands("/gam", suggestions)).toContain("/gamepad");
		expect(suggestCommands("/zzzzzz", suggestions)).toEqual([]);
		expect(suggestCommands("", suggestions)).toEqual([]);
	});

	test("HelpView shows the match count for a filtered query", () => {
		const frame = renderToString(
			<ThemeContext.Provider value={DARK_THEME}>
				<HelpView data={helpPanelData(suggestions, "none", "model")} />
			</ThemeContext.Provider>,
			{ columns: 100 },
		);
		expect(frame).toContain('1 match for "model"');
		expect(frame).toContain("/model");
		expect(frame).not.toContain("/gamepad");
	});
});

describe("HelpView", () => {
	function draw(columns = 100): string {
		return renderToString(
			<ThemeContext.Provider value={DARK_THEME}>
				<HelpView data={helpPanelData(suggestions, "emacs")} />
			</ThemeContext.Provider>,
			{ columns },
		);
	}

	test("draws a rounded card with the grouped commands and keys", () => {
		const frame = draw();
		expect(frame).toContain("╭");
		expect(frame).toContain("╮");
		expect(frame).toContain("╰");
		expect(frame).toContain("╯");
		expect(frame).toContain("Commands");
		expect(frame).toContain("Model & permissions");
		expect(frame).toContain("/model");
		expect(frame).toContain("Show or switch the model");
		expect(frame).toContain("[provider/id]");
		expect(frame).toContain("Keys");
		expect(frame).toContain("Shift+Enter");
		expect(frame).toContain("emacs");
	});

	test("keeps wrapped descriptions inside the card at a narrow width", () => {
		const lines = draw(52).trimEnd().split("\n");
		expect(lines[0]?.startsWith("╭")).toBe(true);
		expect(lines.at(-1)?.startsWith("╰")).toBe(true);
		for (const line of lines.slice(1, -1)) {
			expect(line.startsWith("│"), `borderless line: ${line}`).toBe(true);
			expect(line.endsWith("│"), `unclosed line: ${line}`).toBe(true);
		}
	});

	test("usage sits under its description column, not the command column", () => {
		const lines = draw(52).trimEnd().split("\n");
		const gamepad = lines.findIndex((line) => line.includes("/gamepad"));
		expect(gamepad).toBeGreaterThan(-1);
		const commandColumn = lines[gamepad]?.indexOf("/gamepad") ?? -1;
		const descriptionColumn = lines[gamepad]?.indexOf("Control the session") ?? -1;
		expect(descriptionColumn).toBeGreaterThan(commandColumn);
		const usage = lines.slice(gamepad + 1).find((line) => line.includes("↳"));
		expect(usage).toBeDefined();
		expect(usage?.indexOf("↳")).toBe(descriptionColumn);
		expect(usage).toContain("[on|off|status]");
	});
});

describe("HelpView renders through MessageList", () => {
	test("an info entry carrying help draws the panel, not the plain text", () => {
		const help = helpPanelData(suggestions);
		const withHelp = renderToString(
			<ThemeContext.Provider value={DARK_THEME}>
				<MessageList entries={[{ kind: "info", text: "Commands:\nplain fallback", help }]} />
			</ThemeContext.Provider>,
			{ columns: 80 },
		);
		expect(withHelp).toContain("╭");
		expect(withHelp).toContain("Model & permissions");
		expect(withHelp).toContain("/model");
		expect(withHelp).not.toContain("plain fallback");

		// Without the payload the same entry stays a quiet one-line notice.
		const plain = renderToString(
			<ThemeContext.Provider value={DARK_THEME}>
				<MessageList entries={[{ kind: "info", text: "plain notice" }]} />
			</ThemeContext.Provider>,
			{ columns: 80 },
		);
		expect(plain).toContain("plain notice");
		expect(plain).not.toContain("╭");
	});
});
