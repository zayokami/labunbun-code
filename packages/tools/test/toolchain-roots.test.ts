/**
 * Which roots a toolchain occupies, and which of them a grant may name.
 *
 * These rows are the grant boundary of the AppContainer backend: the root a
 * program's install occupies becomes read+execute for the container, and the
 * refused roots (a drive, a share, the user profile) are the ones a wrong
 * answer would open too wide. The module implements Windows path semantics
 * literally, so every string row answers the same way on every host; only the
 * rows where the disk decides are gated to Windows.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
	detectExecutableRoots,
	installRootOf,
	pathCandidates,
	remapProgramPath,
	remapToolchainEnv,
	remapToolchainText,
	resolveProgramOnPath,
	toolchainRootsFor,
} from "../src/sandbox/toolchain-roots.ts";

const describeWindows = process.platform === "win32" ? describe : describe.skip;

describe("installRootOf", () => {
	test("climbs through bin-class directories to the install root", () => {
		expect(installRootOf("D:\\Program Files\\Git\\mingw64\\bin\\git.exe")).toBe("D:\\Program Files\\Git");
		expect(installRootOf("C:\\Program Files\\Git\\cmd\\git.exe")).toBe("C:\\Program Files\\Git");
		expect(installRootOf("C:\\a\\BIN\\t.exe")).toBe("C:\\a");
		expect(installRootOf("D:/Program Files/Git/mingw64/bin/git.exe")).toBe("D:\\Program Files\\Git");
	});

	test("stops at the first ordinary directory", () => {
		// usr is not a bin-class name: the sibling shell stops below Git.
		expect(installRootOf("C:\\Program Files\\Git\\usr\\bin\\bash.exe")).toBe("C:\\Program Files\\Git\\usr");
		expect(installRootOf("C:\\Users\\x\\projects\\thing.exe")).toBe("C:\\Users\\x\\projects");
		// A hidden home directory such as ~/.bun holds caches, not just the
		// executable; the grant stays on its bin directory.
		expect(installRootOf("C:\\Users\\x\\.bun\\bin\\bun.exe")).toBe("C:\\Users\\x\\.bun\\bin");
	});

	test("null, empty, and non-absolute paths answer null", () => {
		expect(installRootOf(null)).toBeNull();
		expect(installRootOf(undefined)).toBeNull();
		expect(installRootOf("")).toBeNull();
		expect(installRootOf("bash.exe")).toBeNull();
		expect(installRootOf("tools\\thing.exe")).toBeNull();
	});
});

describe("toolchainRootsFor", () => {
	const home = "C:\\Users\\x";

	test("one root per install, first spelling wins", () => {
		expect(
			toolchainRootsFor(
				[
					"D:\\Program Files\\Git\\mingw64\\bin\\git.exe",
					"d:\\program files\\git\\cmd\\git.exe",
					"C:\\Users\\x\\.bun\\bin\\bun.exe",
				],
				{ home },
			),
		).toEqual(["D:\\Program Files\\Git", "C:\\Users\\x\\.bun\\bin"]);
	});

	test("unresolvable programs contribute nothing", () => {
		expect(toolchainRootsFor([null, undefined, "", "bash.exe", "tools\\thing.exe"], { home })).toEqual([]);
	});

	test("refuses drive roots, share roots, and the home tree", () => {
		expect(toolchainRootsFor(["C:\\bin\\x.exe"], { home })).toEqual([]);
		expect(toolchainRootsFor(["\\\\server\\share\\bin\\x.exe"], { home })).toEqual([]);
		expect(toolchainRootsFor(["C:\\Users\\x\\bin\\x.exe"], { home })).toEqual([]);
		expect(toolchainRootsFor(["C:\\Users\\bin\\x.exe"], { home })).toEqual([]);
	});

	test("a directory inside the home tree is a root like any other", () => {
		expect(toolchainRootsFor(["C:\\Users\\x\\.bun\\bin\\bun.exe"], { home })).toEqual(["C:\\Users\\x\\.bun\\bin"]);
		expect(toolchainRootsFor(["\\\\server\\share\\tools\\x.exe"], { home })).toEqual(["\\\\server\\share\\tools"]);
	});
});

describe("pathCandidates", () => {
	test("reads Windows PATH syntax: semicolons, quotes, drive letters only", () => {
		expect([...pathCandidates("git.exe", '"C:\\Tools";D:/Git/cmd;\\\\wsl$\\nope;/usr/bin')]).toEqual([
			"C:\\Tools\\git.exe",
			"D:\\Git\\cmd\\git.exe",
		]);
	});
});

describe("staged-root rewrites", () => {
	const rewrites = [{ from: "D:\\Program Files\\Git", to: "C:\\Users\\x\\toolchains\\abc" }];

	test("rewrites whole path segments only, case-insensitively", () => {
		expect(remapToolchainText("D:\\Program Files\\Git\\cmd\\git.exe", rewrites)).toBe(
			"C:\\Users\\x\\toolchains\\abc\\cmd\\git.exe",
		);
		expect(remapToolchainText("d:/program files/git/mingw64/bin", rewrites)).toBe(
			"C:\\Users\\x\\toolchains\\abc/mingw64/bin",
		);
		expect(remapToolchainText("D:\\Program Files\\GitHub\\git.exe", rewrites)).toBe(
			"D:\\Program Files\\GitHub\\git.exe",
		);
		expect(remapToolchainText("echo D:\\Program Files\\Git", rewrites)).toBe("echo C:\\Users\\x\\toolchains\\abc");
	});

	test("environment values and program paths go through the same rewrite", () => {
		const env = {
			Path: "C:\\Windows;D:\\Program Files\\Git\\cmd;D:\\Program Files\\GitHub",
			GIT_EXEC_PATH: "D:\\Program Files\\Git\\mingw64\\libexec\\git-core",
		};
		expect(remapToolchainEnv(env, rewrites)).toEqual({
			Path: "C:\\Windows;C:\\Users\\x\\toolchains\\abc\\cmd;D:\\Program Files\\GitHub",
			GIT_EXEC_PATH: "C:\\Users\\x\\toolchains\\abc\\mingw64\\libexec\\git-core",
		});
		expect(remapProgramPath("D:\\Program Files\\Git\\cmd\\git.exe", rewrites)).toBe(
			"C:\\Users\\x\\toolchains\\abc\\cmd\\git.exe",
		);
		expect(remapToolchainEnv({ PATH: "C:\\Windows" }, [])).toEqual({ PATH: "C:\\Windows" });
	});
});

describe("resolveProgramOnPath", () => {
	test("returns null for names carrying a separator or a POSIX PATH", () => {
		expect(resolveProgramOnPath("C:\\Windows\\System32\\cmd.exe", "C:\\Windows\\System32")).toBeNull();
		expect(resolveProgramOnPath("node", "/usr/bin:/bin")).toBeNull();
	});

	test("tries the literal name and then the .exe form", () => {
		const base = `${process.env.LOCALAPPDATA}\\Temp\\tr-path-${process.pid}`;
		try {
			mkdirSync(`${base}\\bin`, { recursive: true });
			writeFileSync(`${base}\\bin\\tool.exe`, "");
			if (process.platform === "win32") {
				expect(resolveProgramOnPath("tool", `${base}\\bin`)).toBe(`${base}\\bin\\tool.exe`);
				expect(resolveProgramOnPath("missing", `${base}\\bin`)).toBeNull();
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("detectExecutableRoots", () => {
	test("a System32 shell needs no root", () => {
		expect(detectExecutableRoots("C:\\Windows\\System32\\cmd.exe", { PATH: "", USERPROFILE: "" })).toEqual([]);
	});
});

describeWindows("detectExecutableRoots against the disk", () => {
	const base = `${process.env.LOCALAPPDATA}\\Temp\\tr-s2-${process.pid}`;

	test("one PATH scan resolves each program's install", () => {
		try {
			mkdirSync(`${base}\\Git\\cmd`, { recursive: true });
			mkdirSync(`${base}\\node`, { recursive: true });
			writeFileSync(`${base}\\Git\\cmd\\git.exe`, "");
			writeFileSync(`${base}\\node\\node.exe`, "");
			const env = { PATH: `${base}\\Git\\cmd;${base}\\node`, USERPROFILE: `${base}\\home` };
			expect(detectExecutableRoots(`${base}\\Git\\bin\\bash.exe`, env)).toEqual([`${base}\\Git`, `${base}\\node`]);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("the ~\\.bun\\bin fallback is a root of its own", () => {
		try {
			mkdirSync(`${base}\\.bun\\bin`, { recursive: true });
			writeFileSync(`${base}\\.bun\\bin\\bun.exe`, "");
			expect(detectExecutableRoots(null, { PATH: "", USERPROFILE: base })).toEqual([`${base}\\.bun\\bin`]);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
