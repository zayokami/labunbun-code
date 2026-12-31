import { Box, Static, Text } from "ink";
import { memo, type ReactNode, useMemo, useRef } from "react";
import { formatElapsed } from "../elapsed.ts";
import { formatTokens } from "../format.ts";
import type { HelpPanelData } from "../help-panel.ts";
import { type CodeToken, highlightCode } from "../highlight.ts";
import { LIVE_OUTPUT_LINES, LIVE_PREVIEW_MAX, liveOutputLines, livePreviewTargets } from "../live-output.ts";
import { type Block, type ColumnAlign, IncrementalBlockParser, type InlineSpan, parseBlocks } from "../markdown.ts";
import type { DiffLineKind, PermissionDiff } from "../permission-diff.ts";
import { displayWidth } from "../render/width.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle, dotGlyph, resultIndent, resultLead } from "../terminal-glyphs.ts";
import { useTerminalSize } from "../terminal-size.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { agentTagColor, type Theme, useTheme } from "../theme.ts";
import { type CacheChannels, RESULT_TEXT_CAP, type UiEntry } from "../ui-state.ts";
import { HelpView } from "./HelpView.tsx";

// biome-ignore format: keep the regex on one line so the ignore comment below stays attached
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching raw C0/C1 control bytes is the point
const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x1b\x9b][[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping raw C0/C1 control bytes is the point
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Strip ANSI escape sequences and other control characters before handing
 * text to Ink's <Text>. Tool output and model text are untrusted — without
 * this, an adversarial file/command/response can inject cursor moves, screen
 * clears, or color resets that corrupt the rendered transcript.
 */
export function stripAnsi(text: string): string {
	return text.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHARS_RE, "");
}

function UserMessageView({ text, steered = false }: { text: string; steered?: boolean }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	return (
		<Box marginBottom={1}>
			<Text>
				{/* A message sent into a running turn went in at a different point in
				    the conversation than the one it appears after; the marker is what
				    makes that legible when reading the transcript back. */}
				<Text {...resolveTextStyle("body", "accent", theme, terminal)}>{steered ? "≫ " : "> "}</Text>
				<Text {...resolveTextStyle("body", "user", theme, terminal)}>{stripAnsi(text)}</Text>
			</Text>
		</Box>
	);
}

/**
 * One line under the answer: what the provider served from cache for this turn.
 *
 * The share is the number that moves — a session "getting faster" is really a
 * rising read share on a shrinking full-price remainder — and the prompt size
 * beside it is what the share is a share of, so a 100% line on a tiny prompt
 * cannot be mistaken for a large win. The read and written counts are left to
 * `/cost` and the watch panel: a tool-heavy turn leaves one of these lines
 * under every narration segment, and repeating three counts that already have
 * a report made the transcript the noisiest place to read them.
 */
function cacheFooter(cache: CacheChannels): string {
	const share = Math.round((cache.read / cache.prompt) * 100);
	return `cache ${share}% of ${formatTokens(cache.prompt)}`;
}

function AssistantMessageView({
	text,
	incomplete,
	cache,
}: {
	text: string;
	incomplete?: boolean;
	cache?: CacheChannels;
}) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	return (
		<Box marginBottom={1} flexDirection="row">
			{/* The dot anchors the assistant's side of the transcript, the way a
			    tool call's does: one speaker, one shape. The body hangs under it
			    so a wrapped paragraph and the code box below it share an edge. */}
			<Box width={2} flexShrink={0}>
				<Text color={theme.textMuted}>{dotGlyph(terminal)}</Text>
			</Box>
			<Box flexDirection="column" flexGrow={1}>
				{renderMarkdownLite(stripAnsi(text), theme, terminal.unicodeGlyphs)}
				{/* The text above is what had arrived when the stream stopped; without
				    this line it reads as a finished answer that happens to be short. */}
				{incomplete ? (
					<Text {...resolveTextStyle("body", "warning", theme, terminal)}>
						{theme.marks.warning} (response ended early; output is partial)
					</Text>
				) : null}
				{cache ? <Text {...resolveTextStyle("hint", "default", theme, terminal)}>{cacheFooter(cache)}</Text> : null}
			</Box>
		</Box>
	);
}

function ThinkingView({
	entry,
	showThinking,
}: {
	entry: Extract<UiEntry, { kind: "thinking" }>;
	showThinking?: boolean;
}) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const took = entry.durationMs === undefined ? "" : ` for ${formatElapsed(entry.durationMs)}`;
	return (
		<Box marginBottom={1} flexDirection="column">
			<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>
				{terminal.unicodeGlyphs ? (showThinking ? "▾ " : "▸ ") : showThinking ? "v " : "> "}Thought{took}
			</Text>
			{showThinking ? (
				<Box marginLeft={2}>
					<Text color={theme.thinking}>{stripAnsi(entry.text)}</Text>
				</Box>
			) : null}
		</Box>
	);
}

