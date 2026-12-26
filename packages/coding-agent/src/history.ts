/**
 * Prompt history: one global append-only JSONL powering ↑ recall.
 * Entries are tagged with project cwd so recall can be filtered per project.
 */
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface HistoryEntry {
	text: string;
	cwd: string;
	timestamp: number;
}

export function historyFilePath(home = homedir()): string {
	return join(home, ".labunbun", "history.jsonl");
}

export function appendHistory(text: string, cwd: string, home?: string): void {
	const trimmed = text.trim();
	if (!trimmed || trimmed.startsWith("/")) return;
	const path = historyFilePath(home);
	try {
		const entry: HistoryEntry = { text: trimmed, cwd, timestamp: Date.now() };
		const line = `${JSON.stringify(entry)}\n`;
		try {
			// The config directory exists for every prompt after the first; create
			// it only when the append reports it absent.
			appendFileSync(path, line, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			mkdirSync(dirname(path), { recursive: true });
			appendFileSync(path, line, "utf8");
		}
	} catch {
		// best-effort
	}
}

/** The history file as it stands, for a writer that has to merge into it. */
export interface HistoryFile {
	/** Non-empty lines, oldest first, exactly as they are on disk. */
	lines: string[];
	/** The entries those lines define; a line that does not parse defines none. */
	entries: HistoryEntry[];
}

/**
 * Read the history file whole.
 *
 * Lines come back as they were rather than re-serialised: the file is appended
 * to by whatever REPL is running while a migration happens, and a line this
 * build cannot parse is still the user's data — a merge that re-emitted only
 * what it understood would be a way to lose it.
 */
export function readHistoryFile(home?: string): HistoryFile {
	const path = historyFilePath(home);
	const lines: string[] = [];
	const entries: HistoryEntry[] = [];
	try {
		if (!existsSync(path)) return { lines, entries };
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (!line.trim()) continue;
			lines.push(line);
			try {
				const parsed = JSON.parse(line) as HistoryEntry;
				if (typeof parsed?.text === "string" && typeof parsed.cwd === "string") entries.push(parsed);
			} catch {
				// kept as a line; contributes no entry
			}
		}
	} catch {
		return { lines, entries };
	}
	return { lines, entries };
}

const HISTORY_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Most recent entries, newest last. Optionally filter by project cwd.
 *
 * Reads the file backwards in bounded chunks and stops as soon as `limit`
 * matching entries are found, so startup recall does not parse a long-lived
 * history file from the beginning. Chunks are split at newline bytes before
 * decoding, so a multi-byte character straddling a read boundary is never torn.
 */
export function loadHistory(cwd?: string, limit = 100, home?: string): string[] {
	if (limit <= 0) return [];
	const path = historyFilePath(home);
	const out: string[] = [];
	const seen = new Set<string>();
	let fd: number | undefined;
	try {
		const stats = lstatSync(path);
		if (stats.isSymbolicLink() || !stats.isFile() || stats.size === 0) return [];
		let position = Number(stats.size);
		let pendingTail: Buffer | null = null;
		fd = openSync(path, "r");
		while (position > 0 || pendingTail !== null) {
			let data: Buffer;
			if (position > 0) {
				const readSize = Math.min(HISTORY_READ_CHUNK_BYTES, position);
				position -= readSize;
				const buffer = Buffer.allocUnsafe(readSize);
				readSync(fd, buffer, 0, readSize, position);
				data = pendingTail === null ? buffer : Buffer.concat([buffer, pendingTail]);
			} else {
				data = pendingTail ?? Buffer.alloc(0);
			}
			pendingTail = null;
			let end = data.length;
			let done = false;
			while (end > 0) {
				if (data[end - 1] === 0x0a) {
					end--;
					continue;
				}
				const newline = data.lastIndexOf(0x0a, end - 1);
				if (newline === -1) {
					if (position === 0) {
						if (consumeHistoryLine(data.subarray(0, end), cwd, seen, out, limit)) done = true;
					} else {
						pendingTail = Buffer.from(data.subarray(0, end));
					}
					break;
				}
				if (consumeHistoryLine(data.subarray(newline + 1, end), cwd, seen, out, limit)) {
					done = true;
					break;
				}
				end = newline;
			}
			if (done) break;
		}
	} catch {
		return [];
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best effort on close.
			}
		}
	}
	return out.reverse();
}

/** Parse one line from the tail side; true when the requested limit is reached. */
function consumeHistoryLine(
	bytes: Buffer,
	cwd: string | undefined,
	seen: Set<string>,
	out: string[],
	limit: number,
): boolean {
	const line = bytes.toString("utf8").trim();
	if (!line) return false;
	try {
		const entry = JSON.parse(line) as HistoryEntry;
		if (cwd && entry.cwd !== cwd) return false;
		if (!seen.has(entry.text)) {
			seen.add(entry.text);
			out.push(entry.text);
		}
	} catch {
		// A malformed line is skipped just as it was when the whole file was read.
	}
	return out.length >= limit;
}
