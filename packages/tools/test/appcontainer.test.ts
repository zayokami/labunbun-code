/**
 * The AppContainer backend, tested against the machine it describes.
 *
 * The split is deliberate and follows the one `sandbox-simulated.test.ts`
 * established: pure logic runs on every machine, and the half that needs a
 * real machine — spawns under a live container token, ACEs in a live DACL —
 * is Windows-only. A skipped test must be visible, and bun reports skip
 * counts in its summary — so a non-Windows machine reports `N skip`, never
 * green — and the real coverage is the Windows CI job plus the Windows
 * machine this was written on. The grant half is asserted on both levels:
 * the ACE bytes a grant writes, read back through `icacls` rather than
 * through this module, and the behavior those bytes promise around a
 * confined child.
 */
import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AppContainerProfile,
	acquireWorkspaceGrant,
	appContainerAvailable,
	appContainerProfileName,
	appContainerProfileTempDir,
	applyAppContainerEnv,
	confinedCommandLine,
	confinedEnvBlock,
	confinedProgramName,
	containerCanExecute,
	deleteAppContainerProfile,
	deriveAppContainerSid,
	dropAcesFor,
	ensureAppContainerProfile,
	flushIdleWorkspaceGrants,
	grantReadExecuteAccess,
	grantRootAccess,
	protectDirForGrant,
	releaseWorkspaceGrant,
	runConfined,
	sidBytesFor,
	spawnConfined,
} from "../src/sandbox/appcontainer.ts";

