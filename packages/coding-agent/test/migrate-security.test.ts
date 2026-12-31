import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateClaudePermissionRule } from "../src/claude-plan.ts";
import { parseArgs } from "../src/main.ts";
import { applyMigration, type MigrationPlan, planMigration, readSources, runMigration } from "../src/migrate.ts";
import { borrowSourceEnv } from "./source-env.ts";

type SourceTree = Record<string, string>;

function withHome(tree: SourceTree, body: (home: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), "lbb-migrate-security-"));
	const prevHome = process.env.USERPROFILE;
	const prevPosixHome = process.env.HOME;
	const releaseSourceEnv = borrowSourceEnv();
	try {
		process.env.USERPROFILE = home;
		process.env.HOME = home;
		for (const [path, content] of Object.entries(tree)) {
			const full = join(home, path);
			mkdirSync(join(full, ".."), { recursive: true });
			writeFileSync(full, content);
		}
		body(home);
	} finally {
		releaseSourceEnv();
		if (prevHome === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevHome;
		if (prevPosixHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevPosixHome;
		rmSync(home, { recursive: true, force: true });
	}
}

function canSymlink(type: "file" | "junction"): boolean {
	const dir = mkdtempSync(join(tmpdir(), "lbb-symlink-"));
	try {
		const target = join(dir, "target");
		const link = join(dir, "link");
		if (type === "junction") mkdirSync(target);
		else writeFileSync(target, "x");
		try {
			symlinkSync(target, link, type);
			return true;
		} catch {
			return false;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const canSymlinkDirs = canSymlink("junction");
const canSymlinkFiles = canSymlink("file");
const isPosix = process.platform !== "win32";

describe("migration source safety", () => {
	test("a symlinked ~/.claude tree is not read and the report says so", () => {
		if (!canSymlinkDirs) return;
		const home = mkdtempSync(join(tmpdir(), "lbb-migrate-security-"));
		const outside = mkdtempSync(join(tmpdir(), "lbb-migrate-outside-"));
		const releaseSourceEnv = borrowSourceEnv(["HOME", "USERPROFILE"]);
		try {
			writeFileSync(join(outside, "settings.json"), JSON.stringify({ model: "opus" }));
			symlinkSync(outside, join(home, ".claude"), "junction");
			process.env.USERPROFILE = home;
			process.env.HOME = home;
			const raw = readSources(home, home);
			expect(raw.claudeCode.settings).toEqual({});
			expect(raw.claudeCode.readIssues.some((issue) => issue.includes("symbolic link"))).toBe(true);
			const plan = planMigration(raw, {}, { only: ["claude-code"] });
			expect(plan.writes.some((w) => w.kind === "settings")).toBe(false);
			expect(plan.items.some((i) => i.from.includes("symbolic link"))).toBe(true);
		} finally {
			releaseSourceEnv();
			rmSync(home, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("a symlinked skill directory is skipped with a report issue", () => {
		if (!canSymlinkDirs) return;
		const outside = mkdtempSync(join(tmpdir(), "lbb-migrate-outside-"));
		try {
			writeFileSync(join(outside, "SKILL.md"), "---\nname: linked\n---\n\nbody\n");
			withHome({ ".claude/settings.json": "{}" }, (home) => {
				mkdirSync(join(home, ".claude", "skills"), { recursive: true });
				symlinkSync(outside, join(home, ".claude", "skills", "linked"), "junction");
				const raw = readSources(home, home);
				expect(raw.claudeCode.skills).toEqual([]);
				expect(raw.claudeCode.readIssues.some((issue) => issue.includes("~/.claude/skills/linked"))).toBe(true);
				const plan = planMigration(raw, {}, { only: ["claude-code"] });
				expect(plan.writes.some((w) => w.kind === "skill")).toBe(false);
				expect(plan.items.some((i) => i.from.includes("symbolic link"))).toBe(true);
			});
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("a symlinked CLAUDE.md is rejected", () => {
		if (!canSymlinkFiles) return;
		const outside = mkdtempSync(join(tmpdir(), "lbb-migrate-outside-"));
		try {
			writeFileSync(join(outside, "CLAUDE.md"), "secret instructions\n");
			withHome({ ".claude/settings.json": "{}" }, (home) => {
				symlinkSync(join(outside, "CLAUDE.md"), join(home, ".claude", "CLAUDE.md"));
				const raw = readSources(home, home);
				expect(raw.claudeCode.memory).toBeNull();
				expect(
					raw.claudeCode.readIssues.some((issue) => issue.includes("~/.claude/CLAUDE.md is a symbolic link")),
				).toBe(true);
			});
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("invalid source JSON is reported instead of silently becoming empty", () => {
		withHome({ ".claude/settings.json": "{ not json" }, (home) => {
			const plan = planMigration(readSources(home, home), {}, { only: ["claude-code"] });
			const issue = plan.items.find((i) => i.from.includes("not valid JSON"));
			expect(issue?.action).toBe("skip");
			expect(issue?.from).toContain("~/.claude/settings.json");
			expect(plan.writes.some((w) => w.kind === "settings")).toBe(false);
		});
	});

	test("an oversized source text file is not read and is reported", () => {
		const big = "x".repeat(2 * 1024 * 1024 + 64);
		withHome({ ".claude/settings.json": "{}", ".claude/CLAUDE.md": big }, (home) => {
			const raw = readSources(home, home);
			expect(raw.claudeCode.memory).toBeNull();
			const plan = planMigration(raw, {}, { only: ["claude-code"] });
			const issue = plan.items.find((i) => i.from.includes("larger than 2048 KB"));
			expect(issue?.action).toBe("skip");
			expect(plan.writes.some((w) => w.kind === "memory" || w.kind === "rule")).toBe(false);
		});
	});
});

describe("migration target safety", () => {
	test("a malformed target settings.json is refused and left unchanged", () => {
		withHome(
			{ ".claude/settings.json": JSON.stringify({ model: "opus" }), ".labunbun/settings.json": "{ broken" },
			(home) => {
				const result = runMigration({ home, from: "claude-code", apply: true });
				expect(result.plan.writes.some((w) => w.kind === "settings")).toBe(false);
				expect(readFileSync(join(home, ".labunbun", "settings.json"), "utf8")).toBe("{ broken");
				expect(result.applied?.written ?? []).toEqual([]);
				const item = result.plan.items.find((i) => i.from === "~/.labunbun/settings.json");
				expect(item?.action).toBe("skip");
				expect(item?.detail).toContain("not valid JSON");
				expect(result.plan.items.some((i) => i.action !== "skip" && i.to.startsWith("settings.json →"))).toBe(false);
			},
		);
	});

	test("a malformed target .mcp.json is refused and left unchanged", () => {
		withHome(
			{
				".claude/settings.json": "{}",
				".claude.json": JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://mcp.example/docs" } } }),
				".labunbun/.mcp.json": "{ broken",
			},
			(home) => {
				const result = runMigration({ home, from: "claude-code", apply: true });
				expect(result.plan.writes.some((w) => w.kind === "mcp")).toBe(false);
				expect(readFileSync(join(home, ".labunbun", ".mcp.json"), "utf8")).toBe("{ broken");
				const item = result.plan.items.find((i) => i.from === "~/.labunbun/.mcp.json");
				expect(item?.action).toBe("skip");
				expect(item?.detail).toContain("not valid JSON");
			},
		);
	});

	test("a symlinked target settings.json is refused", () => {
		if (!canSymlinkFiles) return;
		const outside = mkdtempSync(join(tmpdir(), "lbb-migrate-outside-"));
		try {
			writeFileSync(join(outside, "settings.json"), JSON.stringify({ model: "keep" }));
			withHome({ ".claude/settings.json": JSON.stringify({ model: "opus" }) }, (home) => {
				mkdirSync(join(home, ".labunbun"), { recursive: true });
				symlinkSync(join(outside, "settings.json"), join(home, ".labunbun", "settings.json"));
				const result = runMigration({ home, from: "claude-code", apply: true });
				expect(result.plan.writes.some((w) => w.kind === "settings")).toBe(false);
				expect(readFileSync(join(outside, "settings.json"), "utf8")).toContain("keep");
			});
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("a symlinked directory inside ~/.labunbun blocks writes", () => {
		if (!canSymlinkDirs) return;
		const outside = mkdtempSync(join(tmpdir(), "lbb-migrate-outside-"));
		try {
			withHome(
				{ ".claude/settings.json": "{}", ".claude/skills/demo/SKILL.md": "---\nname: demo\n---\n\nbody\n" },
				(home) => {
					mkdirSync(join(home, ".labunbun"), { recursive: true });
					symlinkSync(outside, join(home, ".labunbun", "skills"), "junction");
					const result = runMigration({ home, from: "claude-code", only: "assets", apply: true });
					expect(result.applied?.written ?? []).toEqual([]);
					expect(result.applied?.failed.some((f) => f.error.includes("symbolic link"))).toBe(true);
					expect(existsSync(join(outside, "demo", "SKILL.md"))).toBe(false);
				},
			);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("applyMigration refuses a write outside ~/.labunbun", () => {
		withHome({}, (home) => {
			const outside = join(home, "outside.txt");
			const plan: MigrationPlan = {
				home,
				sources: ["claude-code"],
				categories: ["settings"],
				items: [],
				writes: [{ path: outside, kind: "settings", content: "{}", containsSecret: false }],
			};
			const result = applyMigration(plan);
			expect(result.written).toEqual([]);
			expect(result.failed[0]?.error).toContain("outside ~/.labunbun");
			expect(existsSync(outside)).toBe(false);
		});
	});

	test("preflight failure writes none of the planned files", () => {
		withHome({}, (home) => {
			mkdirSync(join(home, ".labunbun"), { recursive: true });
			writeFileSync(join(home, ".labunbun", "rules"), "not a directory");
			const settings = join(home, ".labunbun", "settings.json");
			const rule = join(home, ".labunbun", "rules", "sub", "a.md");
			const plan: MigrationPlan = {
				home,
				sources: ["claude-code"],
				categories: ["settings", "assets"],
				items: [],
				writes: [
					{ path: settings, kind: "settings", content: "{}", containsSecret: false },
					{ path: rule, kind: "rule", content: "rule", containsSecret: false },
				],
			};
			const result = applyMigration(plan);
			expect(result.written).toEqual([]);
			expect(result.failed[0]?.error).toContain("not a directory");
			expect(existsSync(settings)).toBe(false);
		});
	});

	test("a symlinked target prompt history is refused", () => {
		if (!canSymlinkFiles) return;
		const outside = mkdtempSync(join(tmpdir(), "lbb-migrate-outside-"));
		try {
			writeFileSync(join(outside, "history.jsonl"), "");
			withHome(
				{
					".claude/settings.json": "{}",
					".claude/history.jsonl": `${JSON.stringify({ display: "hello", project: "/tmp", timestamp: 1 })}\n`,
				},
				(home) => {
					mkdirSync(join(home, ".labunbun"), { recursive: true });
					symlinkSync(join(outside, "history.jsonl"), join(home, ".labunbun", "history.jsonl"));
					const result = runMigration({ home, from: "claude-code", only: "history", historyScope: "all" });
					expect(result.plan.writes.some((w) => w.kind === "prompt-history")).toBe(false);
					const item = result.plan.items.find((i) => i.from === "every source → recall history");
					expect(item?.action).toBe("skip");
					expect(item?.detail).toContain("symbolic link");
					expect(readFileSync(join(outside, "history.jsonl"), "utf8")).toBe("");
				},
			);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("duplicate write targets are refused", () => {
		withHome({}, (home) => {
			const target = join(home, ".labunbun", "settings.json");
			const plan: MigrationPlan = {
				home,
				sources: ["claude-code"],
				categories: ["settings"],
				items: [],
				writes: [
					{ path: target, kind: "settings", content: "{}", containsSecret: false },
					{ path: target, kind: "settings", content: "{}", containsSecret: false },
				],
			};
			const result = applyMigration(plan);
			expect(result.written).toEqual([]);
			expect(result.failed[0]?.error).toContain("more than one write");
		});
	});

	test("secret and transcript files are written with mode 0600, preserving stricter modes", () => {
		if (!isPosix) return;
		withHome(
			{
				".claude/settings.json": JSON.stringify({ model: "opus", env: { ANTHROPIC_BASE_URL: "https://p.example/v1" } }),
				".claude/CLAUDE.md": "remember this\n",
			},
			(home) => {
				const result = runMigration({ home, from: "claude-code", apply: true });
				expect(result.applied?.failed).toEqual([]);
				expect(lstatSync(join(home, ".labunbun", "settings.json")).mode & 0o777).toBe(0o600);
				expect(lstatSync(join(home, ".labunbun", "rules", "imported-claude-code.md")).mode & 0o777).toBe(0o644);

				// An existing stricter mode must survive an overwrite.
				const settingsPath = join(home, ".labunbun", "settings.json");
				chmodSync(settingsPath, 0o400);
				const second = runMigration({ home, from: "claude-code", force: true, apply: true });
				expect(second.applied?.failed).toEqual([]);
				expect(lstatSync(settingsPath).mode & 0o777).toBe(0o400);
			},
		);
	});
});

describe("migration report safety", () => {
	test("hook command previews redact credentials and flag the file", () => {
		const command = `curl -H "Authorization: Bearer opaque-token-abcdef123456" https://example.com/hook`;
		withHome(
			{ ".claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } }) },
			(home) => {
				const plan = planMigration(readSources(home, home), {}, { only: ["claude-code"] });
				const item = plan.items.find((i) => i.to === "settings.json → hooks");
				expect(item?.containsSecret).toBe(true);
				expect(item?.detail).not.toContain("opaque-token-abcdef123456");
				expect(item?.detail).toContain("[REDACTED]");
				expect(plan.writes.find((w) => w.kind === "settings")?.containsSecret).toBe(true);
			},
		);
	});

	test("translateClaudePermissionRule rejects shapes the target would silently drop", () => {
		expect(translateClaudePermissionRule("Bash(npm run:*)")).toEqual({
			rules: ["Bash(npm run)", "Bash(npm run *)"],
			rewritten: true,
		});
		expect(translateClaudePermissionRule("KillShell")).toEqual({ rules: ["KillBash"], rewritten: true });
		expect(translateClaudePermissionRule("mcp__docs__search")).toEqual({
			rules: ["mcp__docs__search"],
			rewritten: false,
		});
		expect("error" in translateClaudePermissionRule("Bash(a:* b)")).toBe(true);
		expect("error" in translateClaudePermissionRule("mcp__docs(tool)")).toBe(true);
		expect("error" in translateClaudePermissionRule("Grep(foo)")).toBe(true);
		expect("error" in translateClaudePermissionRule("Bash(git *)")).toBe(false);
	});

	test("an oversized session transcript is skipped with a note", () => {
		withHome({ ".claude/settings.json": "{}" }, (home) => {
			const dir = join(home, ".claude", "projects", "proj");
			mkdirSync(dir, { recursive: true });
			const header = `${JSON.stringify({ type: "user", cwd: home, timestamp: "2026-01-01T00:00:00Z", message: { content: "hi" } })}\n`;
			const padding = Buffer.alloc(33 * 1024 * 1024, 0x20);
			writeFileSync(
				join(dir, "big.jsonl"),
				Buffer.concat([Buffer.from(header), Buffer.from('{"type":"noop"}\n'), padding]),
			);
			const result = runMigration({ home, from: "claude-code", only: "history", historyScope: "all" });
			const item = result.plan.items.find((i) => i.detail.includes("larger than 32 MB"));
			expect(item?.action).toBe("skip");
			expect(result.plan.writes.some((w) => w.kind === "history")).toBe(false);
		});
	}, 30_000);

	test("--allow-dangerous is parsed and stray outside the yoshi subcommand", () => {
		expect(parseArgs(["yoshi", "--allow-dangerous"]).allowDangerous).toBe(true);
		expect(parseArgs(["yoshi"]).allowDangerous).toBe(false);
	});
});