/**
 * Render the parsed blocks. Code keeps its box; everything else maps marks onto
 * Ink's text attributes, falling back to color where the terminal has no
 * equivalent (inline code, links).
 *
 * Exported so the streaming preview renders identically to the sealed
 * transcript — the alternative is markdown appearing only once a response
 * finishes, which is what a reader notices first.
 */
function renderBlock(block: Block, theme: Theme, key: string, unicodeGlyphs = true): ReactNode {
	switch (block.kind) {
		case "code":
			return (
				<Box
					key={key}
					flexDirection="column"
					borderStyle={boxBorderStyle({ unicodeGlyphs })}
					borderColor={theme.codeBorder}
					paddingX={1}
				>
					{highlightCode(block.lines, block.language).map((tokens, j) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: code lines are positional and never reordered
						<Text key={j} color={theme.codeText}>
							{tokens.length === 0 ? " " : renderCodeTokens(tokens, theme)}
						</Text>
					))}
				</Box>
			);
		case "table":
			return <TableView key={key} block={block} theme={theme} unicodeGlyphs={unicodeGlyphs} />;
		case "heading":
			return (
				<Text key={key} {...resolveTextStyle("section", "accent", theme)}>
					{renderSpans(block.spans, theme)}
				</Text>
			);
		case "listItem":
			return (
				<Text key={key} {...resolveTextStyle("body", "default", theme)}>
					{"  ".repeat(block.indent)}
					<Text {...resolveTextStyle("body", "accent", theme)}>{block.marker}</Text> {renderSpans(block.spans, theme)}
				</Text>
			);
		case "quote":
			return (
				<Text key={key} {...resolveTextStyle("secondary", "default", theme)}>
					{"│ "}
					{renderSpans(block.spans, theme)}
				</Text>
			);
		case "rule":
			return (
				<Text key={key} color={theme.border}>
					{(unicodeGlyphs ? "─" : "-").repeat(40)}
				</Text>
			);
		case "blank":
			return <Text key={key}> </Text>;
		default:
			return (
				<Text key={key} color={theme.text}>
					{renderSpans(block.spans, theme)}
				</Text>
			);
	}
}

export function renderMarkdownLite(text: string, theme: Theme, unicodeGlyphs = true) {
	return parseBlocks(text).map((block, i) => renderBlock(block, theme, `b-${i}`, unicodeGlyphs));
}

/** Estimated rows one block takes at `width` columns. */
function blockRows(block: Block, width: number): number {
	switch (block.kind) {
		case "code": {
			const inner = Math.max(8, width - 4);
			const lines = block.lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(displayWidth(line) / inner)), 0);
			return lines + 2;
		}
		case "table":
			return block.rows.length + 2;
		case "blank":
		case "rule":
			return 1;
		case "heading":
		case "paragraph":
		case "quote":
		case "listItem": {
			const text = block.spans.map((span) => span.text).join("");
			return Math.max(1, Math.ceil(displayWidth(text) / Math.max(8, width)));
		}
	}
}

/** The tail of a span run that still fits in `maxWidth` columns. */
function tailSpans(spans: InlineSpan[], maxWidth: number): InlineSpan[] {
	let remaining = Math.max(0, maxWidth);
	const kept: InlineSpan[] = [];
	for (let i = spans.length - 1; i >= 0 && remaining > 0; i--) {
		const span = spans[i];
		if (!span) continue;
		const width = displayWidth(span.text);
		if (width <= remaining) {
			kept.unshift(span);
			remaining -= width;
			continue;
		}
		const chars = [...span.text];
		let used = 0;
		let start = chars.length;
		for (let j = chars.length - 1; j >= 0; j--) {
			const char = chars[j] ?? "";
			const w = displayWidth(char);
			if (used + w > remaining) break;
			used += w;
			start = j;
		}
		kept.unshift({ ...span, text: chars.slice(start).join("") });
		remaining = 0;
	}
	return kept;
}

/** Keep only the blocks that fit in `maxRows`, trimming the newest block if needed. */
function tailBlocksForViewport(blocks: Block[], columns: number, maxRows: number): Block[] {
	const width = Math.max(8, columns - 4);
	const out: Block[] = [];
	let used = 0;
	for (let i = blocks.length - 1; i >= 0; i--) {
		const block = blocks[i];
		if (!block) continue;
		const rows = blockRows(block, width);
		const remaining = maxRows - used;
		if (rows <= remaining) {
			out.unshift(block);
			used += rows;
			continue;
		}
		if (out.length === 0) {
			if (block.kind === "code") {
				const inner = Math.max(8, width - 4);
				let usedRows = 2;
				const lines: string[] = [];
				for (let j = block.lines.length - 1; j >= 0 && usedRows < remaining; j--) {
					const line = block.lines[j] ?? "";
					const rows = Math.max(1, Math.ceil(displayWidth(line) / inner));
					if (usedRows + rows > remaining) break;
					lines.unshift(line);
					usedRows += rows;
				}
				if (lines.length > 0) out.unshift({ ...block, lines });
			} else if (block.kind === "table") {
				const keep = Math.max(0, remaining - 2);
				if (keep > 0) out.unshift({ ...block, rows: block.rows.slice(-keep) });
			} else if (
				block.kind === "heading" ||
				block.kind === "paragraph" ||
				block.kind === "quote" ||
				block.kind === "listItem"
			) {
				const spans = tailSpans(block.spans, remaining * width);
				if (spans.length > 0) out.unshift({ ...block, spans });
			}
		}
		break;
	}
	return out;
}

