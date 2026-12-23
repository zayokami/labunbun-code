/**
 * A diff view for the permission dialog.
 *
 * The dialog's one-line preview answers "which file", and Ctrl+A answers "what
 * exactly" with the raw JSON — which for an `Edit` means reading two escaped
 * multi-line strings and aligning them in your head. The question the user is
 * actually being asked is whether the change is acceptable, and a change is
 * easier to judge in the shape it will take on disk.
 *
 * Only the two tools whose input *is* a change get this: `Edit` and `Write`.
 * Everything else keeps the preview the dialog already had, so a new tool
 * cannot accidentally lose its body to a diff renderer that does not
 * understand it.
 */

export type DiffLineKind = "header" | "context" | "added" | "removed";

/**
 * A run of a line. `changed` marks the words that differ from the line this one
 * was paired with, so the dialog can draw the whole line in its side's colour
 * and the edit itself a weight heavier.
 */
export interface DiffSegment {
	text: string;
	changed: boolean;
}

export interface DiffLine {
	kind: DiffLineKind;
	text: string;
	/**
	 * Present only for a removed/added line paired with its counterpart. Lines
	 * with nothing in common, and unaligned bodies, carry no segments and render
	 * as one colour: highlighting a line that changed everywhere says nothing.
	 */
	segments?: DiffSegment[];
}

export interface PermissionDiff {
	lines: DiffLine[];
	/**
	 * What the view had to leave out, or a property of the change that the
	 * lines themselves do not show (a `replace_all` edit applies everywhere).
	 */
	notice?: string;
}

export interface PermissionDiffLimits {
	/** Above this many lines on either side, the change is shown unaligned. */
	maxLinesPerSide?: number;
	/** Longest line kept, in code points. */
	maxLineChars?: number;
	/** Longest body shown, including headers. */
	maxDiffLines?: number;
}

const DEFAULT_LIMITS: Required<PermissionDiffLimits> = {
	maxLinesPerSide: 20,
	maxLineChars: 240,
	maxDiffLines: 40,
};

/**
 * ANSI escapes, OSC strings, and two-character escapes. Removed whole: a test
 * or a generated string can carry colour, and the dialog is the one place the
 * user gets to see the change before it lands. Left in, `\x1b[31m` would take
 * a row of its own rather than colour the row it was meant for.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching raw escape sequences is the purpose of this line
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[ -/]*[@-~])/g;
/** Remaining control and format characters; tab is kept, alignment is its job. */
const CONTROL_RE = /[\p{Cc}\p{Cf}]/gu;

/**
 * Build the diff a permission dialog can render, or undefined when this input
 * has no change to show. Undefined is the safe answer: the caller falls back
 * to the preview it has always rendered.
 */
export function permissionDiff(
	toolName: string,
	input: unknown,
	limits: PermissionDiffLimits = {},
): PermissionDiff | undefined {
	const record =
		typeof input === "object" && input !== null && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: undefined;
	if (!record) return undefined;
	const filePath = typeof record.file_path === "string" ? record.file_path : undefined;
	if (!filePath) return undefined;

	const bounds = { ...DEFAULT_LIMITS, ...limits };
	let oldLines: string[] | undefined;
	let newLines: string[] = [];
	let oldCount = 0;
	let newCount = 0;
	let replaceAll = false;
	let aligned = false;

	if (toolName === "Edit") {
		const oldText = typeof record.old_string === "string" ? record.old_string : undefined;
		const newText = typeof record.new_string === "string" ? record.new_string : undefined;
		if (oldText === undefined || newText === undefined) return undefined;
		// An empty old string is an insertion, not a line of nothing: aligning it
		// against the new side would mark one empty context line in the middle of
		// the addition.
		oldCount = oldText === "" ? 0 : countLines(oldText);
		newCount = countLines(newText);
		aligned = oldCount <= bounds.maxLinesPerSide && newCount <= bounds.maxLinesPerSide;
		// Alignment is quadratic in the two sides and needs both small sides in
		// full; the unaligned path only ever renders the first slice, so huge
		// edits are counted without materializing every line.
		const lineLimit = aligned ? Number.POSITIVE_INFINITY : Math.max(1, bounds.maxDiffLines);
		oldLines = oldText === "" ? [] : splitLinesLimited(oldText, bounds.maxLineChars, lineLimit);
		newLines = splitLinesLimited(newText, bounds.maxLineChars, lineLimit);
		replaceAll = record.replace_all === true;
	} else if (toolName === "Write") {
		const content = typeof record.content === "string" ? record.content : undefined;
		if (content === undefined || content === "") return undefined;
		newCount = countLines(content);
		newLines = splitLinesLimited(content, bounds.maxLineChars, Math.max(1, bounds.maxDiffLines));
	} else {
		return undefined;
	}

	const body: DiffLine[] = [];
	if (aligned && oldLines) {
		body.push(...markWordChanges(lcsDiff(oldLines, newLines)));
	} else {
		for (const text of oldLines ?? []) body.push({ kind: "removed", text });
		for (const text of newLines) body.push({ kind: "added", text });
	}

	// The path is capped by its own budget, not the content cap: a caller that
	// narrows the body for a small screen must still be able to read which file
	// the change is in.
	const path = cleanLine(filePath, DEFAULT_LIMITS.maxLineChars);
	const all: DiffLine[] = [{ kind: "header", text: `--- ${path}` }, { kind: "header", text: `+++ ${path}` }, ...body];
	const kept = all.slice(0, Math.max(0, bounds.maxDiffLines));
	const totalLines = aligned ? all.length : 2 + oldCount + newCount;
	const omitted = totalLines - kept.length;

	const notices: string[] = [];
	if (replaceAll) notices.push("Every occurrence will be replaced.");
	if (aligned === false && oldLines !== undefined && (oldCount > 0 || newCount > 0)) {
		notices.push("Too many lines to align — showing the whole change.");
	}
	if (omitted > 0) {
		notices.push(`${omitted} more line${omitted === 1 ? "" : "s"} not shown — ctrl+a for the full input.`);
	}

	return { lines: kept, notice: notices.length > 0 ? notices.join(" ") : undefined };
}

