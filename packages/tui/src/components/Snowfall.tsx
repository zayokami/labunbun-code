import { Box, Text } from "ink";
import { useEffect, useMemo, useState } from "react";
import { createSnow, resizeSnow, SNOW_FRAME_MS, type SnowState, type SnowWeight, snowRuns, stepSnow } from "../snow.ts";
import { useTheme } from "../theme.ts";

/**
 * An animated band of falling snow for the holiday theme.
 *
 * The physics lives in `snow.ts`; this component only owns the timer and maps
 * the rendered runs onto the theme's text colors. A small live band above the
 * prompt rather than an alternate screen keeps the transcript, dialogs and
 * prompt untouched while it snows.
 */
export function Snowfall({
	columns,
	height,
	active = true,
	initialState,
}: {
	columns: number;
	height: number;
	/** False freezes the animation (used by tests and when the effect is paused). */
	active?: boolean;
	initialState?: SnowState;
}) {
	const theme = useTheme();
	const cols = Math.max(1, Math.floor(columns));
	const rows = Math.max(1, Math.floor(height));
	const [state, setState] = useState<SnowState>(() =>
		initialState ? resizeSnow(initialState, cols, rows) : createSnow(cols, rows),
	);
	// The frame always uses the current size even on the render before the
	// resize effect lands; the stored state catches up in the effect below.
	const view = state.columns === cols && state.rows === rows ? state : resizeSnow(state, cols, rows);

	useEffect(() => {
		setState((prev) => (prev.columns === cols && prev.rows === rows ? prev : resizeSnow(prev, cols, rows)));
	}, [cols, rows]);

	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => {
			setState((prev) => stepSnow(resizeSnow(prev, cols, rows), SNOW_FRAME_MS / 1000));
		}, SNOW_FRAME_MS);
		return () => clearInterval(timer);
	}, [active, cols, rows]);

	const lines = useMemo(() => snowRuns(view), [view]);

	return (
		<Box flexDirection="column" height={rows} flexShrink={0} width={cols} overflow="hidden">
			{lines.map((runs, row) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional animation frames, rebuilt every tick
				<Text key={row} wrap="truncate">
					{runs.map((run, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: runs are positional spans within one row
						<Text key={i} {...styleFor(run.weight, theme)}>
							{run.text}
						</Text>
					))}
				</Text>
			))}
		</Box>
	);
}

function styleFor(weight: SnowWeight, theme: ReturnType<typeof useTheme>): { color?: string; bold?: boolean } {
	if (weight === 1) return { color: theme.textMuted };
	if (weight === 2) return { color: theme.text };
	if (weight === 3) return { color: theme.text, bold: true };
	return {};
}
