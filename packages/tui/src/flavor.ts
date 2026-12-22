/**
 * The status row's wording.
 *
 * Plain words only: a thought says `Thinking…` however long it runs, and a
 * finished turn says how long it took. The spinner already shows the wait is
 * alive; a changing label has nothing to add.
 */
import { formatElapsed } from "./elapsed.ts";

/** The word on the status row while a model call is in flight. */
export const THINKING_LABEL = "Thinking…";

/** The footer a completed turn leaves: `Done in 12s`. */
export function formatDoneLine(elapsedMs: number): string {
	return `Done in ${formatElapsed(elapsedMs)}`;
}
