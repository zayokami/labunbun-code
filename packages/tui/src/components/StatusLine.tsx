import type { ThinkingLevel } from "@labunbun/ai";
import { batteryFull, type PadBattery, type PadServiceStatus, padBatteryLow } from "@labunbun/gamepad";
import { Text } from "ink";
import { useEffect, useState } from "react";
import { formatElapsed } from "../elapsed.ts";
import { contextPercentUsed, formatTokens } from "../format.ts";
import { tn, useT } from "../i18n.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { batteryGlyphs, spinnerFrames } from "../terminal-glyphs.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";
import type { PendingTool, StatusPhase, UiBackgroundShell, UiRetry } from "../ui-state.ts";

/** Braille spinner, shared with the terminal title so both turn at one rate. */
export const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Milliseconds between spinner frames. */
export const SPINNER_INTERVAL_MS = 80;

/** Cells in the controller's battery bar. */
export const BATTERY_CELLS = 5;

/** A full cell, an empty cell, and the mark a pad on its cable wears. */
export const BATTERY_FULL = "▮";
export const BATTERY_EMPTY = "▯";
export const BATTERY_CABLE = "+";

/**
 * Free headroom below which the idle row's percentage is drawn as a warning.
 *
 * The idle row is where the context figure is read at a glance, and the figure
 * only means something as a comparison: twenty percent free is the point where
 * a session should be thinking about `/compact`, and the percentage is the one
 * part of that row that is a reading rather than a label — which is what lets
 * it be the one part that leaves the dim. The row prints percent used, so the
 * comparison is `used > 100 - this`; the threshold stays named for the free
 * headroom it describes.
 */
export const CONTEXT_LOW_FREE_PERCENT = 20;

/**
 * The battery, as a bar.
 *
 * Five cells for whatever scale the pad counts in — ten steps on a DualShock 4,
 * three behind XInput — and the rounding can be seen to be honest: four of ten
 * fills two cells, and a level of zero fills none rather than pretending to one.
 * A pad on its cable wears the `+` instead of a colour, because a bar that
 * climbs while it is plugged in is otherwise a thing that looks like a bug.
 */
export function batteryBar(
	battery: PadBattery,
	cells = BATTERY_CELLS,
	glyphs: { full?: string; empty?: string; cable?: string } = {},
): string {
	// Clamped rather than trusted: this is also drawn for a level a test or a fake
	// handed over, and an out-of-range one should be a full bar, not a bar with a
	// negative number of cells in it.
	const full = batteryFull(battery);
	const level = Math.max(0, Math.min(full, battery.level));
	const filled = Math.round((level / full) * cells);
	const fullGlyph = glyphs.full ?? BATTERY_FULL;
	const emptyGlyph = glyphs.empty ?? BATTERY_EMPTY;
	const cableGlyph = glyphs.cable ?? BATTERY_CABLE;
	return `${battery.cable ? cableGlyph : ""}${fullGlyph.repeat(filled)}${emptyGlyph.repeat(cells - filled)}`;
}

/**
 * The battery in the status line, or nothing at all.
 *
 * Nothing to report until a report has carried a level, and nothing after the
 * pad goes away: the service forgets the last battery with the pad it belonged
 * to, so a stale bar cannot outlive the controller it described.
 */
function BatterySegment({ pad }: { pad: PadServiceStatus | undefined }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	if (!pad?.battery) return null;
	const bar = ` ${batteryBar(pad.battery, BATTERY_CELLS, batteryGlyphs(terminal))}`;
	// Nearly out, and not on the cable: the one case worth a colour of its own.
	return padBatteryLow(pad.battery) ? (
		<Text {...resolveTextStyle("body", "warning", theme, terminal)}>{bar}</Text>
	) : (
		<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{bar}</Text>
	);
}

const PHASE_KEY: Record<StatusPhase, string | undefined> = {
	idle: undefined,
	thinking: "tui.status.phases.thinking",
	responding: "tui.status.phases.responding",
	tools: "tui.status.phases.tools",
};

/** Rough live output size in tokens — chars/4, the usual English heuristic. */
export function estimateOutputTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

/**
 * What is running, for the detail row under the spinner.
 *
 * Repeats are counted rather than listed: three parallel Bash calls reading
 * "Bash · Bash · Bash" is the same word three times over, and the reader has to
 * count it to learn what "Bash ×3" says outright.
 */
export function toolSummary(tools: PendingTool[]): string {
	const counts = new Map<string, number>();
	for (const tool of tools) counts.set(tool.toolName, (counts.get(tool.toolName) ?? 0) + 1);
	return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(" · ");
}

/**
 * The background-shell row, or null when there is nothing to report.
 *
 * Only running shells are counted, and the row carries the two commands that do
 * something about them: a dev server outliving its turn is normal, but a dev
 * server nobody remembers starting is how ports get stuck.
 */
export function backgroundShellRow(shells: UiBackgroundShell[]): string | null {
	const running = shells.filter((shell) => shell.status === "running").length;
	if (running === 0) return null;
	return tn("tui.status.backgroundShells", running, { count: running });
}

