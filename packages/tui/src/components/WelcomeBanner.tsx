import { Box, Text } from "ink";
import { useT } from "../i18n.ts";
import { displayWidth } from "../render/width.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";

/**
 * The first frame's orientation: the mascot beside the name, version, model
 * and workspace, with four faint quick references on a wide terminal.
 *
 * No border, no slogan, no tips heading: the prompt below carries its legend
 * and `?` lists every key. The mascot is the product mark; on a terminal too
 * narrow or too short for it, the three information lines stand alone.
 */

/** Below this many columns or rows there is no room for the orientation lines. */
export const WELCOME_MIN_COLUMNS = 24;
export const WELCOME_MIN_ROWS = 8;
/** The mascot needs a column of its own beside a readable text column. */
export const WELCOME_MASCOT_MIN_COLUMNS = 44;
export const WELCOME_MASCOT_MIN_ROWS = 12;
/** The quick references sit beside the lines only when both columns fit. */
export const WELCOME_TIPS_MIN_COLUMNS = 88;
export const WELCOME_TIPS_MIN_ROWS = 12;

export type WelcomeLayout = "wide" | "full" | "compact" | "hidden";

/** Whether the lines fit, whether the mascot fits, and whether the tips fit beside them. */
export function welcomeLayout(columns: number, rows: number): WelcomeLayout {
	if (columns < WELCOME_MIN_COLUMNS || rows < WELCOME_MIN_ROWS) return "hidden";
	if (columns >= WELCOME_TIPS_MIN_COLUMNS && rows >= WELCOME_TIPS_MIN_ROWS) return "wide";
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
 * The faint quick references shown on the right of a wide first screen: the
 * four entry points a new session reaches for first. Keys and one- or
 * two-word descriptions; no title, no frame.
 */
export const WELCOME_TIPS: ReadonlyArray<readonly [string, string]> = [
	["/model", "switch model"],
	["/yoshi", "import setup"],
	["/swarm", "agent cluster"],
	["shift+tab", "change mode"],
];

const TIP_KEY_WIDTH = 10;
const TIPS_GAP = 4;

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
	const t = useT();
	const terminal = useTerminalCapabilities();
	const tips: ReadonlyArray<readonly [string, string]> = [
		["/model", t("tui.welcome.tips.model")],
		["/yoshi", t("tui.welcome.tips.yoshi")],
		["/swarm", t("tui.welcome.tips.swarm")],
		["shift+tab", t("tui.welcome.tips.mode")],
	];
	const tipsWidth = TIP_KEY_WIDTH + Math.max(...tips.map(([, description]) => displayWidth(description)));
	const rawLayout = welcomeLayout(columns, Math.max(0, rows - noticeRows));
	// The mascot is block-drawing art; a legacy terminal gets the compact
	// orientation lines instead of a row of replacement boxes.
	const layout = !terminal.unicodeGlyphs && rawLayout !== "hidden" ? "compact" : rawLayout;
	if (layout === "hidden") return null;
	const contentWidth = Math.max(1, columns - 2);
	const textLines = (textWidth: number) => (
		<>
			<Text wrap="truncate">
				<Text {...resolveTextStyle("title", "accent", theme, terminal)}>LaBunbun Code</Text>
				{version ? <Text {...resolveTextStyle("secondary", "default", theme, terminal)}>{` v${version}`}</Text> : null}
			</Text>
			<Text {...resolveTextStyle("secondary", "default", theme, terminal)} wrap="truncate">
				{modelName}
			</Text>
			{cwd ? (
				<Text {...resolveTextStyle("secondary", "default", theme, terminal)} wrap="truncate">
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
	if (layout === "full") {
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
	const textWidth = Math.max(1, contentWidth - MASCOT_WIDTH - 2 - TIPS_GAP - tipsWidth);
	return (
		<Box marginBottom={1} paddingX={1} flexDirection="row" alignItems="center" width={columns}>
			<Box marginRight={2} flexShrink={0}>
				<Text color={theme.accent}>{MASCOT.join("\n")}</Text>
			</Box>
			<Box flexDirection="column" width={textWidth}>
				{textLines(textWidth)}
			</Box>
			<Box marginLeft={TIPS_GAP} flexDirection="column" flexShrink={0} width={tipsWidth}>
				{tips.map(([key, description]) => (
					<Text key={key} {...resolveTextStyle("hint", "default", theme, terminal)}>
						{key.padEnd(TIP_KEY_WIDTH)}
						{description}
					</Text>
				))}
			</Box>
		</Box>
	);
}
