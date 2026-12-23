import { type AnyTool, buildTool } from "@labunbun/agent";
import { z } from "zod";
import { guardPathContainment } from "./containment.ts";
import type { Operations } from "./operations.ts";
import { errorCode, isMissingPathError, isPermissionError } from "./path-errors.ts";
import { ReadFileState } from "./read-file-state.ts";
import { decideRead } from "./sandbox/simulated.ts";
import { readableRootsPolicy } from "./sandbox/workspace-policy.ts";

const MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
/**
 * Ceiling on one Read result. 2000 lines of ordinary prose is well under it;
 * 2000 lines of generated JSON, one enormous line, is not — and either way the
 * answer to a cut read is a smaller range, not a bigger result.
 */
const MAX_RESULT_CHARS = 200_000;

// Long-form design notes: docs/dev/tools.md
/** The Read tool: paging with line numbers, the read-only roots, and the read record for the edit gate. */
export function createReadTool(
	cwd: string,
	ops: Operations,
	readOnlyRoots: string[] = [],
	readState: ReadFileState = new ReadFileState(),
): AnyTool {
	// Containment decides the boundary, and the caller's roots are the only way
	// past it. `ctx.sandbox` is not consulted here.
	// Long-form design notes: docs/dev/tools.md
	const resolveReadable = (inputPath: string): string => {
		try {
			return guardPathContainment(inputPath, cwd, "Read");
		} catch (error) {
			const decision = decideRead(readableRootsPolicy(cwd, readOnlyRoots), inputPath, cwd);
			if (!decision.allowed) throw error;
			return decision.canonicalPath;
		}
	};

	return buildTool({
		name: "Read",
		description:
			"Reads a file from the local filesystem. Returns content with line numbers (cat -n style). " +
			"Reads up to 2000 lines by default; use offset/limit for long files. " +
			"Results longer than 2000 characters per line are truncated.",
		inputSchema: z.object({
			file_path: z.string().describe("Absolute path to the file"),
			offset: z.number().int().min(1).optional().describe("1-based line number to start from"),
			limit: z.number().int().min(1).optional().describe("Number of lines to read"),
		}),
		prompt:
			"- Read files before editing them; never guess content.\n" +
			"- Use absolute paths.\n" +
			"- For long files use offset/limit paging instead of re-reading everything.",
		isReadOnly: () => true,
		isConcurrencySafe: () => true,
		maxResultSizeChars: MAX_RESULT_CHARS,
		call: async (input) => {
			let path: string;
			try {
				path = resolveReadable(input.file_path);
			} catch (error) {
				return {
					content: [{ type: "text", text: String(error) }],
					isError: true,
				};
			}
			const start = (input.offset ?? 1) - 1;
			const requestedLimit = input.limit ?? MAX_LINES;
			const endIndex = start + requestedLimit;
			let shownLines: string[];
			let totalLines: number;
			let lineTruncated: boolean;
			let fullText: string | undefined;
			let statInfo: { mtimeMs: number; size: number } | undefined;
			try {
				try {
					statInfo = await ops.stat(path);
				} catch {}
				const size = statInfo?.size;
				if (ops.readTextChunks !== undefined && size !== undefined && size > STREAM_READ_THRESHOLD) {
					const streamed = await readStreamedLines(ops.readTextChunks.bind(ops), path, start, endIndex);
					shownLines = streamed.lines;
					totalLines = streamed.totalLines;
					lineTruncated = streamed.lineTruncated;
					fullText = streamed.fullText;
				} else {
					const text = await ops.readTextFile(path).catch((error: unknown) => error);
					if (typeof text !== "string") {
						return {
							content: [{ type: "text", text: describeReadFailure(path, text) }],
							isError: true,
						};
					}
					fullText = text;
					// A trailing newline terminates the last line; it does not start an
					// empty one. Counting the empty string `split` leaves behind would show
					// a phantom numbered line on almost every file, and — at exactly the
					// 2000-line window — report the file as longer than it is, record the
					// read as a partial view, and leave Write refusing a full read that was
					// in fact full. An empty file still renders as one empty line.
					const allLines = text.split("\n");
					if (allLines.length > 1 && allLines.at(-1) === "") allLines.pop();
					totalLines = allLines.length;
					const end = Math.min(endIndex, totalLines);
					const rawSlice = allLines.slice(start, end);
					shownLines = rawSlice.map((line) =>
						line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line,
					);
					lineTruncated = shownLines.some((shown, i) => shown !== rawSlice[i]);
				}
			} catch (error) {
				return {
					content: [{ type: "text", text: describeReadFailure(path, error) }],
					isError: true,
				};
			}
			const end = Math.min(endIndex, totalLines);
			if (start >= totalLines && totalLines > 0) {
				return {
					content: [
						{
							type: "text",
							text: `Offset ${input.offset} is beyond the end of the file (${totalLines} lines total).`,
						},
					],
					isError: true,
				};
			}

			const numbered = shownLines.map((line, i) => `${String(start + i + 1).padStart(6)}\t${line}`).join("\n");

			const notice =
				end < totalLines
					? `\n[Showing lines ${start + 1}-${end} of ${totalLines}. Use offset=${end + 1} for the next page.]`
					: "";
			const rendered = `${numbered}${notice}`;

			// The record: only a read the model received is recorded, and `content`
			// is the shown lines — not the whole file when a cut was not asked for.
			// Long-form design notes: docs/dev/tools.md
			const cutUnasked = input.offset === undefined && input.limit === undefined && end < totalLines;
			const cutLine = lineTruncated;
			const cutByResultLimit = rendered.length > MAX_RESULT_CHARS;
			// The file's own mtime, the baseline the staleness check compares for a
			// view it cannot compare by content (see `ReadFileStateEntry.mtime`). A
			// stat losing a race with a deletion costs only the baseline — the
			// content the model saw is still what gets recorded.
			let mtime = statInfo?.mtimeMs;
			if (mtime === undefined) {
				try {
					mtime = (await ops.stat(path)).mtimeMs;
				} catch {}
			}
			// A full read with nothing cut records the file's own text, trailing
			// newline included: the edit gate compares this string to the file on
			// disk, and a re-joined view would differ by exactly that byte.
			const recorded =
				fullText !== undefined &&
				input.offset === undefined &&
				input.limit === undefined &&
				!cutUnasked &&
				!cutLine &&
				!cutByResultLimit
					? fullText
					: shownLines.join("\n");
			readState.record(path, {
				content: recorded,
				offset: input.offset,
				limit: input.limit,
				// Stated on every call: only Read knows whether this call asked for
				// a page, and a full read has to widen an earlier page's record.
				fullRead: input.offset === undefined && input.limit === undefined,
				partialView: cutUnasked || cutLine || cutByResultLimit,
				mtime,
			});

			return { content: [{ type: "text", text: rendered }] };
		},
	});
}