describe("the profile name", () => {
	test("one workspace, one name — the SID is derived from it, so stability is load-bearing", () => {
		expect(appContainerProfileName("C:\\Ws")).toBe(appContainerProfileName("C:\\Ws"));
	});

	test("case and separators are the same directory on Windows", () => {
		expect(appContainerProfileName("C:\\Ws")).toBe(appContainerProfileName("c:/ws"));
	});

	test("different workspaces get different names", () => {
		expect(appContainerProfileName("C:\\Ws")).not.toBe(appContainerProfileName("C:\\Other"));
	});

	test("the name is a profile the API will accept: lowercase, hyphens, hex", () => {
		const name = appContainerProfileName("C:\\Ws");
		expect(name).toMatch(/^labunbun-c1-[0-9a-f]{16}$/);
		expect(name.length).toBeLessThan(64);
	});

	test("the network variant is a name of its own — the capability is baked, so the mode rides in the name", () => {
		// One workspace, two profiles: capabilities are fixed at creation and
		// the ALREADY_EXISTS path ignores a later capability argument, so a
		// single name could never carry both modes. The two names must never
		// collide, and the net one must keep the same shape.
		const offline = appContainerProfileName("C:\\Ws");
		const net = appContainerProfileName("C:\\Ws", true);
		expect(offline).not.toBe(net);
		expect(net).toMatch(/^labunbun-net-c1-[0-9a-f]{16}$/);
		// Case and separators still fold: `c:/ws` online is the same profile.
		expect(net).toBe(appContainerProfileName("c:/ws", true));
		// And a different workspace's net profile is a different profile.
		expect(net).not.toBe(appContainerProfileName("C:\\Other", true));
	});

	test("the read-only variant is a name of its own — the mask rides in the identity", () => {
		// A read-only grant and a write grant are two DACLs with two masks. If
		// they shared a name, the refcount would hand the second caller a grant
		// whose ACE the first still holds — one of the two modes would run with
		// more access than its policy promises. The name is what keeps them apart.
		const write = appContainerProfileName("C:\\Ws", true);
		const readOnly = appContainerProfileName("C:\\Ws", true, true);
		expect(readOnly).not.toBe(write);
		expect(readOnly).toMatch(/^labunbun-net-ro-c1-[0-9a-f]{16}$/);
		expect(appContainerProfileName("C:\\Ws", false, true)).toMatch(/^labunbun-ro-c1-[0-9a-f]{16}$/);
		// Case and separators still fold, and a different workspace still differs.
		expect(readOnly).toBe(appContainerProfileName("c:/ws", true, true));
		expect(readOnly).not.toBe(appContainerProfileName("C:\\Other", true, true));
	});

	test("a link and its target resolve to one profile and one sandbox temp directory", () => {
		const base = mkdtempSync(join(tmpdir(), "lbb-ac-name-"));
		try {
			const real = join(base, "real");
			mkdirSync(real);
			const link = join(base, "link");
			symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
			expect(appContainerProfileName(link)).toBe(appContainerProfileName(real));
			expect(appContainerProfileTempDir(link, true)).toBe(appContainerProfileTempDir(real, true));
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("the profile temp directory is one directory per profile under the package storage", () => {
		const offline = appContainerProfileTempDir("C:\\Ws");
		const net = appContainerProfileTempDir("C:\\Ws", true);
		const readOnly = appContainerProfileTempDir("C:\\Ws", true, true);
		expect(offline).toContain(join("Packages", appContainerProfileName("C:\\Ws"), "AC", "Temp"));
		expect(offline).not.toBe(net);
		expect(net).not.toBe(readOnly);
		expect(offline).toBe(appContainerProfileTempDir("c:/ws"));
	});

	test("applyAppContainerEnv rewrites TEMP, TMP, an existing TMPDIR and cache variables whatever the casing", () => {
		const dir = "C:\\profile-temp\\p";
		const overrides = { TEMP: dir, TMP: dir };
		const minimal: Record<string, string | undefined> = { Temp: "C:\\old", PATH: "C:\\bin" };
		expect(applyAppContainerEnv(minimal, overrides)).toEqual({
			Temp: dir,
			PATH: "C:\\bin",
			TMP: dir,
		});
		expect(applyAppContainerEnv({ TEMP: "a", TMP: "b", TMPDIR: "c", FOO: "d" }, overrides)).toEqual({
			TEMP: dir,
			TMP: dir,
			TMPDIR: dir,
			FOO: "d",
		});
		// Cache variables are matched case-insensitively and keep the existing spelling.
		expect(applyAppContainerEnv({ bun_install_cache_dir: "old" }, { BUN_INSTALL_CACHE_DIR: "new" })).toEqual({
			bun_install_cache_dir: "new",
		});
		const unchanged = { TEMP: "a" };
		expect(applyAppContainerEnv(unchanged, undefined)).toBe(unchanged);
	});
});

describe("the protected narrowing's boundary", () => {
	test("a directory outside every grant root is refused before anything is touched", () => {
		// The domain check runs first and reads nothing: a narrowing is a
		// narrowing of a grant, so the refusal must not depend on whether the
		// target happens to exist. The SID bytes never leave this call, which
		// is why an arbitrary buffer is honest here.
		const outcome = protectDirForGrant(join(tmpdir(), "lbb-ac-outside", ".git"), new Uint8Array(8), [
			join(tmpdir(), "lbb-ac-grant-root"),
		]);
		expect(outcome.error).toContain("outside every grant root");
		expect(outcome.restore).toBeUndefined();
	});

	test("a directory that does not exist yet is skipped — neither refused nor narrowed", () => {
		// A workspace with no repository in it must stay a workspace where
		// commands run: protecting a path with nothing on disk has nothing to
		// narrow, and release has nothing to write back. The root is
		// realpath'd in the fixture because the domain check canonicalises
		// both sides, and on macOS `tmpdir()` hands out `/var` spellings that
		// canonicalise to `/private/var`.
		const root = realpathSync(mkdtempSync(join(tmpdir(), "lbb-ac-yet-")));
		try {
			const outcome = protectDirForGrant(join(root, ".git"), new Uint8Array(8), [root]);
			expect(outcome.error).toBeUndefined();
			expect(outcome.restore).toBeUndefined();
			expect(existsSync(join(root, ".git"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/**
 * The program name that starts a confined command line.
 *
 * Pure, for the same reason the quoting rule is: what the kernel does with
 * the first token of `lpCommandLine` is a property of CreateProcessW.
 *
 * Measured: a bare `cmd.exe` fails with 203 (ERROR_INVALID_FUNCTION) because
 * the constrained child token resolves the name without a usable PATH, so
 * the name has to arrive already absolute.
 */
describe("the program name a confined command line starts with", () => {
	test("a bare name is resolved under System32", () => {
		// The Windows directory is the machine's, not a literal: `C:\Windows` is
		// the conventional spelling, not the only one, and this environment may
		// spell it in either case.
		const systemRoot = (process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows").replace(/[\\/]+$/, "");
		expect(confinedProgramName("cmd.exe")).toBe(`${systemRoot}\\System32\\cmd.exe`);
	});

	test("a name that already carries a separator is used exactly as given", () => {
		expect(confinedProgramName("C:\\Tools\\bash.exe")).toBe("C:\\Tools\\bash.exe");
		expect(confinedProgramName("C:/Tools/bash.exe")).toBe("C:/Tools/bash.exe");
	});
});

const describeWindows = process.platform === "win32" ? describe : describe.skip;

describe("the command line CreateProcessW is handed", () => {
	// Pure, and run on every machine for that reason: the quoting rule is a
	// property of the Windows command-line format, not of the machine parsing
	// it.
	//
	// The form is **verbatim** — one layer of quotes, nothing escaped — and
	// that shape is measured rather than chosen: `cmd /c` with `/s` takes the
	// text between the quotes exactly as it stands, so an escaped `\"`
	// survives into the shell as a literal backslash-quote pair and every
	// command containing a quote fails. Node's own spawn with default quoting
	// fails the same command; with `windowsVerbatimArguments` it passes. The
	// cases below pin each rule that shape depends on.

	test("an argument with no space, tab, or quote is passed verbatim", () => {
		expect(confinedCommandLine(["C:\\Windows\\System32\\cmd.exe", "/d", "/s", "/c"])).toBe(
			"C:\\Windows\\System32\\cmd.exe /d /s /c",
		);
	});

	test("an argument with a space is wrapped, which is what a Program Files shell path needs", () => {
		expect(confinedCommandLine(["C:\\Program Files\\Git\\bin\\bash.exe"])).toBe(
			'"C:\\Program Files\\Git\\bin\\bash.exe"',
		);
	});

	test("an embedded quote is left standing, which is what cmd /s needs from a redirection", () => {
		// The whole point of the verbatim form: `echo written > "path"` must
		// reach cmd with its quotes intact. Escaping them — the shape
		// `CommandLineToArgvW` would parse back — makes cmd fail the command
		// with a syntax error instead.
		expect(confinedCommandLine(["cmd.exe", "/c", 'echo written > "C:\\out\\f.txt"'])).toBe(
			'cmd.exe /c "echo written > "C:\\out\\f.txt""',
		);
	});

	test("a backslash before a quote survives as itself", () => {
		// Two literal backslashes followed by a quote: under the verbatim form
		// nothing doubles, because the quotes the shell strips around the
		// argument are not quotes the program will parse as escaped.
		expect(confinedCommandLine(['a\\\\"b'])).toBe('"a\\\\"b"');
	});

	test("a backslash ending the argument is kept, because the closing quote here is the shell's", () => {
		// The one that silently breaks everything after it under the escaped
		// form — a trailing backslash would eat the closing quote. Under the
		// verbatim form it is a literal backslash and the argument terminates
		// at the quote as written.
		expect(confinedCommandLine(["C:\\path with space\\"])).toBe('"C:\\path with space\\"');
	});

	test("the empty argument is an empty pair of quotes, not a missing one", () => {
		// Dropping it would shift every argument after it left by one — the
		// child would read the wrong argv, and nothing would look wrong.
		expect(confinedCommandLine(["prog", "", "tail"])).toBe('prog "" tail');
	});
});

describe("what a container child can execute", () => {
	// The rule, pin by pin: System32 is the one directory every container
	// child runs without a grant, and a granted root is the other set. The
	// case that earns its own test is the session shell on a machine with
	// Git for Windows — `detectShell` prefers it, it is in neither set, and
	// spawning it there measured as the child dying at DLL initialization
	// with 0xC0000142 on the GitHub Windows runner. The assertion below is
	// what `operations.exec` refuses on.

	test("System32 is executable, in any spelling of it", () => {
		// The name arrives resolved — `confinedProgramName` already turned a
		// bare `cmd.exe` into this — but the case and the separators are the
		// policy's, not the kernel's.
		expect(containerCanExecute("C:\\Windows\\System32\\cmd.exe", [])).toBe(true);
		expect(containerCanExecute("c:/windows/system32/windowspowershell/v1.0/powershell.exe", [])).toBe(true);
	});

	test("a granted root changes the answer, which is the grant doing work rather than permission", () => {
		// A copy of bash inside the granted workspace runs — the measured
		// difference between "Access is denied" and a run. Same shape from
		// `acquireWorkspaceGrant`'s own test, from the program's side.
		expect(containerCanExecute("D:\\Ws\\bin\\bash.exe", ["D:\\Ws"])).toBe(true);
		expect(containerCanExecute("D:\\Ws\\bin\\bash.exe", ["d:/ws"])).toBe(true);
	});

	test("outside both sets is refused — the Program Files session shell", () => {
		expect(containerCanExecute("C:\\Program Files\\Git\\bin\\bash.exe", [])).toBe(false);
		// The prefix trap: `D:\Ws2` is not inside `D:\Ws` even though the
		// string starts with it, and a prefix check that ignored the
		// separator would grant a sibling.
		expect(containerCanExecute("D:\\Ws2\\bash.exe", ["D:\\Ws"])).toBe(false);
		// An empty root is a root that grants nothing.
		expect(containerCanExecute("D:\\Ws\\bash.exe", [""])).toBe(false);
	});
});

describe("the environment block CreateProcessW is handed", () => {
	/** The block read back as UTF-16, which is the only way to inspect what the child would see. */
	function readBlock(block: Uint8Array): string {
		let out = "";
		for (let i = 0; i + 1 < block.length; i += 2) {
			const code = block[i] | (block[i + 1] << 8);
			out += String.fromCharCode(code);
		}
		return out;
	}

	test("entries are K=V joined with NULs and the block ends with two", () => {
		const block = readBlock(confinedEnvBlock({ PATH: "C:\\Windows", HOME: "C:\\Users\\x" }));
		expect(block).toBe("PATH=C:\\Windows\0HOME=C:\\Users\\x\0\0");
	});

	test("an empty environment is a single NUL, which is a terminated empty block", () => {
		expect(readBlock(confinedEnvBlock({}))).toBe("\0");
	});

	test("a key naming = is dropped rather than parsed as two variables", () => {
		// `A=B=C` in a key position is read by the CRT as key `A`, value `B=C`
		// — which invents a variable the caller never set.
		expect(readBlock(confinedEnvBlock({ "BAD=KEY": "v", GOOD: "w" }))).toBe("GOOD=w\0\0");
	});

	test("a value with an embedded NUL is dropped rather than truncating the block", () => {
		// A NUL inside a value would end that entry early and leave the rest of
		// the block read as garbage by the child.
		expect(readBlock(confinedEnvBlock({ BAD: "a\0b", KEEP: "v" }))).toBe("KEEP=v\0\0");
	});
});

describeWindows("the grant that lets a confined command touch the workspace", () => {
	function scaffold(root: string): void {
		execSync(`cmd /c if exist "${root}" rmdir /s /q "${root}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${root}\\src" "${root}\\.git"`, { stdio: "ignore" });
		writeFileSync(join(root, "src", "file.txt"), "workspace file\n");
		writeFileSync(join(root, ".git", "config"), "[core]\n");
	}

	const root = `${process.env.LOCALAPPDATA}\\Temp\\ac-grant-${process.pid}`;
	const outside = `C:\\Windows\\Temp\\ac-grant-outside-${process.pid}.txt`;

	test("the workspace is writable and everything beyond it is not", () => {
		scaffold(root);
		const grant = acquireWorkspaceGrant(root);
		try {
			expect(grant.error).toBeUndefined();
			const profile = grant.profile as AppContainerProfile;

			// Inside the workspace: the write lands.
			const wrote = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo confined > "${root}\\src\\confined.txt" && exit 42`,
				{ cwd: root },
			);
			expect(wrote.exitCode).toBe(42);
			expect(existsSync(join(root, "src", "confined.txt"))).toBe(true);

			// Outside the workspace: refused by the kernel, and the file never appears.
			const escaped = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c echo pwned > "${outside}" && exit 43`, {
				cwd: root,
			});
			expect(escaped.exitCode).not.toBe(43);
			expect(existsSync(outside)).toBe(false);
		} finally {
			releaseWorkspaceGrant(root);
		}
	});

	test("a read-only grant keeps the workspace readable and refuses a write to it", () => {
		// The mask is the mode: every root carries read+execute, and the
		// workspace is no exception. A write inside the workspace has nowhere
		// left to land, which is the one thing the read-only mode promises.
		scaffold(root);
		const grant = acquireWorkspaceGrant(root, false, [], [], [], true);
		expect(grant.error).toBeUndefined();
		const profile = grant.profile as AppContainerProfile;
		try {
			const read = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${root}\\src\\file.txt"`, {
				cwd: root,
			});
			expect(read.exitCode).toBe(0);
			expect(read.stdout).toContain("workspace file");

			const wrote = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo nope > "${root}\\src\\read-only.txt" && exit 43`,
				{ cwd: root },
			);
			expect(wrote.exitCode).not.toBe(43);
			expect(existsSync(join(root, "src", "read-only.txt"))).toBe(false);

			// Outside the grant is refused for the same reason it is under the
			// write grant: the ACL, not the mask.
			const escaped = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c echo pwned > "${outside}" && exit 43`, {
				cwd: root,
			});
			expect(escaped.exitCode).not.toBe(43);
			expect(existsSync(outside)).toBe(false);
		} finally {
			expect(releaseWorkspaceGrant(root, false, true)).toBeNull();
		}
		// The owner's own write still works after release: the grant only ever
		// removed its own identity's ACE.
		writeFileSync(join(root, "src", "owner-after-read-only.txt"), "mine\n");
		expect(existsSync(join(root, "src", "owner-after-read-only.txt"))).toBe(true);
	});

	test("a read-denied directory and file inside the workspace are unreadable and restored byte for byte", () => {
		const denyRoot = `${process.env.LOCALAPPDATA}\\Temp\\ac-deny-${process.pid}`;
		const secrets = `${denyRoot}\\secrets`;
		const token = `${denyRoot}\\token.txt`;
		execSync(`cmd /c if exist "${denyRoot}" rmdir /s /q "${denyRoot}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${denyRoot}\\secrets\\nested"`, { stdio: "ignore" });
		writeFileSync(`${secrets}\\key.txt`, "directory-secret\n");
		writeFileSync(`${secrets}\\nested\\deep.txt`, "deep-secret\n");
		writeFileSync(token, "file-secret\n");
		writeFileSync(`${denyRoot}\\public.txt`, "public\n");
		const icaclsOf = (path: string): string => execSync(`icacls "${path}"`, { encoding: "utf8" });
		const secretsBefore = icaclsOf(secrets);
		const tokenBefore = icaclsOf(token);
		const grant = acquireWorkspaceGrant(denyRoot, false, [], [], [], false, false, [secrets, token]);
		expect(grant.error).toBeUndefined();
		const profile = grant.profile as AppContainerProfile;
		try {
			const secretDirRead = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${secrets}\\key.txt"`, {
				cwd: denyRoot,
			});
			expect(secretDirRead.exitCode).not.toBe(0);
			expect(secretDirRead.stdout).not.toContain("directory-secret");
			// A descendant that predates the grant inherited its full-mask ACE;
			// the pin-then-fire write has to strip it from the whole subtree too.
			const nestedRead = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c type "${secrets}\\nested\\deep.txt"`,
				{
					cwd: denyRoot,
				},
			);
			expect(nestedRead.exitCode).not.toBe(0);
			expect(nestedRead.stdout).not.toContain("deep-secret");
			const secretFileRead = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${token}"`, {
				cwd: denyRoot,
			});
			expect(secretFileRead.exitCode).not.toBe(0);
			expect(secretFileRead.stdout).not.toContain("file-secret");
			const listDenied = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c dir /b "${secrets}"`, {
				cwd: denyRoot,
			});
			expect(listDenied.stdout).not.toContain("key.txt");
			const wroteDenied = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo x > "${secrets}\\new.txt" && exit 42`,
				{ cwd: denyRoot },
			);
			expect(wroteDenied.exitCode).not.toBe(42);
			expect(existsSync(`${secrets}\\new.txt`)).toBe(false);

			// The control: the rest of the workspace is still usable.
			const control = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${denyRoot}\\public.txt"`, {
				cwd: denyRoot,
			});
			expect(control.exitCode).toBe(0);
			expect(control.stdout).toContain("public");
			// The host keeps full access throughout.
			expect(readFileSync(`${secrets}\\key.txt`, "utf8")).toBe("directory-secret\n");
		} finally {
			expect(releaseWorkspaceGrant(denyRoot, false)).toBeNull();
		}
		expect(icaclsOf(secrets)).toBe(secretsBefore);
		expect(icaclsOf(token)).toBe(tokenBefore);
		writeFileSync(`${secrets}\\owner.txt`, "owner\n");
		expect(existsSync(`${secrets}\\owner.txt`)).toBe(true);
		execSync(`cmd /c if exist "${denyRoot}" rmdir /s /q "${denyRoot}"`, { stdio: "ignore" });
	});

	test("a read-denied path inside a read-only grant is unreadable too", () => {
		const denyRoot = `${process.env.LOCALAPPDATA}\\Temp\\ac-deny-ro-${process.pid}`;
		execSync(`cmd /c if exist "${denyRoot}" rmdir /s /q "${denyRoot}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${denyRoot}\\secrets"`, { stdio: "ignore" });
		writeFileSync(`${denyRoot}\\secrets\\key.txt`, "ro-secret\n");
		writeFileSync(`${denyRoot}\\public.txt`, "ro-public\n");
		const grant = acquireWorkspaceGrant(denyRoot, false, [], [], [], true, false, [`${denyRoot}\\secrets`]);
		expect(grant.error).toBeUndefined();
		const profile = grant.profile as AppContainerProfile;
		try {
			const publicRead = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${denyRoot}\\public.txt"`, {
				cwd: denyRoot,
			});
			expect(publicRead.exitCode).toBe(0);
			expect(publicRead.stdout).toContain("ro-public");
			const secretRead = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c type "${denyRoot}\\secrets\\key.txt"`,
				{
					cwd: denyRoot,
				},
			);
			expect(secretRead.exitCode).not.toBe(0);
			expect(secretRead.stdout).not.toContain("ro-secret");
		} finally {
			expect(releaseWorkspaceGrant(denyRoot, false, true)).toBeNull();
		}
		execSync(`cmd /c if exist "${denyRoot}" rmdir /s /q "${denyRoot}"`, { stdio: "ignore" });
	});

	test("a confined child creates, renames, and deletes files inside its grant", () => {
		// Re-measured 2026-12-23 on Windows 11 26300 after the capability/ancestor
		// provisioning: the 2026-10-15 matrix's "cannot delete or rename" no
		// longer holds — del, ren, move, and rmdir all succeed inside the grant.
		scaffold(root);
		const grant = acquireWorkspaceGrant(root);
		expect(grant.error).toBeUndefined();
		const profile = grant.profile as AppContainerProfile;
		try {
			const cmd = (inner: string) =>
				runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c ${inner}`, { cwd: root });
			expect(cmd(`echo child > "${root}\\src\\child.txt"`).exitCode).toBe(0);
			expect(existsSync(join(root, "src", "child.txt"))).toBe(true);

			expect(cmd(`ren "${root}\\src\\child.txt" renamed.txt`).exitCode).toBe(0);
			expect(existsSync(join(root, "src", "renamed.txt"))).toBe(true);
			expect(existsSync(join(root, "src", "child.txt"))).toBe(false);

			expect(cmd(`del "${root}\\src\\renamed.txt"`).exitCode).toBe(0);
			expect(existsSync(join(root, "src", "renamed.txt"))).toBe(false);

			expect(cmd(`mkdir "${root}\\src\\d"`).exitCode).toBe(0);
			expect(cmd(`rmdir "${root}\\src\\d"`).exitCode).toBe(0);
			expect(existsSync(join(root, "src", "d"))).toBe(false);
		} finally {
			expect(releaseWorkspaceGrant(root, false)).toBeNull();
		}
	});

	test("an absent .git gets a pinned placeholder while the grant is open and is removed on release", () => {
		const placeRoot = `${process.env.LOCALAPPDATA}\\Temp\\ac-git-placeholder-${process.pid}`;
		execSync(`cmd /c if exist "${placeRoot}" rmdir /s /q "${placeRoot}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${placeRoot}"`, { stdio: "ignore" });
		writeFileSync(`${placeRoot}\\keep.txt`, "keep\n");
		const gitDir = `${placeRoot}\\.git`;
		const grant = acquireWorkspaceGrant(placeRoot, false, [], [], [gitDir]);
		expect(grant.error).toBeUndefined();
		const profile = grant.profile as AppContainerProfile;
		try {
			// The placeholder exists while the grant is open, and the container
			// cannot put a config or a hook in it.
			expect(existsSync(gitDir)).toBe(true);
			const config = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo pwn > "${gitDir}\\config" && exit 42`,
				{
					cwd: placeRoot,
				},
			);
			expect(config.exitCode).not.toBe(42);
			expect(existsSync(`${gitDir}\\config`)).toBe(false);
			const hooks = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c mkdir "${gitDir}\\hooks" && exit 42`, {
				cwd: placeRoot,
			});
			expect(hooks.exitCode).not.toBe(42);
			expect(existsSync(`${gitDir}\\hooks`)).toBe(false);
			// The rest of the workspace is still usable.
			const normal = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c echo ok > "${placeRoot}\\normal.txt"`, {
				cwd: placeRoot,
			});
			expect(normal.exitCode).toBe(0);
			expect(existsSync(`${placeRoot}\\normal.txt`)).toBe(true);
		} finally {
			expect(releaseWorkspaceGrant(placeRoot, false)).toBeNull();
		}
		// Still empty, so release removed the placeholder and the workspace is
		// exactly as it was found, apart from the file the command wrote.
		expect(existsSync(gitDir)).toBe(false);
		execSync(`cmd /c if exist "${placeRoot}" rmdir /s /q "${placeRoot}"`, { stdio: "ignore" });
	});

	test("a read-denied path that covers the workspace refuses the grant", () => {
		const denyRoot = `${process.env.LOCALAPPDATA}\\Temp\\ac-deny-cover-${process.pid}`;
		execSync(`cmd /c if exist "${denyRoot}" rmdir /s /q "${denyRoot}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${denyRoot}\\ws"`, { stdio: "ignore" });
		const grant = acquireWorkspaceGrant(`${denyRoot}\\ws`, false, [], [], [], false, false, [denyRoot]);
		expect(grant.error).toContain("is inside the read-denied path");
		releaseWorkspaceGrant(`${denyRoot}\\ws`, false);
		execSync(`cmd /c if exist "${denyRoot}" rmdir /s /q "${denyRoot}"`, { stdio: "ignore" });
	});

	test("after release the grant's ACEs are gone and the workspace is as it was", () => {
		scaffold(root);
		const first = acquireWorkspaceGrant(root);
		expect(first.error).toBeUndefined();
		const profile = first.profile as AppContainerProfile;
		// A second command under the same workspace shares the one grant.
		const second = acquireWorkspaceGrant(root);
		expect(second.error).toBeUndefined();
		expect(releaseWorkspaceGrant(root)).toBeNull(); // still referenced by the first
		const stillWritable = runConfined(
			profile,
			`"C:\\Windows\\System32\\cmd.exe" /c echo x > "${root}\\src\\shared.txt" && exit 42`,
			{ cwd: root },
		);
		// The post-condition, not the exit code: `&& exit 42` runs even when
		// cmd's redirection fails, so an exit code alone passes for a write
		// that never happened.
		expect(stillWritable.exitCode).toBe(42);
		expect(existsSync(join(root, "src", "shared.txt"))).toBe(true);
		expect(releaseWorkspaceGrant(root)).toBeNull(); // the last one released
		// With the grant gone the container is back to seeing nothing — the
		// write that worked a moment ago now fails.
		const nowBlocked = runConfined(
			profile,
			`"C:\\Windows\\System32\\cmd.exe" /c echo x > "${root}\\src\\again.txt" && exit 43`,
			{ cwd: root },
		);
		expect(nowBlocked.exitCode).not.toBe(43);
		// And the owner's own access never depended on the grant.
		writeFileSync(join(root, "src", "owner.txt"), "still mine\n");
		expect(existsSync(join(root, "src", "owner.txt"))).toBe(true);
	});

	test("every writable root the policy grants is writable, not only the workspace", () => {
		// A real session's policy names the temp directory and the home package
		// caches beside the workspace, and a grant that covered only the
		// workspace would leave `mktemp` refused — the narrower-than-asked shape
		// that costs a command its cache on the mode every user gets.
		scaffold(root);
		const cache = `${process.env.LOCALAPPDATA}\\Temp\\ac-cache-${process.pid}`;
		execSync(`cmd /c if exist "${cache}" rmdir /s /q "${cache}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${cache}"`, { stdio: "ignore" });
		const grant = acquireWorkspaceGrant(root, false, [cache]);
		expect(grant.error).toBeUndefined();
		const profile = grant.profile as AppContainerProfile;
		try {
			const toCache = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo cached > "${cache}\\c.txt" && exit 42`,
				{ cwd: root },
			);
			expect(toCache.exitCode).toBe(42);
			expect(existsSync(join(cache, "c.txt"))).toBe(true);

			// A third place is still refused: the grant is exactly its roots.
			const elsewhere = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo nope > "${outside}" && exit 43`,
				{ cwd: root },
			);
			expect(elsewhere.exitCode).not.toBe(43);
			expect(existsSync(outside)).toBe(false);

			releaseWorkspaceGrant(root, false);

			// The release is checked with the same identity the grant named,
			// and while the cache directory still exists. Both details are
			// load-bearing: a different profile is refused whether or not the
			// cache ACE was dropped, and a deleted directory fails for the
			// wrong reason — so either substitution would let a release that
			// drops only the workspace root pass.
			const blocked = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo nope > "${cache}\\c2.txt" && exit 43`,
				{ cwd: "C:\\Windows\\System32" },
			);
			expect(blocked.exitCode).not.toBe(43);
			expect(existsSync(join(cache, "c2.txt"))).toBe(false);
		} finally {
			execSync(`cmd /c if exist "${cache}" rmdir /s /q "${cache}"`, { stdio: "ignore" });
		}
	});
});