interface BodyLine {
	kind: "context" | "added" | "removed";
	text: string;
}

/**
 * Line-level LCS. Both sides are bounded before this runs, so the table is at
 * most 21×21 — small enough that the straightforward implementation is also
 * the right one.
 */
function lcsDiff(oldLines: string[], newLines: string[]): BodyLine[] {
	const table: number[][] = Array.from({ length: oldLines.length + 1 }, () =>
		new Array<number>(newLines.length + 1).fill(0),
	);
	for (let i = oldLines.length - 1; i >= 0; i--) {
		const row = table[i];
		const nextRow = table[i + 1];
		if (!row || !nextRow) continue;
		for (let j = newLines.length - 1; j >= 0; j--) {
			row[j] = oldLines[i] === newLines[j] ? (nextRow[j + 1] ?? 0) + 1 : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
		}
	}

	const out: BodyLine[] = [];
	let i = 0;
	let j = 0;
	while (i < oldLines.length && j < newLines.length) {
		const oldLine = oldLines[i] ?? "";
		const newLine = newLines[j] ?? "";
		if (oldLine === newLine) {
			out.push({ kind: "context", text: oldLine });
			i++;
			j++;
			continue;
		}
		// On a tie, take the removal side. Either order is a correct diff; keeping
		// one order means the same edit always renders the same way, which is what
		// makes the test fixture meaningful.
		if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) {
			out.push({ kind: "removed", text: oldLine });
			i++;
		} else {
			out.push({ kind: "added", text: newLine });
			j++;
		}
	}
	while (i < oldLines.length) {
		out.push({ kind: "removed", text: oldLines[i] ?? "" });
		i++;
	}
	while (j < newLines.length) {
		out.push({ kind: "added", text: newLines[j] ?? "" });
		j++;
	}
	return out;
}

/**
 * Word-level highlight: inside a removed/added pair, which words changed.
 *
 * The line colour already says "this line is different"; without a second
 * channel the reader still has to compare the two lines character by character
 * to find *what* is different. The tokens here are words, whitespace runs and
 * punctuation runs, so `answer = 1;` against `answer = 42;` marks `1` and `42`
 * rather than the whole statement.
 *
 * The token table is quadratic like the line one. A pair is skipped beyond
 * `WORD_DIFF_MAX_TOKENS` (a 240-code-point line can hold that many one-character
 * tokens); a pair that shares less than `WORD_DIFF_MIN_SIMILARITY` of its text
 * is skipped too, because highlighting most of both lines is noise rather than
 * an answer.
 */
const WORD_DIFF_MAX_TOKENS = 160;
const WORD_DIFF_MIN_SIMILARITY = 0.3;
/** Words, whitespace runs, and punctuation runs — together every code point. */
const TOKEN_RE = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]+/gu;

interface WordPair {
	removed?: DiffSegment[];
	added?: DiffSegment[];
}

/**
 * Mark the words that differ inside each removed/added run.
 *
 * A hunk is a run of non-context lines; within it the removals and additions
 * are paired by position, which is how a line edit reads on screen. Context
 * lines end a hunk, so a distant change is never paired with this one.
 */
function markWordChanges(lines: BodyLine[]): DiffLine[] {
	const out: DiffLine[] = lines.map((line) => ({ ...line }));
	let index = 0;
	while (index < out.length) {
		if (out[index]?.kind === "context") {
			index += 1;
			continue;
		}
		const removed: number[] = [];
		const added: number[] = [];
		let end = index;
		while (end < out.length && out[end]?.kind !== "context") {
			if (out[end]?.kind === "removed") removed.push(end);
			else if (out[end]?.kind === "added") added.push(end);
			end += 1;
		}
		for (let pair = 0; pair < Math.min(removed.length, added.length); pair += 1) {
			const removedIndex = removed[pair];
			const addedIndex = added[pair];
			if (removedIndex === undefined || addedIndex === undefined) continue;
			const removedLine = out[removedIndex];
			const addedLine = out[addedIndex];
			if (!removedLine || !addedLine) continue;
			const segments = wordSegments(removedLine.text, addedLine.text);
			if (!segments) continue;
			if (segments.removed) out[removedIndex] = { ...removedLine, segments: segments.removed };
			if (segments.added) out[addedIndex] = { ...addedLine, segments: segments.added };
		}
		index = end;
	}
	return out;
}

