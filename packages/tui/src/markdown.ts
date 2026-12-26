/**
 * The subset of Markdown a terminal transcript can usefully show.
 *
 * Parsing is split from rendering so the hard part — inline marks, which nest
 * and can be left unterminated by a truncated stream — is plain data that can be
 * tested without a renderer. Anything unrecognized stays verbatim: a transcript
 * that silently eats characters is worse than one that shows a stray asterisk.
 */

/** A run of text carrying the marks that apply to it. */
export interface InlineSpan {
	text: string;
	bold?: boolean;
	italic?: boolean;
	code?: boolean;
	strike?: boolean;
	/** Set when the span came from `[label](href)`. */
	href?: string;
}

export type Block =
	| { kind: "paragraph"; spans: InlineSpan[] }
	| { kind: "heading"; level: number; spans: InlineSpan[] }
	| { kind: "listItem"; marker: string; indent: number; spans: InlineSpan[] }
	| { kind: "quote"; spans: InlineSpan[] }
	| { kind: "code"; language: string; lines: string[] }
	| { kind: "table"; headers: InlineSpan[][]; align: ColumnAlign[]; rows: InlineSpan[][][] }
	| { kind: "rule" }
	| { kind: "blank" };

/** Column alignment, from the `:---`/`:---:`/`---:` delimiter row. */
export type ColumnAlign = "left" | "center" | "right";

/**
 * The inline patterns, anchored at a position rather than at a sliced string.
 *
 * The two forms accept the same language — the corpus in the tests is the same
 * lines through both — and differ only in what a *failed* attempt costs. Anchored
 * with `^` against `text.slice(i)`, a pattern that does not hold at `i` costs the
 * rest of the line anyway, at every position: one 26KB paragraph with no newline
 * in it, which is exactly what a model emits, took 3.8 seconds to parse. Sticky
 * is a single attempt at `lastIndex` — 2.5ms for the same text. The slice is not
 * the cost; it is a view over the original, not a copy.
 */
/** Inline code spans a backtick run of the same length, so `` `a` `` nests. */
const CODE_RE = /(`+)([\s\S]*?)\1/y;
const LINK_RE = /\[([^\]]*)\]\(([^)\s]*)\)/y;
const STRIKE_RE = /~~([\s\S]+?)~~/y;
/** Bold and single-character emphasis: `\1` closes what group 1 opened. */
const BOLD_RE = /(\*\*|__)(?=\S)([\s\S]+?)(?<=\S)\1/y;
const ITALIC_RE = /(\*|_)(?=\S)([\s\S]+?)(?<=\S)\1/y;

/** Run a sticky pattern at `index`, leaving no state behind for the next call. */
function matchAt(re: RegExp, text: string, index: number): RegExpExecArray | null {
	re.lastIndex = index;
	return re.exec(text);
}

/**
 * Inline marks, left to right. Code is matched first because its contents are
 * literal — `` `**not bold**` `` must survive as written.
 */
export function parseInline(text: string): InlineSpan[] {
	const spans: InlineSpan[] = [];
	let buffer = "";

	const flush = () => {
		if (buffer) spans.push({ text: buffer });
		buffer = "";
	};
	/** Marks apply to the whole nested parse, so `**a _b_**` keeps both. */
	const nested = (inner: string, mark: Partial<InlineSpan>) => {
		flush();
		for (const span of parseInline(inner)) spans.push({ ...span, ...mark });
	};

	let i = 0;
	while (i < text.length) {
		const char = text[i];

		// Escapes: a backslash makes the next character literal.
		if (char === "\\" && i + 1 < text.length) {
			buffer += text[i + 1];
			i += 2;
			continue;
		}

		const code = matchAt(CODE_RE, text, i);
		if (code) {
			flush();
			// A single leading and trailing space is padding, per CommonMark, so
			// `` ` `` can be written as `` ` ` ``.
			spans.push({ text: code[2].replace(/^ (.*) $/, "$1"), code: true });
			i += code[0].length;
			continue;
		}

		const link = matchAt(LINK_RE, text, i);
		if (link) {
			flush();
			const label = link[1] || link[2];
			for (const span of parseInline(label)) spans.push({ ...span, href: link[2] });
			i += link[0].length;
			continue;
		}

		const strike = matchAt(STRIKE_RE, text, i);
		if (strike) {
			nested(strike[1], { strike: true });
			i += strike[0].length;
			continue;
		}

		const bold = matchAt(BOLD_RE, text, i);
		if (bold) {
			nested(bold[2], { bold: true });
			i += bold[0].length;
			continue;
		}

		// Single-character emphasis. The lookarounds keep `a * b` and snake_case
		// identifiers from being read as marks; a `_` opening mid-word is one of
		// those identifiers, which is the one check the pattern cannot make.
		const italic = matchAt(ITALIC_RE, text, i);
		if (italic && !(italic[1] === "_" && i > 0 && /\w/.test(text[i - 1]))) {
			nested(italic[2], { italic: true });
			i += italic[0].length;
			continue;
		}

		buffer += char;
		i += 1;
	}
	flush();
	return spans;
}