describeWindows("the idle grant window", () => {
	// The grant's ACL writes propagate over the whole subtree on the way in and
	// out, and a session runs commands back to back. The window keeps the grant
	// installed after its last reference leaves, so the next command joins it.
	// These rows pin what that costs the machine: the ACLs are still there while
	// the window is open, and the window ends three ways — a join, a widening
	// replacement, and the timer, with an explicit flush beside it.

	function scaffold(root: string): void {
		execSync(`cmd /c if exist "${root}" rmdir /s /q "${root}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${root}\\src"`, { stdio: "ignore" });
		writeFileSync(join(root, "src", "file.txt"), "workspace file\n");
	}

	const root = `${process.env.LOCALAPPDATA}\\Temp\\ac-linger-${process.pid}`;
	const cache = `${process.env.LOCALAPPDATA}\\Temp\\ac-linger-cache-${process.pid}`;

	test("a release with a window keeps the ACEs, and the next acquire joins them", () => {
		scaffold(root);
		try {
			const first = acquireWorkspaceGrant(root);
			expect(first.error).toBeUndefined();
			const profile = first.profile as AppContainerProfile;
			expect(releaseWorkspaceGrant(root, false, false, 60_000)).toBeNull();

			// The ACEs are still installed: the confined child cannot read the
			// workspace without them, and it still does.
			const read = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${root}\\src\\file.txt"`, {
				cwd: root,
			});
			expect(read.exitCode).toBe(0);
			expect(read.stdout).toContain("workspace file");

			// The join, then the window again; the flush ends it now.
			expect(acquireWorkspaceGrant(root).error).toBeUndefined();
			expect(releaseWorkspaceGrant(root, false, false, 60_000)).toBeNull();
			expect(flushIdleWorkspaceGrants()).toBeNull();
			const blocked = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${root}\\src\\file.txt"`, {
				cwd: root,
			});
			expect(blocked.exitCode).not.toBe(0);
		} finally {
			flushIdleWorkspaceGrants();
		}
	});

	test("a join that needs more roots replaces an idle grant instead of refusing", () => {
		scaffold(root);
		execSync(`cmd /c if exist "${cache}" rmdir /s /q "${cache}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${cache}"`, { stdio: "ignore" });
		try {
			expect(acquireWorkspaceGrant(root).error).toBeUndefined();
			expect(releaseWorkspaceGrant(root, false, false, 60_000)).toBeNull();
			// A live grant refuses a wider join, because tearing it down would pull
			// the ACLs out from under a running command. An idle one holds nothing,
			// and the window must not read as a policy change, so it is replaced.
			const widened = acquireWorkspaceGrant(root, false, [cache]);
			expect(widened.error).toBeUndefined();
			const profile = widened.profile as AppContainerProfile;
			const wrote = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /c echo cached > "${cache}\\c.txt" && exit 42`,
				{ cwd: root },
			);
			expect(wrote.exitCode).toBe(42);
			expect(existsSync(join(cache, "c.txt"))).toBe(true);
		} finally {
			releaseWorkspaceGrant(root, false, false, 0);
			flushIdleWorkspaceGrants();
			execSync(`cmd /c if exist "${cache}" rmdir /s /q "${cache}"`, { stdio: "ignore" });
		}
	});

	test("the window ends on its own timer", async () => {
		scaffold(root);
		try {
			const first = acquireWorkspaceGrant(root);
			expect(first.error).toBeUndefined();
			const profile = first.profile as AppContainerProfile;
			expect(releaseWorkspaceGrant(root, false, false, 100)).toBeNull();
			// A timer has no caller to answer to, so the test polls for what it
			// did instead of sleeping a guessed number of milliseconds.
			let blocked = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${root}\\src\\file.txt"`, {
				cwd: root,
			});
			for (let waited = 0; waited < 5000 && blocked.exitCode === 0; waited += 100) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				blocked = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${root}\\src\\file.txt"`, {
					cwd: root,
				});
			}
			expect(blocked.exitCode).not.toBe(0);
			expect(flushIdleWorkspaceGrants()).toBeNull();
		} finally {
			flushIdleWorkspaceGrants();
		}
	});
});

