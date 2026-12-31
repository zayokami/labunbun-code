import { Box, Text } from "ink";
import { WHEEL_ROWS, type WheelEntry, wheelStart } from "../command-wheel.ts";
import { useT } from "../i18n.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { resolveFocusStyle, resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";

export interface CommandWheelProps {
	entries: WheelEntry[];
	/** Which entry is under the ✕. Any integer; the ring wraps. */
	index: number;
	/**
	 * Whether a controller is connected. The wheel is opened from a pad, but a
	 * pad can go away while it is up — and the footer names buttons, so it is
	 * drawn only while those buttons are on a pad somebody is holding.
	 */
	padHints?: boolean;
}

/**
 * The wheel, drawn as a list. The window follows the selection for the same
 * reason the picker's does: a highlight that walked off the bottom of a box
 * would leave the user pressing ✕ on something they cannot see.
 */
export function CommandWheel({ entries, index, padHints = false }: CommandWheelProps) {
	const t = useT();
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const start = wheelStart(entries.length, index);
	const rows = entries.slice(start, start + WHEEL_ROWS);

	return (
		<Box
			flexDirection="column"
			borderStyle={boxBorderStyle(terminal)}
			borderColor={theme.border}
			paddingX={1}
			marginBottom={1}
		>
			<Text {...resolveTextStyle("title", "accent", theme, terminal)}>{t("tui.commandWheel.title")}</Text>
			{entries.length === 0 ? (
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{t("tui.commandWheel.empty")}</Text>
			) : (
				<Box flexDirection="column">
					{rows.map((entry, row) => {
						// Keyed by place in the ring, not by label: a user can write a phrase
						// whose text is a command's name, and the same words twice.
						const ringIndex = start + row;
						const selected = ringIndex === index;
						return (
							<Text
								key={`${entry.kind}-${ringIndex}`}
								wrap="truncate"
								{...(selected
									? resolveFocusStyle(theme, terminal)
									: resolveTextStyle("body", "default", theme, terminal))}
							>
								{selected ? `${theme.marks.selected} ` : "  "}
								{entry.label}
								{entry.kind === "command" && entry.description ? (
									<Text {...(selected ? {} : resolveTextStyle("secondary", "default", theme, terminal))}>
										{` — ${entry.description}`}
									</Text>
								) : null}
							</Text>
						);
					})}
				</Box>
			)}
			<Box marginTop={1}>
				<Text {...resolveTextStyle("hint", "default", theme, terminal)} wrap="truncate">
					{t(padHints ? "tui.commandWheel.footerPad" : "tui.commandWheel.footer")}
				</Text>
			</Box>
		</Box>
	);
}
