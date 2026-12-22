import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cygwinPathHash,
	msysInstallationKey,
	msysSharedObjectPaths,
	patchStagedToolchain,
} from "../src/sandbox/msys-runtime.ts";
import { stageToolchainRoot } from "../src/sandbox/toolchain-stage.ts";

const describeWindows = process.platform === "win32" ? describe : describe.skip;

function syntheticPe(a: { dynamicBase: boolean; relocationSize: number }): Buffer {
	const buffer = Buffer.alloc(0x400);
	buffer.write("MZ", 0, "latin1");
	buffer.writeUInt32LE(0x80, 0x3c);
	buffer.write("PE\0\0", 0x80, "latin1");
	buffer.writeUInt16LE(1, 0x80 + 6); // NumberOfSections
	buffer.writeUInt16LE(0xf0, 0x80 + 20); // SizeOfOptionalHeader
	const optional = 0x80 + 24;
	buffer.writeUInt16LE(0x20b, optional); // PE32+
	buffer.writeUInt16LE(a.dynamicBase ? 0x40 : 0, optional + 70); // DllCharacteristics
	const dataDirectory = optional + 112;
	buffer.writeUInt32LE(0x200, dataDirectory + 5 * 8); // relocation RVA
	buffer.writeUInt32LE(a.relocationSize, dataDirectory + 5 * 8 + 4);
	const section = optional + 0xf0;
	buffer.writeUInt32LE(0x200, section + 8); // VirtualSize
	buffer.writeUInt32LE(0x200, section + 12); // VirtualAddress
	buffer.writeUInt32LE(0x200, section + 16); // SizeOfRawData
	buffer.writeUInt32LE(0x200, section + 20); // PointerToRawData
	return buffer;
}

describe("msys runtime staging patches", () => {
	test("enables dynamic base on relocatable PE images once and leaves the rest alone", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-msys-stage-"));
		try {
			const executable = join(root, "tool.exe");
			const library = join(root, "plain.dll");
			const noReloc = join(root, "fixed.exe");
			const text = join(root, "readme.txt");
			writeFileSync(executable, syntheticPe({ dynamicBase: false, relocationSize: 0x100 }));
			writeFileSync(library, syntheticPe({ dynamicBase: true, relocationSize: 0x100 }));
			writeFileSync(noReloc, syntheticPe({ dynamicBase: false, relocationSize: 0 }));
			writeFileSync(text, "not an image");

			const first = patchStagedToolchain(root);
			expect(first.dynamicBaseImages).toBe(1);
			expect(first.msysRuntimePatched).toBe(false);
			expect(first.msysRuntimeSkipped).toContain("msys-2.0.dll");

			const patched = readFileSync(executable);
			const optional = 0x80 + 24;
			expect(patched.readUInt16LE(optional + 70) & 0x40).toBe(0x40);
			expect(readFileSync(noReloc).readUInt16LE(optional + 70) & 0x40).toBe(0);
			expect(readFileSync(library).readUInt16LE(optional + 70) & 0x40).toBe(0x40);

			const second = patchStagedToolchain(root);
			expect(second.dynamicBaseImages).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an unknown msys runtime build is skipped rather than half-patched", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-msys-stage-"));
		try {
			const runtimeDir = join(root, "usr", "bin");
			mkdirSync(runtimeDir, { recursive: true });
			const runtime = join(runtimeDir, "msys-2.0.dll");
			writeFileSync(runtime, syntheticPe({ dynamicBase: false, relocationSize: 0x100 }));

			const result = patchStagedToolchain(root);
			expect(result.msysRuntimePatched).toBe(false);
			expect(result.msysRuntimeSkipped).toBeDefined();
			// The generic dynamic-base patch still applied to the PE header.
			expect(readFileSync(runtime).readUInt16LE(0x80 + 24 + 70) & 0x40).toBe(0x40);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describeWindows("toolchain stage cache", () => {
	test("reuses a staged copy when a later caller asks for a subset of the anchors", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-stage-src-"));
		const cacheRoot = mkdtempSync(join(tmpdir(), "lbb-stage-cache-"));
		try {
			const firstProgram = join(root, "tool-a.exe");
			const secondProgram = join(root, "tool-b.exe");
			writeFileSync(firstProgram, syntheticPe({ dynamicBase: false, relocationSize: 0x100 }));
			writeFileSync(secondProgram, syntheticPe({ dynamicBase: false, relocationSize: 0x100 }));
			const first = stageToolchainRoot(root, [firstProgram, secondProgram], { cacheRoot });
			expect(first.staged).toBeDefined();
			if (first.staged === undefined) return;
			const marker = join(first.staged, "marker.txt");
			writeFileSync(marker, "keep");

			// The probe runs the same root for different shells; an anchor from
			// another shell must not invalidate the copy.
			const second = stageToolchainRoot(root, [firstProgram], { cacheRoot });
			expect(second.staged).toBe(first.staged);
			expect(existsSync(marker)).toBe(true);

			// A changed anchor still forces a fresh copy.
			writeFileSync(firstProgram, Buffer.concat([readFileSync(firstProgram), Buffer.from([0])]));
			const third = stageToolchainRoot(root, [firstProgram], { cacheRoot });
			expect(third.staged).toBe(first.staged);
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(cacheRoot, { recursive: true, force: true });
		}
	});
});

describe("Cygwin shared object naming", () => {
	test("hashes the upper-cased NT path the way Cygwin's hash_path_name does", () => {
		expect(cygwinPathHash("\\??\\C:\\Cygwin64\\bin\\msys-2.0.dll")).toBe("32641523a95757c0");
	});

	test("names the BaseNamedObjects and session directories from the runtime's final path", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-msys-key-"));
		try {
			const runtime = join(root, "msys-2.0.dll");
			writeFileSync(runtime, "x");
			const key = msysInstallationKey(runtime);
			expect(msysSharedObjectPaths(runtime, 0)).toEqual([`\\BaseNamedObjects\\msys-2.0S5-${key}`]);
			expect(msysSharedObjectPaths(runtime, 1)).toEqual([
				`\\BaseNamedObjects\\msys-2.0S5-${key}`,
				`\\Sessions\\BNOLINKS\\1\\msys-2.0S5-${key}`,
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