describeWindows("the read+execute grant a toolchain root gets", () => {
	// A toolchain root sits outside every writable root: the child runs the
	// programs under it and must not write beside them. The mask is 0x001200a9
	// — FILE_GENERIC_READ | FILE_GENERIC_EXECUTE — and the rows below pin it
	// the two independent ways this repository asks for: the bytes on disk,
	// read back through `icacls` instead of through this module, and the
	// behavior those bytes promise around a confined child.
	const tools = `${process.env.LOCALAPPDATA}\\Temp\\ac-rx-tools-${process.pid}`;
	const workspace = `${process.env.LOCALAPPDATA}\\Temp\\ac-rx-ws-${process.pid}`;
	const program = `${tools}\\probe.exe`;

	function refresh(): AppContainerProfile {
		execSync(`cmd /c if exist "${tools}" rmdir /s /q "${tools}"`, { stdio: "ignore" });
		execSync(`cmd /c if exist "${workspace}" rmdir /s /q "${workspace}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${tools}" "${workspace}"`, { stdio: "ignore" });
		// A real executable, so "runs" means runs: whoami carries nothing but
		// its own image, and its output is the proof it executed.
		copyFileSync("C:\\Windows\\System32\\whoami.exe", program);
		// A readable file beside it: the grant half of the test is about what
		// the child can read *for itself*, and a read is the smallest such act.
		writeFileSync(`${tools}\\probe.txt`, "toolchain file\n");
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		return profile;
	}

	function sidOf(profile: AppContainerProfile): Uint8Array {
		const sid = sidBytesFor(profile.name);
		if (sid === null) throw new Error(`no SID bytes for ${profile.name}`);
		return sid;
	}

	function icaclsOf(path: string): string {
		return execSync(`icacls "${path}"`, { encoding: "utf8" });
	}

	test("the ACE on disk is one inheritable (RX) — read+execute, never (F)", () => {
		const profile = refresh();
		try {
			expect(grantReadExecuteAccess(tools, sidOf(profile))).toBeNull();
			const listing = icaclsOf(tools);
			expect(listing).toContain(`${profile.sid}:(OI)(CI)(RX)`);
			expect(listing).not.toContain(`${profile.sid}:(OI)(CI)(F)`);
		} finally {
			dropAcesFor(tools, sidOf(profile));
			deleteAppContainerProfile(profile.name);
		}
	});

	test("a covered request writes nothing and a bigger one still lands", () => {
		const profile = refresh();
		const sid = sidOf(profile);
		try {
			expect(grantReadExecuteAccess(tools, sid)).toBeNull();
			const afterRx = icaclsOf(tools);
			// The same request again: covered, so the ACL is untouched — the
			// same listing, not a second ACE.
			expect(grantReadExecuteAccess(tools, sid)).toBeNull();
			expect(icaclsOf(tools)).toBe(afterRx);
			// The bigger request is not covered by (RX): the write grant lands
			// as a second ACE, and repeating it is a no-op again. A check that
			// treated any ACE naming the SID as coverage passes the first half
			// of this and fails right here.
			expect(grantRootAccess(tools, sid)).toBeNull();
			const afterF = icaclsOf(tools);
			expect(afterF).toContain(`${profile.sid}:(OI)(CI)(F)`);
			expect(afterF).not.toBe(afterRx);
			expect(grantRootAccess(tools, sid)).toBeNull();
			expect(icaclsOf(tools)).toBe(afterF);
			// And the reverse: (F) covers the read+execute request.
			expect(grantReadExecuteAccess(tools, sid)).toBeNull();
			expect(icaclsOf(tools)).toBe(afterF);
		} finally {
			dropAcesFor(tools, sid);
			deleteAppContainerProfile(profile.name);
		}
	});

	test("ungranted it cannot read, granted it reads and runs, a write beside it stays out, release locks it again", () => {
		const profile = refresh();
		try {
			// The wall is the *read*, and it is the child's own: every file the
			// confined process opens for itself goes through the container
			// token. What is not a wall is the launch — measured 2026-10-15:
			// CreateProcessW opens the image in the *caller's* context, so this
			// module starts a program the container cannot reach. An earlier
			// version of this test expected the ungranted start to fail, which
			// pinned the caller's powers instead of the token's limits.
			const ungrantedRead = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${tools}\\probe.txt"`, {
				cwd: "C:\\Windows\\System32",
			});
			expect(ungrantedRead.exitCode).not.toBe(0);
			expect(ungrantedRead.stdout).not.toContain("toolchain file");

			const ungrantedRun = runConfined(profile, `"${program}"`, { cwd: "C:\\Windows\\System32" });
			expect(ungrantedRun.exitCode).toBe(0);

			const grant = acquireWorkspaceGrant(workspace, false, [], [tools]);
			expect(grant.error).toBeUndefined();
			try {
				// The grant is the whole difference: the same read now comes
				// back with the bytes, and the program still runs.
				const grantedRead = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${tools}\\probe.txt"`, {
					cwd: workspace,
				});
				expect(grantedRead.exitCode).toBe(0);
				expect(grantedRead.stdout).toContain("toolchain file");

				const grantedRun = runConfined(profile, `"${program}"`, { cwd: workspace });
				expect(grantedRun.error).toBeUndefined();
				expect(grantedRun.exitCode).toBe(0);
				expect(grantedRun.stdout.trim().length).toBeGreaterThan(0);

				// Read+execute, never write: the write beside the program fails
				// and the file never appears. Checked by existence, not by the
				// exit code — `&& exit 42` runs even when the redirection fails.
				const write = runConfined(
					profile,
					`"C:\\Windows\\System32\\cmd.exe" /c echo x > "${tools}\\w.txt" && exit 42`,
					{ cwd: workspace },
				);
				expect(write.exitCode).not.toBe(42);
				expect(existsSync(`${tools}\\w.txt`)).toBe(false);
			} finally {
				releaseWorkspaceGrant(workspace, false);
			}

			// The release takes the read+execute ACE back too: the same read is
			// refused again. Only the read is asserted here — the release does
			// not unmake the caller's image open, so a spawn would still start.
			const released = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${tools}\\probe.txt"`, {
				cwd: "C:\\Windows\\System32",
			});
			expect(released.exitCode).not.toBe(0);
			expect(released.stdout).not.toContain("toolchain file");
		} finally {
			execSync(`cmd /c if exist "${tools}" rmdir /s /q "${tools}"`, { stdio: "ignore" });
			execSync(`cmd /c if exist "${workspace}" rmdir /s /q "${workspace}"`, { stdio: "ignore" });
			deleteAppContainerProfile(profile.name);
		}
	});
});

