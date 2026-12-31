import { Box, Text } from "ink";
import { t, tn, useT } from "../i18n.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { agentTagColor, useTheme } from "../theme.ts";
import type { UiSwarmState } from "../ui-state.ts";

/** Most running seats listed under the summary; the rest are counted on one hint row. */
export const SWARM_STRIP_MAX_ROWS = 4;

/** One-line summary shared by the inline strip and the compact split-view row. */
export function swarmSummary(swarm: UiSwarmState): string {
	const queued = swarm.queued > 0 ? ` · ${t("tui.swarm.queued", { count: swarm.queued })}` : "";
	const turns = tn("tui.swarm.turns", swarm.turns, { count: swarm.turns });
	return t("tui.swarm.summary", {
		running: swarm.running,
		total: swarm.total,
		queued,
		turns,
		cost: swarm.costUSD.toFixed(4),
	});
}

/**
 * Compact live swarm strip shown above the task strip while a cluster runs.
 * The summary answers how many seats are active, waiting and spending; the rows
 * name the seats currently running with their model and dynamic effort.
 */
export function SwarmStrip({ swarm }: { swarm: UiSwarmState | null }) {
	useT();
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
			{visible.map((seat) => {
				const effort = seat.effort ? ` · ${seat.effort}` : "";
				const turns = seat.turns > 0 ? ` · ${tn("tui.swarm.turns", seat.turns, { count: seat.turns })}` : "";
				return (
					<Text key={seat.tag} {...resolveTextStyle("body", "default", theme, terminal)}>
						<Text bold color={agentTagColor(theme, seat.colorIndex)}>{`[${seat.tag}] `}</Text>
						<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>
							{t("tui.swarm.seat", { role: seat.role, model: seat.model, effort, turns })}
						</Text>
					</Text>
				);
			})}
			{hidden > 0 ? (
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
					{t("tui.swarm.moreRunning", { count: hidden })}
				</Text>
			) : null}
		</Box>
	);
}
