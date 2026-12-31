import { Box, Text } from "ink";
import type { HelpCommand, HelpPanelData } from "../help-panel.ts";
import { tn, useT } from "../i18n.ts";
import { displayWidth, truncateToDisplayWidth } from "../render/width.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";

/**
 * The `/help` panel: a bordered card of grouped commands with the name, summary
 * and argument form in separate columns, so the screen reads as a reference
 * sheet instead of a wall of dim text. The usage sits on its own quieter line
 * under the description, inside the same column, so it keeps the hanging indent
 * the plain-text list lost at the terminal edge.
 */
export function HelpView({ data }: { data: HelpPanelData }) {
	const t = useT();
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const nameWidth = Math.min(
		MAX_COMMAND_NAME_WIDTH,
		Math.max(0, ...data.groups.flatMap((group) => group.commands.map((cmd) => displayWidth(cmd.name)))),
	);
	const keyWidth = Math.max(
		0,
		...data.keys.map((row) => displayWidth(row.keys)),
		data.editor ? displayWidth(data.editor.label) : 0,
	);
	return (
		<Box
			flexDirection="column"
			borderStyle={boxBorderStyle(terminal)}
			borderColor={theme.border}
			paddingX={1}
			marginBottom={1}
		>
			<Text>
				<Text {...resolveTextStyle("title", "accent", theme, terminal)}>{t("tui.help.title")}</Text>
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
					{`  ${
						data.query
							? tn("tui.help.summary_matches", data.total, { count: data.total, query: data.query })
							: tn("tui.help.summary_commands", data.total, { count: data.total })
					}`}
				</Text>
			</Text>
			{data.groups.map((group) => (
				<Box key={group.title} flexDirection="column" marginTop={1}>
					<Text {...resolveTextStyle("section", "default", theme, terminal)}>{group.title}</Text>
					{group.commands.map((command) => (
						<CommandRow key={command.name} command={command} nameWidth={nameWidth} />
					))}
				</Box>
			))}
			<Box flexDirection="column" marginTop={1}>
				<Text {...resolveTextStyle("section", "default", theme, terminal)}>{t("tui.help.keysTitle")}</Text>
				{data.keys.map((row) => (
					<Box key={row.keys} flexDirection="row">
						<Box width={keyWidth + 3} flexShrink={0} paddingLeft={1}>
							<Text {...resolveTextStyle("body", "tool", theme, terminal)}>{row.keys}</Text>
						</Box>
						<Box flexGrow={1} flexShrink={1}>
							<Text {...resolveTextStyle("body", "default", theme, terminal)}>{row.what}</Text>
						</Box>
					</Box>
				))}
				{data.editor ? (
					<Box flexDirection="row">
						<Box width={keyWidth + 3} flexShrink={0} paddingLeft={1}>
							<Text {...resolveTextStyle("body", "tool", theme, terminal)}>{data.editor.label}</Text>
						</Box>
						<Box flexGrow={1} flexShrink={1}>
							<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>{data.editor.what}</Text>
						</Box>
					</Box>
				) : null}
			</Box>
		</Box>
	);
}

const MAX_COMMAND_NAME_WIDTH = 24;

function CommandRow({ command, nameWidth }: { command: HelpCommand; nameWidth: number }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	return (
		<Box flexDirection="row">
			<Box width={nameWidth + 3} flexShrink={0} paddingLeft={1}>
				<Text {...resolveTextStyle("body", "tool", theme, terminal)}>
					{truncateToDisplayWidth(command.name, nameWidth)}
				</Text>
			</Box>
			<Box flexDirection="column" flexGrow={1} flexShrink={1}>
				<Text {...resolveTextStyle("body", "default", theme, terminal)}>{command.description}</Text>
				{command.usage ? (
					<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>
						{"↳ "}
						{command.usage}
					</Text>
				) : null}
			</Box>
		</Box>
	);
}
