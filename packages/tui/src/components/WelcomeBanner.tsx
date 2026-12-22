import { Box, Text } from "ink";
import { useTheme } from "../theme.ts";

/**
 * The first frame's orientation: the mascot beside the name, version, model
 * and workspace.
 *
 * No border, no slogan, no tips column: the prompt below carries its legend
 * and `?` lists the keys. The mascot is the product mark; on a terminal too
 * narrow or too short for it, the three information lines stand alone.
 */

/** Below this many columns or rows there is no room for the orientation lines. */
export const WELCOME_MIN_COLUMNS = 24;
export const WELCOME_MIN_ROWS = 8;
/** The mascot needs a column of its own beside a readable text column. */
export const WELCOME_MASCOT_MIN_COLUMNS = 44;
export const WELCOME_MASCOT_MIN_ROWS = 12;

export type WelcomeLayout = "full" | "compact" | "hidden";

/** Whether the orientation lines fit, and whether the mascot fits beside them. */
export function welcomeLayout(columns: number, rows: number): WelcomeLayout {
	if (columns < WELCOME_MIN_COLUMNS || rows < WELCOME_MIN_ROWS) return "hidden";
	if (columns >= WELCOME_MASCOT_MIN_COLUMNS && rows >= WELCOME_MASCOT_MIN_ROWS) return "full";
	return "compact";
}

/**
 * The mascot, as rows of equal width so the column centers it without a
 * measurement. Ears, eyes and a nose: a bun, not a wordmark. It is drawn in
 * the accent colour and nothing else.
 */
export const MASCOT = [
	"   ██   ██   ",
	"   ██   ██   ",
	"  ███████████",
	"  ██ ▀   ▀ ██",
	"  ██   ▄   ██",
	"  ██  ▄ ▄  ██",
	"   ▀███████▀ ",
];

/** Width of one mascot row, so the text column can be measured against it. */
export const MASCOT_WIDTH = MASCOT[0]?.length ?? 0;

/**
 * A path cut from the left rather than the right: the tail is the part that
 * says where you are, and an ellipsis on the left is how every terminal
 * prompt has abbreviated a deep directory.
 */
export function fitPath(path: string, width: number): string {
	if (width <= 0) return "";
	if (path.length <= width) return path;
	if (width === 1) return "…";
	return `…${path.slice(path.length - (width - 1))}`;
}

export function WelcomeBanner({
	columns,
	rows,
	noticeRows = 0,
	version,
	cwd,
	modelName,
}: {
	columns: number;
	rows: number;
	/** Rows the startup notices below the panel already take. */
	noticeRows?: number;
	version?: string;
	cwd?: string;
	modelName: string;
}) {
	const theme = useTheme();
	const layout = welcomeLayout(columns, Math.max(0, rows - noticeRows));
	if (layout === "hidden") return null;
	const contentWidth = Math.max(1, columns - 2);
	const textLines = (textWidth: number) => (
		<>
			<Text wrap="truncate">
				<Text color={theme.accent} bold>
					LaBunbun Code
				</Text>
				{version ? <Text dimColor>{` v${version}`}</Text> : null}
			</Text>
			<Text dimColor wrap="truncate">
				{modelName}
			</Text>
			{cwd ? (
				<Text dimColor wrap="truncate">
					{fitPath(cwd, textWidth)}
				</Text>
			) : null}
		</>
	);
	if (layout === "compact") {
		return (
			<Box marginBottom={1} paddingX={1} flexDirection="column" width={columns}>
				{textLines(contentWidth)}
			</Box>
		);
	}
	const textWidth = Math.max(1, contentWidth - MASCOT_WIDTH - 2);
	return (
		<Box marginBottom={1} paddingX={1} flexDirection="row" alignItems="center" width={columns}>
			<Box marginRight={2} flexShrink={0}>
				<Text color={theme.accent}>{MASCOT.join("\n")}</Text>
			</Box>
			<Box flexDirection="column" width={textWidth}>
				{textLines(textWidth)}
			</Box>
		</Box>
	);
}