/**
 * Split a table row into cells. Escaped pipes stay literal, and pipes inside
 * inline code are not separators — `| a | `b|c` |` is two cells, not three.
 * Leading and trailing pipes are optional, per GFM.
 */
export function splitTableRow(line: string): string[] {
	const cells: string[] = [];
	let cell = "";
	let backticks = 0;
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (char === "\\" && i + 1 < line.length) {
			cell += char + line[i + 1];
			i++;
			continue;
		}
		if (char === "`") {
			// Count the run so a closing run of equal length can be matched.
			let run = 0;
			while (line[i + run] === "`") run++;
			if (backticks === 0) backticks = run;
			else if (backticks === run) backticks = 0;
			cell += "`".repeat(run);
			i += run - 1;
			continue;
		}
		if (char === "|" && backticks === 0) {
			cells.push(cell);
			cell = "";
			continue;
		}
		cell += char;
	}
	cells.push(cell);
	// A leading or trailing pipe produces an empty edge cell; drop those, but
	// keep genuinely empty interior cells.
	if (cells.length > 1 && cells[0].trim() === "" && line.trimStart().startsWith("|")) cells.shift();
	if (cells.length > 1 && cells[cells.length - 1].trim() === "" && line.trimEnd().endsWith("|")) cells.pop();
	return cells.map((c) => c.trim());
}

/**
 * Parse the delimiter row that makes the line above it a header. Returns null
 * when the line is not one, which is what distinguishes a table from an
 * ordinary paragraph that happens to contain pipes.
 */
export function parseTableDelimiter(line: string): ColumnAlign[] | null {
	if (!line.includes("-") || !line.includes("|")) return null;
	const cells = splitTableRow(line);
	const align: ColumnAlign[] = [];
	for (const cell of cells) {
		const match = /^(:?)-+(:?)$/.exec(cell);
		if (!match) return null;
		align.push(match[1] && match[2] ? "center" : match[2] ? "right" : "left");
	}
	return align.length > 0 ? align : null;
}

/**
 * Split text into blocks. Fenced code wins over everything inside it, and an
 * unterminated fence still yields its lines — the streaming case, where the
 * closing fence has not arrived yet.
 */