/** Marks onto Ink text attributes. Inline code and links get a color instead. */
function renderSpans(spans: InlineSpan[], theme: Theme) {
	return spans.map((span, i) => (
		<Text
			// biome-ignore lint/suspicious/noArrayIndexKey: spans are positional within one line
			key={i}
			bold={span.bold}
			italic={span.italic}
			strikethrough={span.strike}
			color={span.code ? theme.codeText : span.href ? theme.link : undefined}
			underline={span.href !== undefined}
		>
			{span.text}
		</Text>
	));
}

/** Syntax token kinds onto theme colors. `plain` inherits the code body color. */
function renderCodeTokens(tokens: CodeToken[], theme: Theme) {
	return tokens.map((token, i) => (
		<Text
			// biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional within one line
			key={i}
			color={token.kind === "plain" ? undefined : theme.syntax[token.kind]}
		>
			{token.text}
		</Text>
	));
}

/** Printable width of a cell, for padding columns to a common width. */
function cellWidth(spans: InlineSpan[]): number {
	return spans.reduce((sum, span) => sum + span.text.length, 0);
}

function pad(text: string, width: number, align: ColumnAlign): { before: string; after: string } {
	const slack = Math.max(0, width - text.length);
	if (align === "right") return { before: " ".repeat(slack), after: "" };
	if (align === "center") {
		const left = Math.floor(slack / 2);
		return { before: " ".repeat(left), after: " ".repeat(slack - left) };
	}
	return { before: "", after: " ".repeat(slack) };
}

/**
 * A table, laid out as aligned columns with a rule under the header.
 *
 * Column widths are computed from the content rather than fixed, and ragged
 * rows are tolerated — a model that emits four headers and a three-cell row is
 * common enough that dropping the row would lose real content.
 */
function TableView({
	block,
	theme,
	unicodeGlyphs = true,
}: {
	block: Extract<Block, { kind: "table" }>;
	theme: Theme;
	unicodeGlyphs?: boolean;
}) {
	let columns = Math.max(block.headers.length, 1);
	for (const row of block.rows) columns = Math.max(columns, row.length);
	const widths = Array.from({ length: columns }, (_, c) => {
		let width = Math.max(cellWidth(block.headers[c] ?? []), 1);
		for (const row of block.rows) width = Math.max(width, cellWidth(row[c] ?? []));
		return width;
	});
	const align = (c: number): ColumnAlign => block.align[c] ?? "left";
	const separator = ` ${theme.marks.tableColumn} `;

	return (
		<Box flexDirection="column">
			<Text>
				{widths.map((width, c) => {
					const spans = block.headers[c] ?? [];
					const { before, after } = pad(spans.map((s) => s.text).join(""), width, align(c));
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
						<Text key={c}>
							{c > 0 && <Text color={theme.tableBorder}>{separator}</Text>}
							{before}
							<Text color={theme.tableHeader} bold>
								{renderSpans(spans, theme)}
							</Text>
							{after}
						</Text>
					);
				})}
			</Text>
			<Text color={theme.tableBorder}>
				{widths.map((width, c) => `${c > 0 ? separator : ""}${(unicodeGlyphs ? "─" : "-").repeat(width)}`).join("")}
			</Text>
			{block.rows.map((row, r) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional and never reordered
				<Text key={r} color={theme.text}>
					{widths.map((width, c) => {
						const spans = row[c] ?? [];
						const { before, after } = pad(spans.map((s) => s.text).join(""), width, align(c));
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
							<Text key={c}>
								{c > 0 && <Text color={theme.tableBorder}>{separator}</Text>}
								{before}
								{renderSpans(spans, theme)}
								{after}
							</Text>
						);
					})}
				</Text>
			))}
		</Box>
	);
}

/**
 * A tool call as one flat group: the dot and the call on the first line, the
 * output hanging under the lead below it. No box — the dot's color carries the
 * state, and a border around every call would charge two columns of chrome on
 * rows that are mostly one line long.
 */
