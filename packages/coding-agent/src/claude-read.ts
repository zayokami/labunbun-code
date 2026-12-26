/**
 * Claude Code's user state: `settings.json`, the state kept beside it, skills,
 * commands, rules and agents.
 *
 * The plugin servers in `~/.claude.json` and the auto-memory under `projects/`
 * are read through the shared readers, so what is left is the part of the layout
 * that is specifically Claude Code's.
 */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
	readAgentFiles,
	readCommandFiles,
	readJson,
	readMarkdownDir,
	readSkillDirs,
	readText,
} from "./migrate-core.ts";
import type { RawCommands, RawFile } from "./migrate-types.ts";

export interface RawClaudeCode {
	/** ~/.claude/settings.json */
	settings: Record<string, unknown>;
	/** ~/.claude.json — mostly runtime state; only a few keys are migratable. */
	state: Record<string, unknown>;
	/**
	 * `~/.claude/CLAUDE.md` — the user's own global instructions, read by Claude
	 * Code on every project (`utils/claudemd.ts`, the "user memory" entry).
	 */
	memory: string | null;
	skills: RawFile[];
	rules: RawFile[];
	agents: RawFile[];
	/** ~/.claude/commands/**\/*.md — slash commands, imported as skills. */
	commands: RawCommands;
	/** Source files that existed but were skipped for a safety or readability reason. */
	readIssues: string[];
	present: boolean;
}

export function readClaudeCode(home: string): RawClaudeCode {
	const root = join(home, ".claude");
	const issues: string[] = [];
	const issue = (message: string): void => {
		// Report paths home-relative when they are under home, the way the rest
		// of the migration report renders them.
		issues.push(message.split(home).join("~"));
	};
	let rootReadable = false;
	try {
		const stats = lstatSync(root);
		if (stats.isSymbolicLink()) {
			issue("~/.claude is a symbolic link and was not read");
		} else if (!stats.isDirectory()) {
			issue("~/.claude is not a directory and was not read");
		} else {
			rootReadable = true;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			issue(`~/.claude could not be read: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const underRoot = (path: string, label: string) => (rootReadable ? readText(path, { onIssue: issue, label }) : null);
	return {
		settings: rootReadable
			? readJson(join(root, "settings.json"), { onIssue: issue, label: "~/.claude/settings.json" })
			: {},
		state: readJson(join(home, ".claude.json"), { onIssue: issue, label: "~/.claude.json" }),
		memory: underRoot(join(root, "CLAUDE.md"), "~/.claude/CLAUDE.md"),
		skills: rootReadable ? readSkillDirs(join(root, "skills"), { onIssue: issue, label: "~/.claude/skills" }) : [],
		rules: rootReadable ? readMarkdownDir(join(root, "rules"), { onIssue: issue, label: "~/.claude/rules" }) : [],
		agents: rootReadable ? readAgentFiles(join(root, "agents"), { onIssue: issue, label: "~/.claude/agents" }) : [],
		commands: rootReadable
			? readCommandFiles(join(root, "commands"), { onIssue: issue, label: "~/.claude/commands" })
			: { files: [], skips: [] },
		readIssues: issues,
		present: rootReadable || issues.length > 0,
	};
}