/** Above this size, Read streams the file in chunks instead of loading it whole. */
const STREAM_READ_THRESHOLD = 256 * 1024;
/** Enough raw text to reproduce an uncut full read; larger files are necessarily cut. */
const RAW_ACCUM_CAP = MAX_RESULT_CHARS + MAX_LINES * 16;

async function readStreamedLines(
	chunks: (path: string) => AsyncIterable<string>,
	path: string,
	start: number,
	endIndex: number,
): Promise<{ lines: string[]; totalLines: number; lineTruncated: boolean; fullText?: string }> {
	const shown: string[] = [];
	let lineIndex = 0;
	let totalLines = 0;
	let current = "";
	let currentTruncated = false;
	let collect = lineIndex >= start && lineIndex < endIndex;
	let cut = false;
	let endedWithNewline = false;
	let rawLength = 0;
	let rawComplete = true;
	let rawParts: string[] = [];

	const commit = (): void => {
		if (lineIndex >= start && lineIndex < endIndex) {
			shown.push(currentTruncated ? `${current}…` : current);
			if (currentTruncated) cut = true;
		}
		totalLines++;
		lineIndex++;
		current = "";
		currentTruncated = false;
		collect = lineIndex >= start && lineIndex < endIndex;
	};
	const append = (part: string): void => {
		if (part.length === 0) return;
		endedWithNewline = false;
		if (currentTruncated) return;
		const room = MAX_LINE_CHARS - current.length;
		if (part.length <= room) {
			current += part;
		} else {
			current += part.slice(0, room);
			currentTruncated = true;
		}
	};

	for await (const chunk of chunks(path)) {
		if (!chunk) continue;
		if (rawComplete) {
			if (rawLength + chunk.length <= RAW_ACCUM_CAP) {
				rawParts.push(chunk);
				rawLength += chunk.length;
			} else {
				rawComplete = false;
				rawParts = [];
				rawLength = 0;
			}
		}
		let pos = 0;
		while (pos < chunk.length) {
			if (!collect) {
				const newline = chunk.indexOf("\n", pos);
				if (newline === -1) {
					if (chunk.length > pos) endedWithNewline = false;
					break;
				}
				commit();
				endedWithNewline = true;
				pos = newline + 1;
			} else {
				const newline = chunk.indexOf("\n", pos);
				const end = newline === -1 ? chunk.length : newline;
				if (end > pos) append(chunk.slice(pos, end));
				if (newline === -1) break;
				commit();
				endedWithNewline = true;
				pos = newline + 1;
			}
		}
	}
	if (!endedWithNewline) commit();
	return {
		lines: shown,
		totalLines,
		lineTruncated: cut,
		fullText: rawComplete ? rawParts.join("") : undefined,
	};
}

// Long-form design notes: docs/dev/tools.md
/** Which failure a Read hit, said in the terms the model can act on. */
function describeReadFailure(path: string, error: unknown): string {
	// Read keeps its own wording: "File does not exist" and "Use LS" are the
	// sentences its callers' tests pin, and a path passed to Read is a statement
	// that a file was expected. The classification itself is shared.
	if (isMissingPathError(error)) return `File does not exist: ${path}`;
	if (errorCode(error) === "EISDIR") {
		return `Path is a directory, not a file: ${path}. Use LS to list its contents.`;
	}
	if (isPermissionError(error)) return `File exists but cannot be read (permission denied): ${path}`;
	const code = errorCode(error);
	// EMFILE, EBUSY and the like say nothing about whether the file exists — so
	// this branch claims nothing beyond not being readable right now.
	return `Could not read ${path}${code ? ` (${code})` : ""}`;
}