function diffLineColor(kind: DiffLineKind, theme: Theme): string {
	if (kind === "added") return theme.diffAdded;
	if (kind === "removed") return theme.diffRemoved;
	if (kind === "header") return theme.diffHeader;
	return theme.toolOutput;
}

function diffLinePrefix(kind: DiffLineKind): string {
	if (kind === "added") return "+";
	if (kind === "removed") return "-";
	if (kind === "context") return " ";
	return "";
}

/** A change shown inline under an Edit/Write call in the timeline. */
function InlineDiff({ diff }: { diff: PermissionDiff }) {
	const theme = useTheme();
	return (
		<Box flexDirection="column" marginLeft={2}>
			{diff.lines.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: diff lines are positional and never reordered
				<Text key={`diff-${i}`} color={diffLineColor(line.kind, theme)}>
					{diffLinePrefix(line.kind)}
					{line.segments
						? line.segments.map((segment, s) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: segments are positional within one line
								<Text key={`segment-${s}`} bold={segment.changed}>
									{segment.text}
								</Text>
							))
						: line.text}
				</Text>
			))}
			{diff.notice ? <Text {...resolveTextStyle("hint", "default", theme)}>{diff.notice}</Text> : null}
		</Box>
	);
}

function ToolUseView({
	entry,
	full,
	liveText,
}: {
	entry: Extract<UiEntry, { kind: "toolUse" }>;
	full?: boolean;
	/** Output the tool has streamed so far, if the caller tracks it. */
	liveText?: string;
}) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	// The entry keeps no status field: a result landing *is* the state change, so
	// "still running" and "no result yet" are the same fact. An interrupted
	// result is a third state: `isError` is true because the wire pairing needs
	// it, but the call did not fail — it was stopped, and the row says so.
	const state =
		entry.resultText === undefined ? "running" : entry.interrupted ? "interrupted" : entry.isError ? "error" : "done";
	const showDiff = entry.diff !== undefined && !entry.isError && !entry.interrupted;
	return (
		<Box marginBottom={1} flexDirection="column">
			<Text>
				<Text
					// The running dot borrows the tool name's own color, dimmed, so the
					// row reads as one call waking up; done and error keep the state
					// colors, and the dim is the second, color-independent channel.
					color={
						state === "running"
							? theme.toolName
							: state === "interrupted"
								? theme.warning
								: state === "error"
									? theme.error
									: theme.success
					}
					dimColor={state === "running"}
				>
					{dotGlyph(terminal)}{" "}
				</Text>
				<Text {...resolveTextStyle("body", "tool", theme, terminal)}>{entry.toolName}</Text>
				{entry.inputPreview ? (
					<Text {...resolveTextStyle("body", "args", theme, terminal)}>({entry.inputPreview})</Text>
				) : null}
			</Text>
			{showDiff && entry.diff ? (
				<InlineDiff diff={entry.diff} />
			) : entry.resultText !== undefined ? (
				<ResultLines
					text={entry.resultText}
					isError={entry.isError}
					interrupted={entry.interrupted}
					full={full}
					totalChars={entry.resultTotalChars}
					truncated={entry.resultTruncated}
				/>
			) : liveText ? (
				<LiveOutputLines text={liveText} />
			) : null}
		</Box>
	);
}

/**
 * The tail of a running command's output, hung under its call row the way a
 * finished result is.
 *
 * Bounded to a handful of lines on purpose: this sits above the prompt, and a
 * command printing megabytes must not push the conversation off the screen. The
 * full output is still there when it finishes — the result replaces this.
 */
function LiveOutputLines({ text }: { text: string }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const lines = liveOutputLines(stripAnsi(text), LIVE_OUTPUT_LINES);
	if (lines.length === 0) return null;
	// A diff streamed by a command that is still running is as readable as one
	// that has finished: the markers are on the screen the moment they arrive,
	// and waiting for the result to recolor them would show the changed lines in
	// the preview and in the prose of the same call in two different palettes.
	const diff = looksLikeDiff(lines);
	return (
		<Box flexDirection="column">
			{lines.map((line, i) => {
				const lineKey = `${i}\u0000${line}`;
				return (
					<Text
						key={lineKey}
						{...(diff
							? { color: resultLineColor(line, false, true, theme), bold: false, dimColor: false, inverse: false }
							: resolveTextStyle("secondary", "default", theme, terminal))}
					>
						{i === 0 ? resultLead(terminal) : resultIndent(terminal)}
						{line}
					</Text>
				);
			})}
		</Box>
	);
}

/**
 * Whether a block of output reads as a unified diff.
 *
 * A `@@` hunk header is a claim on its own — nothing else opens a line with it
 * — so one line is enough. A `+`/`-` line is not: a lone dash is a bullet, an
 * aside or a range in prose far more often than it is a removed line, so the
 * marker has to repeat on at least two lines sharing the prefix before the
 * block is drawn in the diff palette. The old test was stricter in the wrong
 * direction — it wanted a marker followed by a space, which is not what a diff
 * looks like, and a top-level `+const x` went uncolored because of it.
 */
