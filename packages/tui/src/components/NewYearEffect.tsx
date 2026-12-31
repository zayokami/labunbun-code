import { Box, Text } from "ink";
import { useEffect, useMemo, useState } from "react";
import {
	createFireworks,
	FIREWORK_ASCII_GLYPHS,
	FIREWORK_GLYPHS,
	FIREWORKS_FRAME_MS,
	type FireworksState,
	type FireworkWeight,
	fireworksRuns,
	resizeFireworks,
	stepFireworks,
} from "../fireworks.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { useTheme } from "../theme.ts";

export function NewYearEffect({
	columns,
	height,
	active = true,
	initialState,
}: {
	columns: number;
	height: number;
	active?: boolean;
	initialState?: FireworksState;
}) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const cols = Math.max(1, Math.floor(columns));
	const rows = Math.max(1, Math.floor(height));
	const [state, setState] = useState<FireworksState>(() =>
		initialState ? resizeFireworks(initialState, cols, rows) : createFireworks(cols, rows),
	);
	const view = state.columns === cols && state.rows === rows ? state : resizeFireworks(state, cols, rows);

	useEffect(() => {
		setState((prev) => (prev.columns === cols && prev.rows === rows ? prev : resizeFireworks(prev, cols, rows)));
	}, [cols, rows]);

	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => {
			setState((prev) => stepFireworks(resizeFireworks(prev, cols, rows), FIREWORKS_FRAME_MS / 1000));
		}, FIREWORKS_FRAME_MS);
		return () => clearInterval(timer);
	}, [active, cols, rows]);

	const glyphs = terminal.unicodeGlyphs ? FIREWORK_GLYPHS : FIREWORK_ASCII_GLYPHS;
	const lines = useMemo(() => fireworksRuns(view, glyphs), [view, glyphs]);
	const tints = [theme.accent, theme.warning, theme.agent];

	return (
		<Box flexDirection="column" height={rows} flexShrink={0} width={cols} overflow="hidden">
			{lines.map((runs, row) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional animation frames rebuilt every tick
				<Text key={row} wrap="truncate">
					{runs.map((run, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: runs are positional spans within one row
						<Text key={i} {...styleFor(run.weight, run.tint, tints, theme.textMuted)}>
							{run.text}
						</Text>
					))}
				</Text>
			))}
		</Box>
	);
}

function styleFor(
	weight: FireworkWeight,
	tint: number,
	tints: readonly string[],
	muted: string,
): { color?: string; bold?: boolean } {
	if (weight === 0) return {};
	if (weight === 1) return { color: muted };
	const color = tints[Math.abs(tint) % Math.max(1, tints.length)];
	return weight === 3 ? { color, bold: true } : { color };
}
