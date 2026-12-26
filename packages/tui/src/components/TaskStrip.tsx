import { Box, Text } from "ink";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";
import type { UiTask } from "../ui-state.ts";

/** Glyph declared for each task status. */
export const ICONS: Record<UiTask["status"], string> = {
	pending: "○",
	in_progress: "◐",
	completed: "✓",
};

/**
 * Compact task progress strip shown above the status line while the agent
 * works through a task list.
 */
export function TaskStrip({ tasks }: { tasks: UiTask[] }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const icons = terminal.unicodeGlyphs ? ICONS : { pending: ".", in_progress: "~", completed: "+" };
	if (tasks.length === 0) return null;

	const completed = tasks.filter((t) => t.status === "completed").length;
	const active = tasks.find((t) => t.status === "in_progress");
	const visible = tasks.filter((t) => t.status !== "completed").slice(0, 4);
	// All-done is the strip's own state; in-progress is the accent the active row
	// below already wears, and the count picks it up while work is under way so
	// the header is not the quietest thing in its own box. The length guard is
	// redundant on today's path — the early return above — and stays because
	// `0/0` satisfies the equality without being an all-done list: the claim is
	// "finished", and an empty list has not finished anything.
	const allDone = tasks.length > 0 && completed === tasks.length;

	return (
		<Box flexDirection="column" marginBottom={1}>
			<Text
				{...(allDone
					? resolveTextStyle("body", "success", theme, terminal)
					: active
						? resolveTextStyle("section", "accent", theme, terminal)
						: resolveTextStyle("secondary", "default", theme, terminal))}
			>
				Tasks {completed}/{tasks.length}
			</Text>
			{active?.activeForm && (
				<Text {...resolveTextStyle("section", "accent", theme, terminal)}>
					{terminal.unicodeGlyphs ? "▸" : ">"} {active.activeForm}
				</Text>
			)}
			{visible.map((task) => (
				<Text
					key={task.id}
					{...(task.status === "in_progress"
						? resolveTextStyle("body", "accent", theme, terminal)
						: resolveTextStyle("body", "pending", theme, terminal))}
				>
					{`${icons[task.status]} #${task.id} ${task.subject}${task.owner ? ` · ${task.owner}` : ""}`}
				</Text>
			))}
		</Box>
	);
}