export function looksLikeDiff(lines: readonly string[]): boolean {
	let plus = 0;
	let minus = 0;
	for (const line of lines) {
		if (line.startsWith("@@")) return true;
		if (line.startsWith("+")) plus++;
		else if (line.startsWith("-")) minus++;
	}
	return plus >= 2 || minus >= 2;
}

/**
 * The color one line of a tool result is drawn in — the single decision both
 * the finished result and the running preview ask.
 *
 * An error keeps every line its own shade, markers included: a `git diff` that
 * failed still prints `+` lines, and a green line inside a result the caller
 * already flagged as failed would contradict the flag. The base is
 * `toolOutput`; the two callers that want a quieter base (the live preview's
 * `textMuted`) narrow around the same function rather than restating the
 * marker rules.
 */
export function resultLineColor(line: string, isError: boolean | undefined, diff: boolean, theme: Theme): string {
	if (isError) return theme.error;
	if (!diff) return theme.toolOutput;
	if (line.startsWith("+")) return theme.diffAdded;
	if (line.startsWith("-")) return theme.diffRemoved;
	if (line.startsWith("@@")) return theme.diffHeader;
	return theme.toolOutput;
}

/**
 * Render result lines; unified-diff markers (+/-/@@) get diff coloring. The
 * live view truncates hard — layout matters more than completeness while the
 * transcript scrolls — and transcript mode passes `full` to lift that cap
 * (still bounded by what the reducer stored).
 *
 * The first line opens with the lead and the rest keep the indent under it, so
 * a multi-line result reads as one group hanging from its call rather than as
 * rows that happen to follow it.
 */
/** Output characters the compact view shows before deferring to Ctrl+O. */
const RESULT_PREVIEW_CHARS = 400;

/** A count as prose: 16000 is read as a number only with its separators. */
function formatChars(n: number): string {
	return n.toLocaleString("en-US");
}

function ResultLines({
	text,
	isError,
	interrupted,
	full,
	totalChars,
	truncated,
}: {
	text: string;
	isError?: boolean;
	interrupted?: boolean;
	full?: boolean;
	/** Length before the reducer's cap; `totalChars` of undefined means `text` is all there is. */
	totalChars?: number;
	/** The reducer cut the stored text at `RESULT_TEXT_CAP`. */
	truncated?: boolean;
}) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const sanitized = stripAnsi(text);
	// The number a reader needs is what the tool printed, not what was stored:
	// the reducer's cap is invisible in the string it leaves behind.
	const total = Math.max(totalChars ?? sanitized.length, sanitized.length);
	const visible = full || total <= RESULT_PREVIEW_CHARS ? sanitized : sanitized.slice(0, RESULT_PREVIEW_CHARS);
	const lines = (visible || "(no output)").split("\n");
	const diff = looksLikeDiff(lines);
	const notes: string[] = [];
	if (!full && total > RESULT_PREVIEW_CHARS) {
		const hidden = total - RESULT_PREVIEW_CHARS;
		// Singular for a one-character overrun: "1 more characters" is the kind of
		// sentence that makes the whole note look like a bug.
		notes.push(`… ${formatChars(hidden)} more ${hidden === 1 ? "character" : "characters"} · Ctrl+O for transcript`);
	}
	if (full && truncated) notes.push(`(output capped at ${formatChars(RESULT_TEXT_CAP)} characters)`);
	if (interrupted) notes.push("(interrupted; output is partial)");
	return (
		<Box flexDirection="column">
			{lines.map((line, i) => {
				const color = interrupted ? theme.warning : resultLineColor(line, isError, diff, theme);
				const bold =
					interrupted && !diff
						? resolveTextStyle("body", "warning", theme, terminal).bold
						: isError && !interrupted
							? resolveTextStyle("body", "error", theme, terminal).bold
							: false;
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: capped is a fixed string slice split into immutable, never-reordered lines
					<Text key={i} color={color} bold={bold}>
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
							{i === 0 ? resultLead(terminal) : resultIndent(terminal)}
						</Text>
						{/* The error mark goes behind the lead — `  ⎿  ✗ text` — so it reads as the state of the output, not of the call. */}
						{isError && !interrupted && i === 0 ? `${theme.marks.error} ${line}` : line}
					</Text>
				);
			})}
			{notes.map((note) => (
				<Text
					key={note}
					{...(interrupted
						? resolveTextStyle("body", "warning", theme, terminal)
						: resolveTextStyle("secondary", "default", theme, terminal))}
				>
					{resultIndent(terminal)}
					{interrupted ? `${theme.marks.warning} ` : ""}
					{note}
				</Text>
			))}
		</Box>
	);
}