export function parseBlocks(text: string): Block[] {
	const out: Block[] = [];
	const lines = text.split("\n");
	let fence: { marker: string; language: string; lines: string[] } | null = null;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const fenceMatch = /^\s*(`{3,}|~{3,})\s*(\S*)/.exec(line);
		if (fence) {
			// Only a fence of the same character closes the block.
			if (fenceMatch && fenceMatch[1][0] === fence.marker[0] && fenceMatch[1].length >= fence.marker.length) {
				out.push({ kind: "code", language: fence.language, lines: fence.lines });
				fence = null;
			} else {
				fence.lines.push(line);
			}
			continue;
		}
		if (fenceMatch) {
			fence = { marker: fenceMatch[1], language: fenceMatch[2], lines: [] };
			continue;
		}

		if (!line.trim()) {
			out.push({ kind: "blank" });
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			out.push({ kind: "rule" });
			continue;
		}

		// A table is only a table once the delimiter row confirms it, so a lone
		// line containing pipes stays a paragraph.
		if (line.includes("|")) {
			const align = parseTableDelimiter(lines[index + 1] ?? "");
			if (align) {
				const headers = splitTableRow(line).map((cell) => parseInline(cell));
				const rows: InlineSpan[][][] = [];
				let cursor = index + 2;
				while (cursor < lines.length && lines[cursor].includes("|") && lines[cursor].trim()) {
					rows.push(splitTableRow(lines[cursor]).map((cell) => parseInline(cell)));
					cursor++;
				}
				out.push({ kind: "table", headers, align, rows });
				index = cursor - 1;
				continue;
			}
		}

		const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			out.push({ kind: "heading", level: heading[1].length, spans: parseInline(heading[2].trim()) });
			continue;
		}

		const quote = /^\s*>\s?(.*)$/.exec(line);
		if (quote) {
			out.push({ kind: "quote", spans: parseInline(quote[1]) });
			continue;
		}

		const bullet = /^(\s*)([-*+])\s+(.*)$/.exec(line);
		if (bullet) {
			out.push({
				kind: "listItem",
				marker: "•",
				indent: Math.floor(bullet[1].length / 2),
				spans: parseInline(bullet[3]),
			});
			continue;
		}

		const ordered = /^(\s*)(\d{1,9})[.)]\s+(.*)$/.exec(line);
		if (ordered) {
			out.push({
				kind: "listItem",
				marker: `${ordered[2]}.`,
				indent: Math.floor(ordered[1].length / 2),
				spans: parseInline(ordered[3]),
			});
			continue;
		}

		out.push({ kind: "paragraph", spans: parseInline(line) });
	}

	// A fence still open at the end of the text: render what arrived.
	if (fence) out.push({ kind: "code", language: fence.language, lines: fence.lines });
	return out;
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})\s*(\S*)/;

/**
 * Incremental block parser for streaming text.
 *
 * Completed blocks are frozen at blank lines outside a code fence — a line
 * boundary where parseBlocks carries no state into the next line (fences are
 * closed, tables end at a blank line). Each update therefore reparses only the
 * still-changing tail, unless the caller's window moved and no longer starts
 * with the previous text, in which case it falls back to a full parse.
 */
export class IncrementalBlockParser {
	#text = "";
	#safeLineCount = 0;
	#prefixBlocks: Block[] = [];
	#blocks: Block[] = [];

	reset(): void {
		this.#text = "";
		this.#safeLineCount = 0;
		this.#prefixBlocks = [];
		this.#blocks = [];
	}

	update(text: string): Block[] {
		if (text === "") {
			this.reset();
			return [];
		}
		if (text === this.#text) return this.#blocks;
		if (!this.#text || !text.startsWith(this.#text)) {
			this.#safeLineCount = 0;
			this.#prefixBlocks = [];
		}
		this.#text = text;
		const lines = text.split("\n");
		const pending = lines.slice(this.#safeLineCount);
		// Find the last blank line outside an open fence, excluding the final
		// line: appending to the text replaces that line, so a trailing empty
		// line is not yet stable even when it looks blank.
		let fence: { marker: string; length: number } | null = null;
		let safeAdditional = 0;
		for (let i = 0; i < pending.length; i++) {
			const line = pending[i] ?? "";
			const fenceMatch = FENCE_OPEN_RE.exec(line);
			if (fence) {
				if (fenceMatch && fenceMatch[1]?.[0] === fence.marker && (fenceMatch[1]?.length ?? 0) >= fence.length) {
					fence = null;
				}
			} else if (fenceMatch) {
				const marker = fenceMatch[1]?.[0] ?? "`";
				fence = { marker, length: fenceMatch[1]?.length ?? 3 };
			}
			if (i < pending.length - 1 && fence === null && line.trim() === "") safeAdditional = i + 1;
		}
		if (safeAdditional > 0) {
			this.#prefixBlocks.push(...parseBlocks(pending.slice(0, safeAdditional).join("\n")));
			this.#safeLineCount += safeAdditional;
		}
		const suffixLines = lines.slice(this.#safeLineCount);
		const suffixBlocks = suffixLines.length > 0 ? parseBlocks(suffixLines.join("\n")) : [];
		this.#blocks = this.#prefixBlocks.length > 0 ? [...this.#prefixBlocks, ...suffixBlocks] : suffixBlocks;
		return this.#blocks;
	}
}