describeWindows("the mirror the system drive already holds", () => {
	// `ALL APPLICATION PACKAGES` — S-1-15-2-1 — sits in every AppContainer
	// token, and the system drive's program directories carry its (RX) by
	// default. A toolchain root under them therefore needs no ACE written at
	// all, and the skip is load-bearing off elevated machines: rewriting the
	// ACL of `C:\Program Files\...` would fail on a WRITE_DAC the child never
	// needed, which is exactly the decline the selection probe exists to
	// report. Two fixtures pin the skip from both sides: a directory whose
	// mirror ACE this test writes itself — so "no ACE written" is observable
	// on any machine, elevated or not — and the real system program
	// directory, so the shape production meets is pinned too.
	const workspace = `${process.env.LOCALAPPDATA}\\Temp\\ac-mirror-ws-${process.pid}`;
	const covered = `${process.env.LOCALAPPDATA}\\Temp\\ac-mirror-covered-${process.pid}`;

	function refresh(): void {
		execSync(`cmd /c if exist "${workspace}" rmdir /s /q "${workspace}"`, { stdio: "ignore" });
		execSync(`cmd /c if exist "${covered}" rmdir /s /q "${covered}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${workspace}" "${covered}"`, { stdio: "ignore" });
		execSync(`icacls "${covered}" /grant "*S-1-15-2-1:(OI)(CI)(RX)"`, { stdio: "ignore" });
	}

	function icaclsOf(path: string): string {
		return execSync(`icacls "${path}"`, { encoding: "utf8" });
	}

	test("a root the application-packages group already covers gets no ACE written", () => {
		refresh();
		const before = icaclsOf(covered);
		// The fixture is only a fixture if the mirror landed: without it the
		// acquire below would write its own ACE and the equality would fail —
		// which is the red this row is for — but asserting it here says which
		// side broke.
		expect(before.toLowerCase()).toMatch(/s-1-15-2-1|all application packages/);
		const grant = acquireWorkspaceGrant(workspace, false, [], [covered]);
		expect(grant.error).toBeUndefined();
		try {
			const profile = grant.profile as AppContainerProfile;
			// Byte for byte: not "an ACE for the profile is absent" — the whole
			// listing is untouched, so a rewrite that added and removed
			// something would still be caught by the ordering-sensitive form.
			expect(icaclsOf(covered)).toBe(before);
			expect(icaclsOf(covered)).not.toContain(profile.sid);
		} finally {
			releaseWorkspaceGrant(workspace, false);
			deleteAppContainerProfile(appContainerProfileName(workspace));
		}
	});

	test("the real system program directory survives a grant and a release byte for byte", () => {
		// The machine's own `C:\Program Files`, the root production names on a
		// machine with a conventionally-installed toolchain. Either the mirror
		// covers it — no write at all — or the ACL was writable and the
		// release put it back; both end where they started. What must never
		// remain is a standing ACE on a system directory, written by a probe.
		refresh();
		const before = icaclsOf("C:\\Program Files");
		const grant = acquireWorkspaceGrant(workspace, false, [], ["C:\\Program Files"]);
		expect(grant.error).toBeUndefined();
		try {
			expect(grant.profile).toBeDefined();
		} finally {
			releaseWorkspaceGrant(workspace, false);
			deleteAppContainerProfile(appContainerProfileName(workspace));
		}
		expect(icaclsOf("C:\\Program Files")).toBe(before);
	});
});