/**
 * Which entries get a preview of their running tool's output, keyed by entry.
 *
 * Resolved once per list rather than per entry: the cap is a property of the
 * whole screen, so deciding it inside each row would let every row think it was
 * one of the chosen few. Concurrent tools each stream their own output, and
 * without the cap a batch of ten would push the prompt off the bottom.
 */
function previewTexts(entries: UiEntry[], liveOutputs?: Record<string, string>): Record<string, string> {
	if (!liveOutputs) return {};
	const pending = entries.flatMap((e) =>
		e.kind === "toolUse" && e.resultText === undefined ? [{ callId: e.callId, toolName: e.toolName }] : [],
	);
	const texts: Record<string, string> = {};
	for (const target of livePreviewTargets(pending, liveOutputs, LIVE_PREVIEW_MAX)) texts[target.callId] = target.text;
	return texts;
}

/** The preview belonging to one entry — only tools have one. */
function liveTextOf(entry: UiEntry, previews: Record<string, string>): string | undefined {
	return entry.kind === "toolUse" ? previews[entry.callId] : undefined;
}

/**
 * A stable React key per entry.
 *
 * Entries are immutable and append-only, and a tool result replaces its entry
 * with a new object — so object identity is exactly the "did this row change"
 * question a key answers. The index used to stand in for it, which React warns
 * about and which goes wrong the moment a list is ever reordered.
 */
const entryKeys = new WeakMap<UiEntry, number>();
let entryKeySeq = 0;
function keyFor(entry: UiEntry): string {
	let key = entryKeys.get(entry);
	if (key === undefined) {
		key = ++entryKeySeq;
		entryKeys.set(entry, key);
	}
	return `entry-${key}`;
}

export function MessageList({
	entries,
	full,
	liveOutputs,
	showThinking,
}: {
	entries: UiEntry[];
	full?: boolean;
	/** Output streamed by tools that are still running, keyed by call id. */
	liveOutputs?: Record<string, string>;
	/** Show the full text of thinking entries instead of the collapsed summary. */
	showThinking?: boolean;
}) {
	const previews = previewTexts(entries, liveOutputs);
	return (
		<Box flexDirection="column">
			{entries.map((entry, i) => (
				<EntryView
					key={keyFor(entry)}
					entry={entry}
					full={full}
					liveText={liveTextOf(entry, previews)}
					spaced={entry.kind === "info" ? infoRunEnds(entries, i) : true}
					showThinking={showThinking}
				/>
			))}
		</Box>
	);
}

/**
 * An error entry. Carries the theme's error mark and weight as well as its
 * color, so the entry is still identifiable as an error when color is not
 * available — a colorblind reader, a monochrome terminal, piped output.
 */
function ErrorView({ text }: { text: string }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	return (
		<Box marginBottom={1}>
			<Text {...resolveTextStyle("body", "error", theme, terminal)}>
				{theme.marks.error} {stripAnsi(text)}
			</Text>
		</Box>
	);
}

function InfoView({
	text,
	spaced = true,
	help,
	tag,
}: {
	text: string;
	spaced?: boolean;
	help?: HelpPanelData;
	tag?: { label: string; colorIndex: number };
}) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	if (help) return <HelpView data={help} />;
	return (
		<Box marginBottom={spaced ? 1 : 0}>
			<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>
				{tag ? <Text bold color={agentTagColor(theme, tag.colorIndex)}>{`[${tag.label}] `}</Text> : null}
				{text}
			</Text>
		</Box>
	);
}

/**
 * Whether the entry after `index` continues a run of info rows.
 *
 * Startup writes several notices in a row — a skill that failed validation, a
 * controller that is not attached, a catalog refresh — and giving each its own
 * trailing blank line turned four lines of diagnostics into eight and pushed
 * the greeting up. Only the last row of the run keeps the gap, so the block
 * still separates from whatever comes next.
 */
function infoRunEnds(entries: UiEntry[], index: number): boolean {
	const entry = entries[index];
	if (entry?.kind !== "info" || entry.help !== undefined) return false;
	const next = entries[index + 1];
	return next?.kind !== "info" || next.help !== undefined;
}

/**
 * One entry, memoized: entries are immutable once they are in the list, so a
 * frame that does not change this row has nothing here to do. The live rows
 * re-render on every delta and every tool chunk, and without this it re-parsed
 * and re-drew every assistant message in it — the whole tail, in full, tens of
 * times a second, to add one line to the end of it.
 *
 * The result of a tool call replaces its entry rather than mutating it, which is
 * what makes identity a sound "unchanged" test.
 */
