/**
 * The wiring that puts `permissions.denyRead` in front of the policy builder:
 * both host entry points, the Bash tool, the spawn confiner, the shell
 * passthrough, and the `/permissions` screen. Source-level guards like
 * `writable-roots-wiring.test.ts`, because a settings key with a schema entry
 * and no reader is exactly the failure this catches.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describeDeniedReadPaths, resolveDeniedReadPaths } from "@labunbun/tools";
import { PROJECT_TIER_PERMISSION_KEY_POLICY, SettingsSchema } from "../src/settings.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

function windowAt(file: string, anchor: string, length = 900): string {
	const source = readFileSync(file, "utf8");
	const at = source.indexOf(anchor);
	if (at < 0) throw new Error(`anchor not found in ${file}: ${anchor}`);
	return source.slice(at, at + length);
}

function caseBlock(file: string, name: string): string {
	const source = readFileSync(file, "utf8");
	const anchor = `case "${name}": {`;
	const at = source.indexOf(anchor);
	if (at < 0) throw new Error(`anchor not found in ${file}: ${anchor}`);
	const next = source.indexOf("\n\t\tcase ", at + anchor.length);
	return source.slice(at, next < 0 ? source.length : next);
}

describe("permissions.denyRead reaches every policy builder", () => {
	test.each([
		["the REPL", join(SRC, "interactive.ts")],
		["the headless run", join(SRC, "headless.ts")],
		["the ACP session", join(SRC, "acp.ts")],
	])("%s hands the configured list to createAllTools", (_label, file) => {
		const window = windowAt(file, "const tools = createAllTools(cwd, {");
		expect(window).toContain("denyReadPaths: settings.permissions.denyRead");
	});

	test("createAllTools passes the list to the Bash tool", () => {
		const window = windowAt(
			join(SRC, "..", "..", "tools", "src", "index.ts"),
			"createBashTool(cwd, ops, background, {",
		);
		expect(window).toContain("denyReadPaths: options.denyReadPaths");
	});

	test("the Bash tool hands home and the configured list to workspacePolicy", () => {
		const window = windowAt(join(SRC, "..", "..", "tools", "src", "bash.ts"), "workspacePolicy(cwd, {");
		expect(window).toContain("home: options?.home");
		expect(window).toContain("denyReadPaths: options?.denyReadPaths");
	});

	test("the spawn confiner and shell passthrough carry the same list", () => {
		expect(readFileSync(join(SRC, "spawn-confinement.ts"), "utf8")).toContain("denyReadPaths: opts.denyReadPaths");
		expect(readFileSync(join(SRC, "shell-passthrough.ts"), "utf8")).toContain("denyReadPaths: opts.denyReadPaths");
		expect(windowAt(join(SRC, "interactive.ts"), "const spawnConfine = createSpawnConfiner({")).toContain(
			"denyReadPaths: settings.permissions.denyRead",
		);
		expect(windowAt(join(SRC, "interactive.ts"), "const shellPassthrough = createShellPassthrough({")).toContain(
			"denyReadPaths: settings.permissions.denyRead",
		);
	});
});

describe("the setting is visible and cannot be widened by a repository", () => {
	test("a fresh settings parse carries an empty denyRead list", () => {
		expect(SettingsSchema.parse({}).permissions.denyRead).toEqual([]);
		expect(SettingsSchema.parse({ permissions: { denyRead: ["~/secrets"] } }).permissions.denyRead).toEqual([
			"~/secrets",
		]);
	});

	test("a repository may add paths because that only tightens the sandbox", () => {
		expect(PROJECT_TIER_PERMISSION_KEY_POLICY.denyRead).toBe("repo");
	});

	test("/permissions renders the resolved read-deny list", () => {
		const block = caseBlock(join(SRC, "interactive.ts"), "/permissions");
		expect(block).toContain("describeDeniedReadPaths({");
		expect(block).toContain("configured: ctx.settings.permissions.denyRead");
	});

	test("the tools export the resolver and description from one module", () => {
		expect(resolveDeniedReadPaths({ home: "/h/u", configured: ["~/x"] })).toContain("/h/u/.ssh");
		expect(describeDeniedReadPaths({ home: "/h/u" })).toContain("~/.ssh");
	});
});
