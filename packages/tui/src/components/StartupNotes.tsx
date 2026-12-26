import { Box, Text } from "ink";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";
import type { UiStartupNote } from "../ui-state.ts";

/**
 * The first screen's one line about what startup had to say.
 *
 * The ambient notices the app learns before the first prompt used to be info
 * rows of their own, printed between the greeting and the prompt: no
 * controller, a skill folder that failed validation, a catalog refresh.
 * Unboxed, unindented and in the same weight as everything else, three of
 * those read as a start that went wrong — not as a report. They were also the
 * rows that pushed the greeting up on the machines with the most to say.
 *
 * Folded, they cost one dim line: which subjects there are, and where the full
 * sentences live. Quiet conditions — a controller still searching, a catalog
 * refresh that found nothing to flag — stay in `/doctor` and do not take the
 * line. The mark is a plain diamond, never an emoji-capable glyph: a colour
 * emoji font draws wider than the cell the layout reserved and glues itself to
 * the next word.
 */

/** How many subjects the line names before it starts counting the rest. */
const SUMMARY_LABEL_CAP = 3;

/** Notes that describe a normal condition rather than a problem. */
const QUIET_LABELS: ReadonlySet<string> = new Set(["gamepad idle", "catalog refreshed"]);

/** The notes that belong on the first screen: the ones something can be done about. */
export function visibleStartupNotes<T extends Pick<UiStartupNote, "label">>(notes: T[]): T[] {
	return notes.filter((note) => !QUIET_LABELS.has(note.label));
}

/**
 * The summary for a set of notes, or "" when every note is a quiet condition.
 *
 * Labels are deduplicated and kept in arrival order: two skill folders that
 * both failed are one subject ("skill skipped"), not the same phrase twice.
 * Past the cap the rest are counted rather than named — a first screen with
 * eight notices should not have a summary longer than the greeting.
 */
export function startupNotesSummary(notes: Array<Pick<UiStartupNote, "label">>): string {
	const labels: string[] = [];
	for (const note of visibleStartupNotes(notes)) {
		if (!labels.includes(note.label)) labels.push(note.label);
	}
	if (labels.length === 0) return "";
	const shown = labels.slice(0, SUMMARY_LABEL_CAP);
	const more = labels.length - shown.length;
	if (more > 0) shown.push(`+${more} more`);
	return `◇ ${shown.join(" · ")} · /doctor for details`;
}

export function StartupNotesLine({ notes }: { notes: UiStartupNote[] }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	if (visibleStartupNotes(notes).length === 0) return null;
	return (
		<Box marginBottom={1}>
			<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{startupNotesSummary(notes)}</Text>
		</Box>
	);
}