function wordSegments(oldText: string, newText: string): WordPair | undefined {
	const oldTokens = tokenize(oldText);
	const newTokens = tokenize(newText);
	if (oldTokens.length === 0 || newTokens.length === 0) return undefined;
	if (oldTokens.length > WORD_DIFF_MAX_TOKENS || newTokens.length > WORD_DIFF_MAX_TOKENS) return undefined;

	const table: number[][] = Array.from({ length: oldTokens.length + 1 }, () =>
		new Array<number>(newTokens.length + 1).fill(0),
	);
	for (let i = oldTokens.length - 1; i >= 0; i--) {
		const row = table[i];
		const nextRow = table[i + 1];
		if (!row || !nextRow) continue;
		for (let j = newTokens.length - 1; j >= 0; j--) {
			row[j] = oldTokens[i] === newTokens[j] ? (nextRow[j + 1] ?? 0) + 1 : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
		}
	}

	const oldMatched = new Array<boolean>(oldTokens.length).fill(false);
	const newMatched = new Array<boolean>(newTokens.length).fill(false);
	let i = 0;
	let j = 0;
	while (i < oldTokens.length && j < newTokens.length) {
		if (oldTokens[i] === newTokens[j]) {
			oldMatched[i] = true;
			newMatched[j] = true;
			i += 1;
			j += 1;
		} else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) {
			i += 1;
		} else {
			j += 1;
		}
	}

	const commonChars = oldTokens.reduce((sum, token, index) => (oldMatched[index] ? sum + token.length : sum), 0);
	const longest = Math.max(oldText.length, newText.length);
	if (longest === 0 || commonChars / longest < WORD_DIFF_MIN_SIMILARITY) return undefined;

	const removed = segmentsFor(oldTokens, oldMatched);
	const added = segmentsFor(newTokens, newMatched);
	if (!removed && !added) return undefined;
	return { removed, added };
}

function tokenize(text: string): string[] {
	return text.match(TOKEN_RE) ?? [];
}

/**
 * Merge the tokens into runs by whether they survived the alignment.
 *
 * A side with no changed tokens (an insertion) or no unchanged ones (a total
 * rewrite) returns undefined: there is no contrast to draw, and colouring every
 * word would only repeat the line colour.
 */
function segmentsFor(tokens: string[], matched: boolean[]): DiffSegment[] | undefined {
	const hasChanged = matched.some((flag) => !flag);
	const hasUnchanged = matched.some((flag) => flag);
	if (!hasChanged || !hasUnchanged) return undefined;
	const segments: DiffSegment[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const text = tokens[index] ?? "";
		const changed = !(matched[index] ?? false);
		const last = segments[segments.length - 1];
		if (last && last.changed === changed) last.text += text;
		else segments.push({ text, changed });
	}
	return segments;
}

function countLines(text: string): number {
	let lines = 1;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === "\r") {
			lines++;
			if (text[i + 1] === "\n") i++;
		} else if (char === "\n") {
			lines++;
		}
	}
	// A trailing newline terminates the last line; it does not start a new empty one.
	if (lines > 1 && (text.endsWith("\n") || text.endsWith("\r"))) lines--;
	return lines;
}

/** First `limit` lines, cleaned — enough to display without splitting a huge file. */
function splitLinesLimited(text: string, maxChars: number, limit: number): string[] {
	const out: string[] = [];
	let start = 0;
	for (let i = 0; i < text.length && out.length < limit; i++) {
		const char = text[i];
		if (char !== "\n" && char !== "\r") continue;
		out.push(cleanLine(text.slice(start, i), maxChars));
		if (char === "\r" && text[i + 1] === "\n") i++;
		start = i + 1;
	}
	if (out.length < limit) {
		out.push(cleanLine(text.slice(start), maxChars));
		// Match splitLines: a trailing newline does not add an empty final line.
		if (out.length > 1 && start === text.length) out.pop();
	}
	return out;
}

function cleanLine(text: string, maxChars: number): string {
	// Avoid running regex over an unbounded minified line: only the prefix that
	// could survive the cap is inspected.
	const bounded = text.length > maxChars * 8 ? text.slice(0, maxChars * 8) : text;
	const clean = bounded.replace(ANSI_RE, "").replace(CONTROL_RE, (ch) => (ch === "\t" ? "\t" : " "));
	const characters = Array.from(clean);
	if (bounded.length === text.length && characters.length <= maxChars) return clean;
	return `${characters.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}