export const EntryView = memo(function EntryView({
	entry,
	full,
	liveText,
	spaced = true,
	showThinking,
}: {
	entry: UiEntry;
	full?: boolean;
	liveText?: string;
	/** Keep the gap under this row. False inside a run of one-line notices. */
	spaced?: boolean;
	showThinking?: boolean;
}) {
	switch (entry.kind) {
		case "user":
			return <UserMessageView text={entry.text} steered={entry.steered} />;
		case "assistant":
			return <AssistantMessageView text={entry.text} incomplete={entry.incomplete} cache={entry.cache} />;
		case "thinking":
			return <ThinkingView entry={entry} showThinking={showThinking} />;
		case "toolUse":
			return <ToolUseView entry={entry} full={full} liveText={liveText} />;
		case "error":
			return <ErrorView text={entry.text} />;
		case "info":
			return <InfoView text={entry.text} spaced={spaced} help={entry.help} tag={entry.tag} />;
	}
});

/**
 * How many leading entries can be sealed into ink's Static scrollback.
 *
 * Every entry is immutable once appended except a running toolUse, whose
 * result replaces that one entry object. Sealing everything before the first
 * pending tool is therefore safe, and seals the whole transcript when no tool
 * is running — long completed answers leave the live tree instead of being
 * re-laid out on every later frame.
 */
export function sealCount(entries: UiEntry[]): number {
	const pending = entries.findIndex((entry) => entry.kind === "toolUse" && entry.resultText === undefined);
	return pending === -1 ? entries.length : pending;
}

/**
 * A key that changes with the palette, and only with the palette.
 *
 * `<Static>` prints its children once and then takes them back out of the tree
 * — its index moves to the end — so ink is never asked for those bytes again,
 * and a row already in the scrollback keeps the colors it was printed with.
 * Re-mounting the list is the one thing that makes ink print it again, and
 * that needs a key: one per distinct theme object, issued on first sight.
 * Re-applying the theme that is already on screen is not a change and gets the
 * key it already has — no remount, no second copy of the transcript.
 *
 * The other half of the repaint, emptying the screen these rows print onto,
 * belongs to whoever applies the theme (see `applyTheme`).
 */
const paintKeys = new WeakMap<Theme, number>();
let paintKeySeq = 0;
export function transcriptPaintKey(theme: Theme): number {
	let key = paintKeys.get(theme);
	if (key === undefined) {
		key = ++paintKeySeq;
		paintKeys.set(theme, key);
	}
	return key;
}

/** Virtualized transcript: sealed history via Static + live tail re-rendered. */
export function VirtualMessageList({
	entries,
	liveOutputs,
	paint = 0,
	paintFrom = 0,
	paintClip,
	paintedTheme,
	showThinking,
}: {
	entries: UiEntry[];
	/** Output streamed by tools that are still running, keyed by call id. */
	liveOutputs?: Record<string, string>;
	/** The tail clip for the first reprinted entry, when this paint is a bounded resize repaint. */
	paintClip?: { paint: number; rows: number; fullRows: number };
	/** Show the full text of thinking entries instead of the collapsed summary. */
	showThinking?: boolean;
	/**
	 * Repaint counter. Part of the key for the same reason the theme is: the
	 * sealed rows are re-printed by remounting the list, and a screen someone
	 * wiped with Ctrl+L needs them printed again without the palette changing.
	 */
	paint?: number;
	/**
	 * The entry the repaint starts from (see `UiState.paintFrom`). Read only
	 * with the `paint` it was set with: a resize erases the screenful above the
	 * frame and prints exactly that screenful back, while everything above it
	 * stays where the terminal reflowed it. Zero — the default, and what every
	 * deliberate wipe writes — prints the transcript from the beginning.
	 */
	paintFrom?: number;
	/**
	 * The palette the sealed rows were last printed with, when that is not the
	 * one now in effect — a theme preview in the picker. The remount key
	 * follows this rather than the context, so a preview recolors the live
	 * rows alone and the rows above stay exactly as they were printed until
	 * the choice is committed. Callers that do not track the two apart leave
	 * it out and read the context, like the live rows do.
	 */
	paintedTheme?: Theme;
}) {
	const theme = useTheme();
	// What the sealed rows were printed with: the context value, unless the
	// caller knows the transcript is a commit behind (see `paintedTheme`).
	const printedTheme = paintedTheme ?? theme;
	const sealed = sealCount(entries);
	const head = entries.slice(0, sealed);
	const tail = entries.slice(sealed);
	// A bounded repaint skips the rows the wipe under it never touched. The
	// index is into `entries`, and `head` is its prefix, so the slice is the
	// sealed rows from the first one that has to be printed again.
	const skipped = Math.min(Math.max(0, paintFrom), head.length);
	const printed = skipped === 0 ? head : head.slice(skipped);
	// Only the tail needs previews: a pending tool blocks sealing, so every
	// running tool is on this side of the boundary by construction.
	const previews = previewTexts(tail, liveOutputs);

	return (
		<Box flexDirection="column">
			<Static key={`${transcriptPaintKey(printedTheme)}:${paint}`} items={printed}>
				{(entry, i) => {
					const view = (
						<EntryView
							key={keyFor(entry)}
							entry={entry}
							spaced={entry.kind === "info" ? infoRunEnds(entries, skipped + i) : true}
							showThinking={showThinking}
						/>
					);
					const clip = paintClip?.paint === paint && i === 0 ? paintClip : undefined;
					if (clip === undefined) return view;
					const offset = Math.max(0, clip.fullRows - clip.rows);
					return (
						<Box
							key={`clip-${keyFor(entry)}`}
							height={clip.rows}
							flexShrink={0}
							flexDirection="column"
							overflow="hidden"
						>
							<Box marginTop={-offset} flexShrink={0} flexDirection="column">
								{view}
							</Box>
						</Box>
					);
				}}
			</Static>
			{tail.map((entry, i) => (
				<EntryView
					key={keyFor(entry)}
					entry={entry}
					liveText={liveTextOf(entry, previews)}
					spaced={entry.kind === "info" ? infoRunEnds(entries, sealed + i) : true}
					showThinking={showThinking}
				/>
			))}
		</Box>
	);
}

