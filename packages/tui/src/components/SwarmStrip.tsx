import { Box, Text } from "ink";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { agentTagColor, useTheme } from "../theme.ts";
import type { UiSwarmState } from "../ui-state.ts";

/** Most running seats listed under the summary; the rest are counted on one hint row. */
export const SWARM_STRIP_MAX_ROWS = 4;

/** One-line summary shared by the inline strip and the compact split-view row. */
export function swarmSummary(swarm: UiSwarmState): string {
	return `Swarm ${swarm.running}/${swarm.total} running${swarm.queued > 0 ? ` · ${swarm.queued} queued` : ""} · ${swarm.turns} ${swarm.turns === 1 ? "turn" : "turns"} · $${swarm.costUSD.toFixed(4)}`;
}

/**
 * Compact live swarm strip shown above the task strip while a cluster runs.
 * The summary answers how many seats are active, waiting and spending; the rows
 * name the seats currently running with their model and dynamic effort.
 */
export function SwarmStrip({ swarm }: { swarm: UiSwarmState | null }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	if (!swarm) return null;
	const visible = swarm.seats.slice(0, SWARM_STRIP_MAX_ROWS);
	const hidden = swarm.seats.length - visible.length;
	return (
		<Box flexDirection="column" marginBottom={1}>
			<Text
				{...(swarm.running > 0
					? resolveTextStyle("section", "accent", theme, terminal)
					: resolveTextStyle("secondary", "default", theme, terminal))}
			>
				{swarmSummary(swarm)}
			</Text>
			{visible.map((seat) => (
				<Text key={seat.tag} {...resolveTextStyle("body", "default", theme, terminal)}>
					<Text bold color={agentTagColor(theme, seat.colorIndex)}>{`[${seat.tag}] `}</Text>
					<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>
						{`${seat.role} · ${seat.model}${seat.effort ? ` · ${seat.effort}` : ""}${seat.turns > 0 ? ` · ${seat.turns} ${seat.turns === 1 ? "turn" : "turns"}` : ""}`}
					</Text>
				</Text>
			))}
			{hidden > 0 ? (
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
					{`  +${hidden} more running — /swarm status full`}
				</Text>
			) : null}
		</Box>
	);
}
