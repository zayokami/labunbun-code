import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultOperations } from "../src/operations.ts";
import { createReadTool } from "../src/read.ts";

describe("defaultOperations streaming file access", () => {
	test("exposes readTextChunks and streams a file in order", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-ops-stream-"));
		try {
			const file = join(dir, "large.txt");
			const text = `${Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
			writeFileSync(file, text, "utf8");
			const ops = defaultOperations();
			expect(typeof ops.readTextChunks).toBe("function");
			if (!ops.readTextChunks) throw new Error("defaultOperations must forward readTextChunks");
			let chunks = 0;
			let rebuilt = "";
			for await (const chunk of ops.readTextChunks(file)) {
				chunks++;
				rebuilt += chunk;
			}
			expect(chunks).toBeGreaterThan(0);
			expect(rebuilt).toBe(text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("Read over defaultOperations pages a file above the streaming threshold", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lbb-ops-read-"));
		try {
			const file = join(dir, "big.txt");
			const text = `${Array.from({ length: 20_000 }, (_, i) => `row-${i + 1}-${"x".repeat(20)}`).join("\n")}\n`;
			writeFileSync(file, text, "utf8");
			const read = createReadTool(dir, defaultOperations());
			const result = await read.call({ file_path: file, limit: 3 }, {} as never);
			const output = result.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			expect(output).toContain("row-1-");
			expect(output).toContain("row-3-");
			expect(output).toContain("Showing lines 1-3 of 20000");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