/**
 * Streaming preview shown while the assistant is responding.
 *
 * Renders through the same markdown path as a sealed entry, so formatting
 * appears as the text arrives instead of snapping into place at the end of the
 * response. The parser tolerates half-arrived marks and unterminated fences,
 * which is what makes this safe to run on every delta.
 */
const STREAM_PREVIEW_MAX_CHARS = 32_000;
const STREAM_PREVIEW_SLIDE_PAD = 4_096;

/**
 * Only the newest part of a long streaming answer can be visible; bound the
 * parse. The window slides only after it grows past the pad, so most deltas
 * append to the text the incremental parser already processed instead of
 * changing the front on every token.
 */
function streamPreviewTail(text: string): string {
	if (text.length <= STREAM_PREVIEW_MAX_CHARS + STREAM_PREVIEW_SLIDE_PAD) return text;
	let start = text.length - (STREAM_PREVIEW_MAX_CHARS + STREAM_PREVIEW_SLIDE_PAD);
	const newline = text.indexOf("\n", start);
	if (newline !== -1 && newline < text.length - 1) start = newline + 1;
	return text.slice(start);
}

export function StreamingPreview({ text }: { text: string; thinking?: string }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const { columns, rows } = useTerminalSize();
	const cacheRef = useRef<{
		theme: Theme;
		entries: Map<string, { signature: string; node: ReactNode }>;
	}>({ theme, entries: new Map() });
	const sanitized = useMemo(() => (text ? stripAnsi(streamPreviewTail(text)) : ""), [text]);
	const parserRef = useRef<IncrementalBlockParser | null>(null);
	const blocks = useMemo(() => {
		if (!sanitized) {
			parserRef.current?.reset();
			return [];
		}
		if (!parserRef.current) parserRef.current = new IncrementalBlockParser();
		return parserRef.current.update(sanitized);
	}, [sanitized]);
	// Only the newest blocks that fit the live area are drawn: the full answer
	// still lives in the transcript entry at turn end, but laying out every
	// block on every delta grew unbounded and crossed Ink's 30 fps budget on a
	// long answer. Earlier blocks remain in the parsed text for the final row.
	const budget = Math.max(4, (rows ?? 24) - 10);
	const visibleBlocks = useMemo(() => tailBlocksForViewport(blocks, columns ?? 80, budget), [blocks, columns, budget]);
	// Each visible block's rendered node is kept with the content it came from:
	// during a stream only the tail block changes, so the rest are reused.
	const rendered = useMemo(() => {
		const cache = cacheRef.current;
		if (cache.theme !== theme) {
			cache.theme = theme;
			cache.entries.clear();
		}
		const next = new Map<string, { signature: string; node: ReactNode }>();
		const nodes = visibleBlocks.map((block, i) => {
			const key = `b-${i}`;
			const signature = `${terminal.unicodeGlyphs ? "u" : "a"}:${JSON.stringify(block)}`;
			const cached = cache.entries.get(key);
			const entry =
				cached && cached.signature === signature
					? cached
					: { signature, node: renderBlock(block, theme, key, terminal.unicodeGlyphs) };
			next.set(key, entry);
			return entry.node;
		});
		cache.entries = next;
		return visibleBlocks.length > 0 ? nodes : null;
	}, [visibleBlocks, theme, terminal.unicodeGlyphs]);
	if (!text) return null;
	return (
		<Box flexDirection="row" marginBottom={1}>
			{/* The same gutter the sealed row gets, so the answer does not jump two
			    columns left the moment the stream ends. */}
			<Box width={2} flexShrink={0}>
				<Text color={theme.textMuted}>{dotGlyph(terminal)}</Text>
			</Box>
			<Box flexDirection="column" flexGrow={1}>
				{rendered ? <Box flexDirection="column">{rendered}</Box> : null}
			</Box>
		</Box>
	);
}

export { Static };
