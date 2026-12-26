import { Box, Text } from "ink";
import type { HelpCommand, HelpPanelData } from "../help-panel.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { useTheme } from "../theme.ts";

/**
 * The `/help` panel: a bordered card of grouped commands with the name, summary
 * and argument form in separate columns, so the screen reads as a reference
 * sheet instead of a wall of dim text. The usage sits on its own quieter line
 * under the description, inside the same column, so it keeps the hanging indent
 * the plain-text list lost at the terminal edge.
 */
export function HelpView({ data }: { data: HelpPanelData }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const nameWidth = Math.max(0, ...data.groups.flatMap((group) => group.commands.map((cmd) => cmd.name.length)));
	const keyWidth = Math.max(0, ...data.keys.map((row) => row.keys.length), data.editor?.label.length ?? 0);
	return (
		<Box
			flexDirection="column"
			borderStyle={boxBorderStyle(terminal)}
			borderColor={theme.border}
			paddingX={1}
			marginBottom={1}
		>
			<Text>
				<Text color={theme.accent} bold>
					Commands
				</Text>
				<Text dimColor>{`  ${data.total} commands · Tab completes · ? shortcuts`}</Text>
			</Text>
			{data.groups.map((group) => (
				<Box key={group.title} flexDirection="column" marginTop={1}>
					<Text color={theme.accent} bold>
						{group.title}
					</Text>
					{group.commands.map((command) => (
						<CommandRow key={command.name} command={command} nameWidth={nameWidth} />
					))}
				</Box>
			))}
			<Box flexDirection="column" marginTop={1}>
				<Text color={theme.accent} bold>
					Keys
				</Text>
				{data.keys.map((row) => (
					<Box key={row.keys} flexDirection="row">
						<Box width={keyWidth + 3} flexShrink={0} paddingLeft={1}>
							<Text color={theme.toolName}>{row.keys}</Text>
						</Box>
						<Box flexGrow={1} flexShrink={1}>
							<Text color={theme.text}>{row.what}</Text>
						</Box>
					</Box>
				))}
				{data.editor ? (
					<Box flexDirection="row">
						<Box width={keyWidth + 3} flexShrink={0} paddingLeft={1}>
							<Text color={theme.toolName}>{data.editor.label}</Text>
						</Box>
						<Box flexGrow={1} flexShrink={1}>
							<Text color={theme.textMuted}>{data.editor.what}</Text>
						</Box>
					</Box>
				) : null}
			</Box>
		</Box>
	);
}

function CommandRow({ command, nameWidth }: { command: HelpCommand; nameWidth: number }) {
	const theme = useTheme();
	return (
		<Box flexDirection="row">
			<Box width={nameWidth + 3} flexShrink={0} paddingLeft={1}>
				<Text color={theme.toolName} bold>
					{command.name}
				</Text>
			</Box>
			<Box flexDirection="column" flexGrow={1} flexShrink={1}>
				<Text color={theme.text}>{command.description}</Text>
				{command.usage ? (
					<Text color={theme.textMuted}>
						{"↳ "}
						{command.usage}
					</Text>
				) : null}
			</Box>
		</Box>
	);
}
