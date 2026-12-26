/**
 * Prompt history: the file behind ↑ recall.
 *
 * Every test passes an explicit home. The default is the user's real
 * ~/.labunbun/history.jsonl, so a test that omits it appends its fixtures to the
 * operator's own prompt history and never cleans up.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendHistory, type HistoryEntry, historyFilePath, loadHistory, readHistoryFile } from "../src/history.ts";

function tmpHome(): string {
	return mkdtempSync(join(tmpdir(), "lbb-history-"));
}

describe("historyFilePath", () => {
	test("sits under the config directory of the given home", () => {
		expect(historyFilePath("/home/someone")).toBe(join("/home/someone", ".labunbun", "history.jsonl"));
	});
});

describe("appendHistory", () => {
	test("writes one JSON object per line, tagged with cwd and a timestamp", () => {
		const home = tmpHome();
		appendHistory("hello", "/project", home);
		const lines = readFileSync(historyFilePath(home), "utf8").trim().split("\n");
		expect(lines).toHaveLength(1);
		const entry = JSON.parse(lines[0]) as HistoryEntry;
		expect(entry.text).toBe("hello");
		expect(entry.cwd).toBe("/project");
		expect(typeof entry.timestamp).toBe("number");
	});

	test("creates the config directory when it does not exist yet", () => {
		const home = tmpHome();
		expect(() => appendHistory("first ever", "/p", home)).not.toThrow();
		expect(loadHistory("/p", 100, home)).toEqual(["first ever"]);
	});

	test("trims surrounding whitespace before storing", () => {
		const home = tmpHome();
		appendHistory("  padded  ", "/p", home);
		expect(loadHistory("/p", 100, home)).toEqual(["padded"]);
	});

	// Slash commands are the REPL's own vocabulary, not prompts worth recalling.
	test("ignores slash commands and blank input", () => {
		const home = tmpHome();
		appendHistory("/theme dark", "/p", home);
		appendHistory("", "/p", home);
		appendHistory("   \n  ", "/p", home);
		expect(loadHistory("/p", 100, home)).toEqual([]);
	});

	test("keeps appending rather than overwriting", () => {
		const home = tmpHome();
		appendHistory("one", "/p", home);
		appendHistory("two", "/p", home);
		expect(readFileSync(historyFilePath(home), "utf8").trim().split("\n")).toHaveLength(2);
	});
});

describe("loadHistory", () => {
	test("a missing file is empty history, not an error", () => {
		expect(loadHistory("/p", 100, tmpHome())).toEqual([]);
	});

	test("returns oldest to newest, since recall walks backwards from the end", () => {
		const home = tmpHome();
		appendHistory("first", "/p", home);
		appendHistory("second", "/p", home);
		appendHistory("third", "/p", home);
		expect(loadHistory("/p", 100, home)).toEqual(["first", "second", "third"]);
	});

	test("filters to one project, leaving other projects' prompts out", () => {
		const home = tmpHome();
		appendHistory("mine", "/a", home);
		appendHistory("theirs", "/b", home);
		expect(loadHistory("/a", 100, home)).toEqual(["mine"]);
		expect(loadHistory("/b", 100, home)).toEqual(["theirs"]);
	});

	test("with no cwd, returns every project's prompts", () => {
		const home = tmpHome();
		appendHistory("from a", "/a", home);
		appendHistory("from b", "/b", home);
		expect(loadHistory(undefined, 100, home)).toEqual(["from a", "from b"]);
	});

	// A prompt sent twice should occupy one slot, at its most recent position.
	test("deduplicates repeats, keeping the newest position", () => {
		const home = tmpHome();
		appendHistory("repeat", "/p", home);
		appendHistory("other", "/p", home);
		appendHistory("repeat", "/p", home);
		expect(loadHistory("/p", 100, home)).toEqual(["other", "repeat"]);
	});

	test("the limit counts from the newest end", () => {
		const home = tmpHome();
		for (const text of ["a", "b", "c", "d"]) appendHistory(text, "/p", home);
		expect(loadHistory("/p", 2, home)).toEqual(["c", "d"]);
		expect(loadHistory("/p", 1, home)).toEqual(["d"]);
	});

	test("a limit of zero returns nothing", () => {
		const home = tmpHome();
		appendHistory("a", "/p", home);
		expect(loadHistory("/p", 0, home)).toEqual([]);
	});

	// A half-written line from a killed process must not cost the user the rest
	// of their history.
	test("skips unparseable lines and keeps the good ones", () => {
		const home = tmpHome();
		appendHistory("good one", "/p", home);
		const path = historyFilePath(home);
		writeFileSync(path, `${readFileSync(path, "utf8")}{ truncated\n`, "utf8");
		appendHistory("good two", "/p", home);
		expect(loadHistory("/p", 100, home)).toEqual(["good one", "good two"]);
	});

	test("tolerates blank lines", () => {
		const home = tmpHome();
		appendHistory("kept", "/p", home);
		const path = historyFilePath(home);
		writeFileSync(path, `\n${readFileSync(path, "utf8")}\n\n`, "utf8");
		expect(loadHistory("/p", 100, home)).toEqual(["kept"]);
	});

	test("a file of nothing but garbage reads as empty", () => {
		const home = tmpHome();
		mkdirSync(join(home, ".labunbun"), { recursive: true });
		writeFileSync(historyFilePath(home), "not json\nnor this\n", "utf8");
		expect(loadHistory("/p", 100, home)).toEqual([]);
	});

	test("reads only the tail of a large file and keeps multi-byte lines whole across chunks", () => {
		const home = tmpHome();
		const lines: string[] = [];
		for (let i = 0; i < 2500; i++) {
			lines.push(JSON.stringify({ text: `prompt-${i}-🚀`, cwd: i % 2 === 0 ? "/p" : "/other", timestamp: i }));
		}
		const longText = `${"a".repeat(70_000)}🚀${"b".repeat(120)}`;
		lines.push(JSON.stringify({ text: longText, cwd: "/p", timestamp: 3000 }));
		mkdirSync(join(home, ".labunbun"), { recursive: true });
		writeFileSync(historyFilePath(home), lines.join("\n"), "utf8");
		expect(loadHistory("/p", 2, home)).toEqual(["prompt-2498-🚀", longText]);
		expect(loadHistory("/p", 1, home)).toEqual([longText]);
		expect(loadHistory("/other", 1, home)).toEqual(["prompt-2499-🚀"]);
	});

	test("a long line without a trailing newline at EOF is still read", () => {
		const home = tmpHome();
		mkdirSync(join(home, ".labunbun"), { recursive: true });
		const entry = { text: "last line", cwd: "/p", timestamp: 1 };
		writeFileSync(historyFilePath(home), JSON.stringify(entry), "utf8");
		expect(loadHistory("/p", 10, home)).toEqual(["last line"]);
	});
});

describe("readHistoryFile", () => {
	test("a missing file is no lines and no entries", () => {
		expect(readHistoryFile(tmpHome())).toEqual({ lines: [], entries: [] });
	});

	test("returns the lines as written, with the entries they define", () => {
		const home = tmpHome();
		appendHistory("one", "/p", home);
		appendHistory("two", "/q", home);
		const file = readHistoryFile(home);
		expect(file.lines).toEqual(readFileSync(historyFilePath(home), "utf8").split("\n").filter(Boolean));
		expect(file.entries.map((entry) => [entry.text, entry.cwd])).toEqual([
			["one", "/p"],
			["two", "/q"],
		]);
	});

	// The importer merges into this file, and a merge that re-emitted only what it
	// could parse would delete the half-written line of a process that was killed.
	test("a line that does not parse is still a line", () => {
		const home = tmpHome();
		appendHistory("good", "/p", home);
		const path = historyFilePath(home);
		writeFileSync(path, `${readFileSync(path, "utf8")}{ truncated\n`, "utf8");
		const file = readHistoryFile(home);
		expect(file.lines).toHaveLength(2);
		expect(file.lines[1]).toBe("{ truncated");
		expect(file.entries.map((entry) => entry.text)).toEqual(["good"]);
	});

	test("blank lines are not lines", () => {
		const home = tmpHome();
		appendHistory("kept", "/p", home);
		const path = historyFilePath(home);
		writeFileSync(path, `\n${readFileSync(path, "utf8")}\n\n`, "utf8");
		expect(readHistoryFile(home).lines).toHaveLength(1);
	});

	test("an entry missing its cwd is a line without being an entry", () => {
		const home = tmpHome();
		mkdirSync(join(home, ".labunbun"), { recursive: true });
		writeFileSync(historyFilePath(home), `${JSON.stringify({ text: "no cwd" })}\n`, "utf8");
		const file = readHistoryFile(home);
		expect(file.lines).toHaveLength(1);
		expect(file.entries).toEqual([]);
	});
});