export function StatusLine({
	phase,
	modelName,
	thinkingLevel,
	elapsedMs,
	contextInfo,
	outputEstimate,
	activity,
	activitySince,
	activityCancellable,
	retry,
	pad,
}: {
	phase: StatusPhase;
	modelName: string;
	/**
	 * The level `/think` put in force. It rides beside the model because the two
	 * together name what the next request will be, and it is absent whenever the
	 * model's own default runs: a badge for a level nobody chose would say
	 * something the session never decided, and would cost the idle row its
	 * nothing-to-report collapse.
	 */
	thinkingLevel?: ThinkingLevel;
	elapsedMs: number;
	contextInfo?: { usedTokens: number; threshold: number };
	/** Live output-token estimate for the in-flight response. */
	outputEstimate?: number;
	/**
	 * What the app is doing to the context, when it is doing something. Takes the
	 * label's place rather than the row's: the wait it names happens inside a
	 * turn, so the time and the model are still the ones on the screen.
	 */
	activity?: string;
	/**
	 * When the activity began, for the seconds shown beside it. The wait it names
	 * can run for half a minute, and the word alone cannot tell a slow call from
	 * a stuck one. Absent for an activity nothing stamped — the row then shows
	 * the word by itself.
	 */
	activitySince?: number;
	/**
	 * Whether Esc stops the activity — a manual `/compact` builds a command-level
	 * abort signal, a background summarization does not. The row offers the key
	 * only when the key does something.
	 */
	activityCancellable?: boolean;
	/**
	 * A backoff the request ladder is waiting out. Takes the label while it is
	 * set and counts down on the same tick as the spinner, so a silence that is
	 * really a scheduled retry reads as one instead of as a hang.
	 */
	retry?: UiRetry;
	/** The controller's status, when there is a controller. */
	pad?: PadServiceStatus;
}) {
	const t = useT();
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const frames = spinnerFrames(terminal);
	const [frame, setFrame] = useState(0);

	// Spinning is for anything in flight, including one the turn is not: a
	// `/compact` typed at an idle prompt spends the same silent half-minute.
	useEffect(() => {
		if (phase === "idle" && !activity) return;
		const timer = setInterval(() => setFrame((f) => (f + 1) % frames.length), SPINNER_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [phase, activity, frames.length]);

	const usedPercent =
		contextInfo && contextInfo.threshold > 0
			? contextPercentUsed(contextInfo.usedTokens, contextInfo.threshold)
			: undefined;
	// Whole and in its parts: the rows that stay dim take `contextPart` as one
	// string, and the idle row needs the head and the percentage apart, because
	// the percentage is the run that may leave the dim. Percent used, like the
	// card and the summary: one measurement, one direction.
	const contextHead = contextInfo ? ` · context ${formatTokens(contextInfo.usedTokens)}` : "";
	const contextUsed = usedPercent === undefined ? "" : ` (${usedPercent}% used)`;
	const contextPart = `${contextHead}${contextUsed}`;
	// A setting, not a reading: it belongs in the dim run beside the model name
	// rather than among the runs that leave the dim to say something live.
	const thinkingPart = thinkingLevel === undefined ? "" : ` · think:${thinkingLevel}`;

	// The activity's own seconds ride in its label — the turn's elapsed time is
	// already on the row, and a wait inside it that runs for most of the turn
	// needs a number of its own to read as slow rather than stuck. Rendered from
	// the spinner's own tick (80ms while an activity is up), so the count moves.
	const activityLabel =
		activity === undefined
			? undefined
			: activitySince === undefined
				? activity
				: `${activity} (${formatElapsed(Date.now() - activitySince)})`;

	if (phase === "idle" && !activity) {
		const battery = <BatterySegment pad={pad} />;
		if (!contextPart && !pad?.battery && !thinkingPart) return null;
		const contextLow = usedPercent !== undefined && usedPercent > 100 - CONTEXT_LOW_FREE_PERCENT;
		return (
			<Text>
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
					{modelName}
					{thinkingPart}
					{contextHead}
				</Text>
				{/* Siblings in an undimmed wrapper rather than one dim Text with a
				    nested color: ink applies `dimColor` as a transform over the whole
				    squashed line, so a nested run could not leave the dim. The low
				    case is the warning it is; the fine case keeps the row's restful
				    look by wearing no color at all. */}
				<Text {...resolveTextStyle("body", contextLow ? "warning" : "default", theme, terminal)}>{contextUsed}</Text>
				{battery}
			</Text>
		);
	}
	if (phase === "idle") {
		// No duration: the clock measures turns, and this is not one. Esc is
		// offered only when it is wired to the command — a manual compaction can
		// be cancelled, a summarization the loop started on its own cannot.
		return (
			<Text {...resolveTextStyle("section", "accent", theme, terminal)} wrap="truncate">
				{frames[frame % frames.length]} {activityLabel}{" "}
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
					({modelName}
					{thinkingPart}
					{contextPart}
					{activityCancellable ? ` · ${t("tui.status.escToCancel")}` : ""})
				</Text>
			</Text>
		);
	}
	const outputPart = outputEstimate && outputEstimate > 0 ? ` · ~${formatTokens(outputEstimate)} out` : "";
	// A scheduled wait owns the label while it lasts: the attempt number and the
	// seconds left are the two facts that tell a user whether to wait or reach
	// for Esc. Once the wait is up the attempt word stays until the stream
	// actually resumes, because "retrying" is still true then.
	const retryRemaining = retry === undefined ? 0 : Math.max(0, Math.ceil((retry.untilMs - Date.now()) / 1000));
	const phaseKey = PHASE_KEY[phase];
	const label = retry
		? retryRemaining > 0
			? t("tui.status.retryingCountdown", { attempt: retry.attempt, seconds: retryRemaining })
			: t("tui.status.retrying", { attempt: retry.attempt })
		: (activityLabel ?? (phaseKey ? t(phaseKey) : ""));
	return (
		<Text {...resolveTextStyle("section", retry ? "warning" : "accent", theme, terminal)} wrap="truncate">
			{frames[frame % frames.length]} {label}{" "}
			<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
				({formatElapsed(elapsedMs)} · {modelName}
				{thinkingPart}
				{outputPart}
				{contextPart})
			</Text>
			<BatterySegment pad={pad} />
		</Text>
	);
}