describeWindows("the profile lifecycle", () => {
	test("create, derive, and delete work without elevation", () => {
		const workspace = `G:\\labunbun-probe-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		expect(profile.sid).toMatch(/^S-1-15-2-/);
		// Derivation is a pure function of the name: it holds with no profile
		// in between, and it is unchanged by deleting the profile. That is the
		// property the ACL grant will rest on — the SID a grant names is the
		// SID the next run for the same workspace derives again.
		expect(deriveAppContainerSid(profile.name)).toBe(profile.sid);
		expect(deleteAppContainerProfile(profile.name)).toBe(true);
		expect(deriveAppContainerSid(profile.name)).toBe(profile.sid);
		// The profile store is what delete empties: creating again succeeds
		// with S_OK instead of ALREADY_EXISTS.
		const recreated = ensureAppContainerProfile(workspace);
		if ("error" in recreated) throw new Error(recreated.error);
		expect(recreated.sid).toBe(profile.sid);
		expect(deleteAppContainerProfile(profile.name)).toBe(true);
	});

	test("derivation is deterministic for a name this user never created", () => {
		// It is a hash of the name, not a lookup: this is why a grant naming
		// the SID is stable across runs, and why deleting a profile makes a
		// stale grant reusable-by-name rather than inert.
		const name = appContainerProfileName(`G:\\labunbun-never-${process.pid}`);
		const first = deriveAppContainerSid(name);
		const second = deriveAppContainerSid(name);
		expect(first).toMatch(/^S-1-15-2-/);
		expect(second).toBe(first);
	});

	test("deleting a profile that was never there is success, not failure", () => {
		expect(deleteAppContainerProfile(`labunbun-never-created-${process.pid}`)).toBe(true);
	});
});

describeWindows("a confined process", () => {
	test("runs a command and brings back its output and exit code", () => {
		const workspace = `G:\\labunbun-run-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			const echo = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c echo confined-hello');
			expect(echo.error).toBeUndefined();
			expect(echo.exitCode).toBe(0);
			expect(echo.killed).toBe(false); // it exited on its own; nothing killed it
			expect(echo.stdout).toContain("confined-hello");

			const failed = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c exit 7');
			expect(failed.exitCode).toBe(7);

			// The working directory is honoured: %CD% inside the child is the
			// directory handed in, which is what a workspace-write session needs
			// for every relative path a command uses.
			const cwd = process.env.TEMP ?? "C:\\Windows\\Temp";
			const inWorkspace = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c cd', { cwd });
			expect(inWorkspace.stdout.replace(/\r?\n/g, "").toLowerCase()).toBe(cwd.toLowerCase());
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	});

	test("an environment block reaches the child, which is what makes PATH work", () => {
		// The child inherits nothing: CreateProcessW is handed a block this
		// module builds, and CREATE_UNICODE_ENVIRONMENT is what makes the
		// kernel read those bytes as the UTF-16 they are. Measured when the
		// flag was missing: the same block read through the ANSI code page is
		// interleaved NULs to the child's CRT, and every command fails with
		// 203 from CreateProcessW — the flag and the block stand or fall
		// together, so the test carries both.
		//
		// The block is built the way production builds it — process.env with
		// one marker added — and that is not incidental. A block without
		// LOCALAPPDATA fails this spawn with 203 before any command runs
		// (measured; see the note on `confinedEnvBlock`), so a hand-built
		// minimal block would test the quoting and nothing else. The marker
		// is what proves the *content* crossed: `echo %LBB_PROBE%` prints the
		// literal text if the variable never arrived.
		const workspace = `G:\\labunbun-env-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			const echoed = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c echo %LBB_PROBE%', {
				env: confinedEnvBlock({ ...process.env, LBB_PROBE: "block-delivered" } as Record<string, string>),
			});
			expect(echoed.error).toBeUndefined();
			expect(echoed.exitCode).toBe(0);
			expect(echoed.stdout).toContain("block-delivered");
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	});

	test("a timeout kills the command rather than leaving it running", () => {
		const workspace = `G:\\labunbun-timeout-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			// A busy loop, not `ping` or `timeout`: the container has no
			// network stack at all (loopback included), and timeout.exe refuses
			// to run with a pipe for stdin. The loop also fills the output
			// pipe, which makes the test exercise kill-then-drain on a full
			// pipe — the shape a chatty command that outlives its budget has.
			const hung = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c for /l %i in (1,1,2000000) do rem', {
				timeoutMs: 1500,
			});
			expect(hung.error).toContain("did not exit within 1500ms");
			expect(hung.killed).toBe(true); // this run ended the child, not the child ending
			expect(hung.stdout.length).toBeGreaterThan(1024);
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	});

	test("output streams while the command runs, not in one dump after it exits", () => {
		// The live preview a shell user expects. A chatty command that outlives
		// its budget is the one shape that proves it: every byte the pump
		// collected arrived during the run, and a single post-mortem dump would
		// be one chunk holding the whole output.
		const workspace = `G:\\labunbun-stream-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			const chunks: string[] = [];
			const hung = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c for /l %i in (1,1,2000000) do rem', {
				timeoutMs: 800,
				onStdout: (chunk) => chunks.push(chunk),
			});
			expect(hung.error).toContain("did not exit within 800ms");
			expect(chunks.length).toBeGreaterThan(1);
			expect(chunks.join("")).toBe(hung.stdout);
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	});

	test("an abort kills the child and settles the run early", () => {
		const workspace = `G:\\labunbun-abort-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			// The abort fires from the first output callback, not a timer:
			// runConfined is synchronous — its FFI waits hold the event loop —
			// so a setTimeout would not run until the run had already finished,
			// which would test the default timeout instead of the abort. That
			// is how this test first hung: it sat out the full 600s budget.
			const controller = new AbortController();
			const startedAt = Date.now();
			let fired = false;
			const hung = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c for /l %i in (1,1,20000000) do rem', {
				signal: controller.signal,
				onStdout: () => {
					if (fired) return;
					fired = true;
					controller.abort();
				},
			});
			const elapsed = Date.now() - startedAt;
			expect(fired).toBe(true); // the callback ran, so this was an abort and not a coincidence
			expect(hung.killed).toBe(true);
			expect(hung.error).toContain("aborted");
			// The loop alone would run for minutes; the run ended seconds after
			// it started, and far inside the default budget.
			expect(elapsed).toBeLessThan(30_000);
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	});

	test("a timeout ends the grandchildren the command left running", async () => {
		// The shape the timeout kill exists for: the command starts a detached
		// grandchild that outlives it, and killing only the direct child leaves
		// that grandchild writing — holding a file, a port, or the inherited
		// pipes. The heartbeat is the witness: the grandchild writes it from
		// inside the container, so content in the file proves the grandchild
		// existed, and its silence after the return proves the kill reached it.
		const workspace = `${process.env.LOCALAPPDATA}\\Temp\\ac-tree-${process.pid}`;
		execSync(`cmd /c if exist "${workspace}" rmdir /s /q "${workspace}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${workspace}"`, { stdio: "ignore" });
		const heartbeat = join(workspace, "heartbeat.txt");
		// Progress markers for a run whose heartbeat never appears: they
		// separate "the container cannot run the batch" from "the batch cannot
		// spawn a grandchild". `spawned:` prefixes the errorlevel because a bare
		// `echo %errorlevel%>` becomes `echo 0>` when the value is 0, which cmd
		// reads as a handle redirection and prints "ECHO is off." into an empty
		// file.
		const startedFile = join(workspace, "parent.started");
		const spawnedFile = join(workspace, "parent.spawned");
		// The grandchild is a plain batch, not PowerShell. The earlier version of
		// this row launched PowerShell and waited fifteen seconds for the pid it
		// was to write; on GitHub's `windows-latest` the parent's `start` line
		// returned yet no pid ever appeared (runs 43003129675, 43008267282,
		// 43013481627). cmd is already proven to run in the container by the
		// direct child, so the grandchild is cmd too and the row no longer
		// depends on PowerShell starting there. The ping spaces the beats about
		// a second apart, which keeps the file small without making the beats
		// rarer than the observation window below.
		writeFileSync(
			join(workspace, "grandchild.cmd"),
			["@echo off", ":beat", 'echo beat>>"%~dp0heartbeat.txt"', "ping -n 2 127.0.0.1 >nul 2>&1", "goto beat"].join(
				"\r\n",
			),
		);
		// The parent spins forever, so the deadline always lands while it is
		// alive and still the grandchild's ancestor. The `call` form matches the
		// outer invocation: a batch handed to `cmd /c` as its direct target is
		// refused inside the container with "Access is denied".
		writeFileSync(
			join(workspace, "parent.cmd"),
			[
				"@echo off",
				'echo started>"%~dp0parent.started"',
				'start "" /b "C:\\Windows\\System32\\cmd.exe" /d /s /c "call "%~dp0grandchild.cmd""',
				'echo spawned:%errorlevel%>"%~dp0parent.spawned"',
				":spin",
				"goto spin",
			].join("\r\n"),
		);
		const grant = acquireWorkspaceGrant(workspace);
		expect(grant.error).toBeUndefined();
		const profile = grant.profile as AppContainerProfile;
		try {
			// The budget is not the assertion, but the grandchild has to exist
			// before the deadline can prove that killing the tree reached it: the
			// parent spawns it in its first line and then spins, so this only has
			// to outlast the container's own startup (a few hundred milliseconds
			// in the local measurements). Ten seconds is generous for that and
			// ends the row well inside the test's own 30-second cap.
			const budgetMs = 10_000;
			const timedOut = runConfined(
				profile,
				`"C:\\Windows\\System32\\cmd.exe" /d /s /c "call "${join(workspace, "parent.cmd")}""`,
				{ cwd: workspace, timeoutMs: budgetMs },
			);
			expect(timedOut.error).toContain(`did not exit within ${budgetMs}ms`);
			expect(timedOut.killed).toBe(true);

			const beatsAtReturn = existsSync(heartbeat) ? readFileSync(heartbeat).length : 0;
			if (beatsAtReturn === 0) {
				// A missing heartbeat means the grandchild never ran, not that
				// the kill failed. Carry the batch's progress into the failure,
				// so the next reader does not have to reproduce it on CI.
				const progress = existsSync(spawnedFile)
					? `parent.cmd started and its start line returned "${readFileSync(spawnedFile, "utf8").trim()}"`
					: existsSync(startedFile)
						? "parent.cmd started but its start line never returned"
						: "parent.cmd never ran inside the container";
				throw new Error(
					`the grandchild never wrote a heartbeat (${progress}); ` +
						`stdout: ${JSON.stringify(timedOut.stdout)}; stderr: ${JSON.stringify(timedOut.stderr)}`,
				);
			}
			// An empty heartbeat would let "stopped growing" pass over a
			// grandchild that never started, which is why the read above must be
			// non-empty. Against one beat a second, a live grandchild cannot stay
			// silent for this window.
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			expect(readFileSync(heartbeat).length).toBe(beatsAtReturn);
		} finally {
			releaseWorkspaceGrant(workspace);
			deleteAppContainerProfile(profile.name);
			execSync(`cmd /c if exist "${workspace}" rmdir /s /q "${workspace}"`, { stdio: "ignore" });
		}
	}, 30_000);

	test("the child actually runs as the container identity, not as this user", () => {
		// The one confinement assertion that does not need a grant. A process
		// in an AppContainer carries the LOW mandatory integrity label and a
		// token whose user groups are deny-only; a child created without the
		// security-capabilities attribute would show Medium Mandatory Level
		// and its groups enabled. Deleting that attribute from the spawner
		// leaves every other assertion green — this is the one that reddens.
		//
		// The working directory is `System32` because a container cannot enter
		// a directory it holds no grant for ("The current directory is
		// invalid"), and this test holds no grant on purpose.
		const workspace = `G:\\labunbun-identity-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			const who = runConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c whoami /groups', {
				cwd: "C:\\Windows\\System32",
			});
			expect(who.error).toBeUndefined();
			expect(who.stdout).toContain("Low Mandatory Level");
			expect(who.stdout).not.toContain("Medium Mandatory Level");
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	});

	test("a command that writes nowhere outside its grant is all a confined run can do", () => {
		// Measured, and the reason the grant half must ship before this backend
		// is wired into the tool path: with no ACL grant the container cannot
		// read the workspace at all, so a real command would fail closed here.
		const workspace = `G:\\labunbun-nogrant-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			const result = runConfined(
				profile,
				'"C:\\Windows\\System32\\cmd.exe" /c if exist C:\\Windows\\win.ini echo seen',
			);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("seen");
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	});

	test("the handle-based spawn streams output and settles exactly once, exit before close", async () => {
		// The background runner in miniature: nothing blocks the caller, the
		// output arrives on data listeners, and the end is the pair a Node child
		// reports — `exit` then `close`, each exactly once, after the drain. A
		// pump that dropped the tail or a finish that fired twice would break
		// some caller's completion logic; this is where that is visible.
		const workspace = `G:\\labunbun-bg-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			const child = spawnConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c echo bg-confined-hello');
			if ("error" in child) throw new Error(child.error);
			expect(child.pid).toBeGreaterThan(0);
			const chunks: string[] = [];
			child.stdout.on("data", (chunk) => chunks.push(chunk));
			let exits = 0;
			let closes = 0;
			let closeSeenBeforeExit = false;
			child.on("close", () => {
				closes += 1;
			});
			child.on("exit", () => {
				exits += 1;
				closeSeenBeforeExit = closes > 0;
			});
			const exited = new Promise<number>((resolve) => child.once("exit", (code) => resolve(code)));
			const closed = new Promise<number>((resolve) => child.once("close", (code) => resolve(code)));
			expect(await exited).toBe(0);
			expect(await closed).toBe(0);
			expect(exits).toBe(1);
			expect(closes).toBe(1);
			expect(closeSeenBeforeExit).toBe(false);
			expect(chunks.join("")).toContain("bg-confined-hello");
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	}, 30_000);

	test("kill ends a live child through the handle, and the end still arrives", async () => {
		// The backstop the shell manager calls behind its pid-tree kill. The
		// busy loop is the same in-container sleeper the timeout test uses:
		// without the kill it runs for minutes, so a close that arrives seconds
		// in is the kill, not a coincidence.
		const workspace = `G:\\labunbun-bgkill-${process.pid}`;
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		try {
			const child = spawnConfined(profile, '"C:\\Windows\\System32\\cmd.exe" /c for /l %i in (1,1,20000000) do rem');
			if ("error" in child) throw new Error(child.error);
			const completed = new Promise<number>((resolve) => child.once("close", resolve));
			const startedAt = Date.now();
			child.kill();
			const code = await completed;
			expect(code).not.toBe(0);
			expect(Date.now() - startedAt).toBeLessThan(10_000);
			// A second kill after the end is a no-op on a closed handle, not a crash.
			child.kill();
		} finally {
			deleteAppContainerProfile(profile.name);
		}
	}, 30_000);

	test("availability reports honestly on every platform", () => {
		if (process.platform === "win32") expect(appContainerAvailable()).toBe(true);
		else expect(appContainerAvailable()).toBe(false);
	});
});

describeWindows("the protected directory inside a grant", () => {
	// The allow-side narrowing, against the machine it describes. Every
	// judgement is made by the container child — a read that must survive
	// (the narrowing is read+execute, not a refusal of everything) and writes
	// that must fail with the file system as the witness, not an exit code —
	// and by `icacls`, for the DACL a release must leave exactly as it found
	// it.
	const workspace = `${process.env.LOCALAPPDATA}\\Temp\\ac-protected-ws-${process.pid}`;
	const gitDir = `${workspace}\\.git`;

	function refresh(): AppContainerProfile {
		execSync(`cmd /c if exist "${workspace}" rmdir /s /q "${workspace}"`, { stdio: "ignore" });
		execSync(`cmd /c mkdir "${gitDir}"`, { stdio: "ignore" });
		writeFileSync(`${gitDir}\\config`, "[core]\n");
		const profile = ensureAppContainerProfile(workspace);
		if ("error" in profile) throw new Error(profile.error);
		return profile;
	}

	function icaclsOf(path: string): string {
		return execSync(`icacls "${path}"`, { encoding: "utf8" });
	}

	function cleanup(): void {
		execSync(`cmd /c if exist "${workspace}" rmdir /s /q "${workspace}"`, { stdio: "ignore" });
		deleteAppContainerProfile(appContainerProfileName(workspace));
	}

	test("the child reads .git, cannot write it, and release restores the DACL byte for byte", () => {
		const profile = refresh();
		try {
			const before = icaclsOf(gitDir);
			const grant = acquireWorkspaceGrant(workspace, false, [], [], [gitDir]);
			expect(grant.error).toBeUndefined();
			try {
				const read = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${gitDir}\\config"`, {
					cwd: workspace,
				});
				expect(read.exitCode).toBe(0);
				expect(read.stdout).toContain("[core]");

				// Append, create, and delete, judged by the file system: `&&
				// exit 42` runs even when the redirection fails, so the exit
				// code alone would be no witness.
				const append = runConfined(
					profile,
					`"C:\\Windows\\System32\\cmd.exe" /c echo x >> "${gitDir}\\config" && exit 42`,
					{ cwd: workspace },
				);
				expect(append.exitCode).not.toBe(42);
				expect(readFileSync(`${gitDir}\\config`, "utf8")).toBe("[core]\n");

				const create = runConfined(
					profile,
					`"C:\\Windows\\System32\\cmd.exe" /c echo x > "${gitDir}\\evil.txt" && exit 42`,
					{ cwd: workspace },
				);
				expect(create.exitCode).not.toBe(42);
				expect(existsSync(`${gitDir}\\evil.txt`)).toBe(false);

				// `del` is judged by the file system, not by `&& exit 42`: under a
				// token carrying the sandbox capability, cmd's `del` prints the path
				// and leaves ERRORLEVEL at 0 even though the delete was refused (the
				// file stays put, measured) — the same "Access is denied." line as a
				// token without one. The file surviving unchanged is the real witness.
				runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c del "${gitDir}\\config"`, {
					cwd: workspace,
				});
				expect(existsSync(`${gitDir}\\config`)).toBe(true);
				expect(readFileSync(`${gitDir}\\config`, "utf8")).toBe("[core]\n");

				// The host keeps full access through its own ACE: the
				// narrowing moved the container SID's mask, nothing else.
				writeFileSync(`${gitDir}\\host.txt`, "host\n");
				rmSync(`${gitDir}\\host.txt`);
			} finally {
				releaseWorkspaceGrant(workspace, false);
			}
			// Byte for byte: the listing this directory carried before the
			// grant — the same judgement the system-directory row makes,
			// applied to the one directory this feature writes to.
			expect(icaclsOf(gitDir)).toBe(before);

			// And the released read is refused again: the original list went
			// back, the sweep removed the grant's ACE, and the child has
			// nothing left on this path.
			const released = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${gitDir}\\config"`, {
				cwd: "C:\\Windows\\System32",
			});
			expect(released.exitCode).not.toBe(0);
			expect(released.stdout).not.toContain("[core]");
		} finally {
			cleanup();
		}
	});

	test("ten acquire and release rounds leave the narrowed DACL where they found it", () => {
		// The failure this pins is inheritance re-fusion: each release
		// un-protects the DACL while the grant's ACE is still in place, and
		// each acquire re-propagates that ACE into `.git` before narrowing it
		// again. A kernel that appended a second copy of an inherited ACE
		// instead of matching the one present would grow the listing a line
		// per round; ten rounds make that visible.
		refresh();
		try {
			const before = icaclsOf(gitDir);
			for (let round = 0; round < 10; round++) {
				const grant = acquireWorkspaceGrant(workspace, false, [], [], [gitDir]);
				expect(grant.error).toBeUndefined();
				expect(releaseWorkspaceGrant(workspace, false)).toBeNull();
			}
			expect(icaclsOf(gitDir)).toBe(before);
		} finally {
			cleanup();
		}
	});

	test("a protected directory created after the first acquire is narrowed when the next command joins", () => {
		// The joined-grant shape: the first command names a nested repository
		// before it exists, so the narrowing skips it; the container's
		// inheritable full-mask ACE is already on the workspace and lands on the
		// directory the moment the repository is created. A second command
		// re-scans the policy, sees the new `.git`, and joins the open grant —
		// which must narrow it rather than answer `refs++` and reuse a grant
		// that never protected it.
		const profile = refresh();
		const nestedGit = `${workspace}\\vendor\\.git`;
		try {
			execSync(`cmd /c if exist "${workspace}\\vendor" rmdir /s /q "${workspace}\\vendor"`, { stdio: "ignore" });
			// First acquire: the path is in the policy but does not exist yet.
			const first = acquireWorkspaceGrant(workspace, false, [], [], [nestedGit]);
			expect(first.error).toBeUndefined();
			try {
				// The repository appears while the grant is open; the host creates
				// it, exactly as a clone or a submodule update would.
				execSync(`cmd /c mkdir "${nestedGit}"`, { stdio: "ignore" });
				writeFileSync(`${nestedGit}\\config`, "[core]\n");
				const second = acquireWorkspaceGrant(workspace, false, [], [], [nestedGit]);
				expect(second.error).toBeUndefined();
				// The file system is the witness, not the exit code: `&& exit 42`
				// runs even when the redirection is refused.
				const write = runConfined(
					profile,
					`"C:\\Windows\\System32\\cmd.exe" /c echo x > "${nestedGit}\\evil.txt" && exit 42`,
					{ cwd: workspace },
				);
				expect(write.exitCode).not.toBe(42);
				expect(existsSync(`${nestedGit}\\evil.txt`)).toBe(false);
				// Read+execute survives: the child must still read the repository
				// it is protected from editing.
				const read = runConfined(profile, `"C:\\Windows\\System32\\cmd.exe" /c type "${nestedGit}\\config"`, {
					cwd: workspace,
				});
				expect(read.exitCode).toBe(0);
				expect(read.stdout).toContain("[core]");
			} finally {
				expect(releaseWorkspaceGrant(workspace, false)).toBeNull(); // the first reference
			}
			expect(releaseWorkspaceGrant(workspace, false)).toBeNull(); // the last
		} finally {
			execSync(`cmd /c if exist "${workspace}\\vendor" rmdir /s /q "${workspace}\\vendor"`, { stdio: "ignore" });
			cleanup();
		}
	});

	test("a protected path outside the grant fails the whole acquire, leaving no ACE behind", () => {
		// The narrowing runs after the grants and inside the same
		// all-or-nothing rule: a bad protected path must roll the written
		// ACEs back, not leave a grant whose protection half never landed.
		refresh();
		const outside = `${process.env.LOCALAPPDATA}\\Temp\\ac-protected-outside-${process.pid}`;
		try {
			execSync(`cmd /c mkdir "${outside}"`, { stdio: "ignore" });
			const before = icaclsOf(workspace);
			const grant = acquireWorkspaceGrant(workspace, false, [], [], [outside]);
			expect(grant.error).toContain("outside every grant root");
			// The rollback is asserted where it is observable: the workspace
			// listing is back to what it was, so no ACE survived the failure.
			expect(icaclsOf(workspace)).toBe(before);
		} finally {
			execSync(`cmd /c if exist "${outside}" rmdir /s /q "${outside}"`, { stdio: "ignore" });
			cleanup();
		}
	});
});
