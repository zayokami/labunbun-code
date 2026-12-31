import { Box, Text } from "ink";
import { useT } from "../i18n.ts";
import { SHORTCUT_TWO_COLUMN_MIN_COLUMNS, type ShortcutGroup, splitShortcutGroups } from "../shortcuts.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { useTerminalSize } from "../terminal-size.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";

/**
 * The full key list, on `?`.
 *
 * The hint under the prompt can only afford a clause or two; this is where the
 * rest lives, including the commands the app layer registered. Width is read
 * from ink rather than `process.stdout` so a resize reflows it — the terminal
 * cannot be reflowed after the fact, so a layout that only fits the width it
 * started at gets worse the narrower the window becomes.
 */
export function ShortcutOverlay({
	groups,
	columns: measured,
}: {
	groups: ShortcutGroup[];
	/** Width, for a caller that has already measured it. Defaults to the terminal's. */
	columns?: number;
}) {
	const theme = useTheme();
	const t = useT();
	const terminal = useTerminalCapabilities();
	const { columns: windowColumns } = useTerminalSize();
	const columns = measured ?? windowColumns;
	const layout = columns >= SHORTCUT_TWO_COLUMN_MIN_COLUMNS ? splitShortcutGroups(groups) : [groups];

	return (
		<Box
			flexDirection="column"
			borderStyle={boxBorderStyle(terminal)}
			borderColor={theme.border}
			paddingX={1}
			marginBottom={1}
		>
			<Text {...resolveTextStyle("title", "accent", theme, terminal)}>{t("tui.shortcuts.title")}</Text>
			<Box flexDirection="row">
				{layout.map((column, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: the layout is a fixed pair of columns
					<Box key={i} flexDirection="column" marginRight={layout.length > 1 && i === 0 ? 4 : 0}>
						{column.map((group) => (
							<GroupView key={group.title} group={group} />
						))}
					</Box>
				))}
			</Box>
			<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{t("tui.shortcuts.close")}</Text>
		</Box>
	);
}

/** One heading and its key rows, with the keys in a column of their own. */
function GroupView({ group }: { group: ShortcutGroup }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const width = Math.max(...group.rows.map(([keys]) => keys.length));
	return (
		<Box flexDirection="column" marginBottom={1}>
			<Text {...resolveTextStyle("section", "default", theme, terminal)}>{group.title}</Text>
			{group.rows.map(([keys, what]) => (
				// Keyed by the row, not by the key name: one key can legitimately
				// appear twice in a group (Esc leaves insert *and* cancels a
				// selection), and duplicate keys make React drop rows.
				<Text key={`${keys} ${what}`} {...resolveTextStyle("body", "default", theme, terminal)}>
					{"  "}
					<Text {...resolveTextStyle("body", "tool", theme, terminal)}>{keys.padEnd(width)}</Text> {what}
				</Text>
			))}
		</Box>
	);
}
