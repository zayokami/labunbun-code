import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, parseArgs } from "../src/main.ts";

describe("--terminal-type", () => {
	test("parses each profile id and leaves the default unset", () => {
		expect(parseArgs([]).terminalType).toBeNull();
		for (const value of ["auto", "vt100+", "vt220", "xterm-r6", "xterm"]) {
			expect(parseArgs(["--terminal-type", value]).terminalType).toBe(value);
		}
	});

	test("rejects an unknown profile before touching the terminal", async () => {
		const home = mkdtempSync(join(tmpdir(), "lbb-terminal-type-"));
		try {
			expect(await main(["--terminal-type", "vt999"], { home })).toBe(2);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
