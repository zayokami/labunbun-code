import { Box, Text } from "ink";
import { contextPercentUsed, formatTokens } from "../format.ts";
import { useT } from "../i18n.ts";
import { displayWidth } from "../render/width.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";
import type { StatusCardData } from "../ui-state.ts";

/** Segments in the context bar. Fixed, so the card does not resize as it fills. */
export const CONTEXT_BAR_SEGMENTS = 20;

/**
 * The context bar and its percentage.
 *
 * A bar answers "how much room is left" faster than a number does, and the
 * number is still there for the case where the difference between 38% and 40%
 * matters. Both come from the same ratio so they can never disagree.
 */
export function contextBar(
	usedTokens: number,
	threshold: number,
	segments = CONTEXT_BAR_SEGMENTS,
	glyphs: { full?: string; empty?: string } = {},
) {
	// Clamped because a bar cannot draw past its width; the text reading beside
	// it may say 106%, which is why the clamp lives here and not in the shared
	// percent.
	const percent = Math.max(0, Math.min(100, contextPercentUsed(usedTokens, threshold)));
	const filled = Math.round((percent / 100) * segments);
	return {
		filled,
		percent,
		bar: `${(glyphs.full ?? "█").repeat(filled)}${(glyphs.empty ?? "░").repeat(segments - filled)}`,
	};
}

/**
 * The `/status` and `/context` card: one row per fact, a bar for the context
 * window, and the reminder that Esc puts it away. Like the other overlays it is
 * dismissed with Escape, which is why it is rendered next to them rather than
 * in the transcript, where it would scroll out of reach.
 *
 * The identity rows are optional because the card is not always about a
 * session's whereabouts: `/context` is about one number and what it is made of,
 * and the model and directory belong on the card the user asked for them on.
 */
export function StatusCard({ data }: { data: StatusCardData }) {
	const t = useT();
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const context = data.context
		? contextBar(data.context.usedTokens, data.context.threshold, CONTEXT_BAR_SEGMENTS, {
				full: terminal.unicodeGlyphs ? "█" : "#",
				empty: terminal.unicodeGlyphs ? "░" : "-",
			})
		: undefined;
	const rows: Array<[string, string]> = [
		...(data.model ? ([[t("tui.status.card.model"), data.model]] as Array<[string, string]>) : []),
		...(data.directory ? ([[t("tui.status.card.directory"), data.directory]] as Array<[string, string]>) : []),
		...(data.permissions ? ([[t("tui.status.card.permissions"), data.permissions]] as Array<[string, string]>) : []),
		...(data.session ? ([[t("tui.status.card.session"), data.session]] as Array<[string, string]>) : []),
		...(context && data.context
			? ([
					[
						t("tui.status.card.context"),
						`${context.bar} ${t("tui.status.card.contextUsed", { percent: context.percent })}`,
					],
				] as Array<[string, string]>)
			: []),
		...data.details,
	];
	// Every part of a row is now optional, so a card can arrive with none of them
	// and an unguarded maximum would be -Infinity.
	const width = Math.max(0, ...rows.map(([label]) => displayWidth(label)));

	return (
		<Box
			flexDirection="column"
			borderStyle={boxBorderStyle(terminal)}
			borderColor={theme.border}
			paddingX={1}
			marginBottom={1}
		>
			<Text {...resolveTextStyle("title", "accent", theme, terminal)}>{data.title ?? t("tui.status.title")}</Text>
			<Box flexDirection="column" marginTop={1}>
				{rows.map(([label, value]) => (
					// The label is the row's identity: values change as the turn runs,
					// and a row that is re-keyed on every measurement loses its place.
					<Text key={label} {...resolveTextStyle("body", "default", theme, terminal)}>
						<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>
							{`${label}${" ".repeat(Math.max(0, width - displayWidth(label)))}`}
						</Text>{" "}
						{value}
					</Text>
				))}
				{data.context ? (
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
						{`${" ".repeat(width + 1)}${t("tui.status.contextDetail", {
							used: formatTokens(data.context.usedTokens),
							limit: formatTokens(data.context.threshold),
						})}`}
					</Text>
				) : (
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
						{`${" ".repeat(width + 1)}${t("tui.status.measured")}`}
					</Text>
				)}
			</Box>
			<Box marginTop={1}>
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{t("tui.status.close")}</Text>
			</Box>
		</Box>
	);
}
