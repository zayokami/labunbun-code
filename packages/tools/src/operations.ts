/**
 * Operations abstraction — the FS/exec backend behind every built-in tool.
 *
 * Tools depend on these interfaces rather than node:fs/Bun.spawn directly,
 * which makes them unit-testable with in-memory fakes and lets a future
 * remote/container backend slot in without touching tool logic.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, createReadStream, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import type { SandboxPolicy } from "@labunbun/agent";
import { createStreamCapture, nextSpillPath } from "./output-capture.ts";
import { killProcessTree } from "./process-tree.ts";
import {
	acquireWorkspaceGrant,
	applyAppContainerEnv,
	canonicalPathForChild,
	confinedCommandLine,
	confinedEnvBlock,
	confinedPowerShellArgv,
	confinedProgramName,
	containerCanExecute,
	containerShellRefusal,
	DEFAULT_GRANT_LINGER_MS,
	ensureSandboxAncestorAccess,
	flushIdleWorkspaceGrants,
	releaseWorkspaceGrant,
	runConfined,
} from "./sandbox/appcontainer.ts";
import type { UnixBridge } from "./sandbox/bridge.ts";
import {
	detectRuntime,
	resolveSandboxExecution,
	type SandboxBackend,
	type SandboxRuntime,
	sandboxBackendFor,
} from "./sandbox/index.ts";
import { type NetworkProxy, portsOf, startNetworkProxy } from "./sandbox/proxy.ts";
import { encodeRelayConfig, relayRuntime } from "./sandbox/relay.ts";
import { feedSeccompFilter, SECCOMP_FD, seccompCommandFilter, seccompFilter } from "./sandbox/seccomp.ts";
import { seccompExecArgv } from "./sandbox/seccomp-exec.ts";
import {
	installRootOf,
	isFileSync,
	pathCandidates,
	remapProgramPath,
	remapToolchainEnv,
	remapToolchainText,
	resolveProgramOnPath,
} from "./sandbox/toolchain-roots.ts";
import { type ShellKind, shellKindOf } from "./shell-kind.ts";

export type { SandboxExecution } from "./sandbox/index.ts";

export interface FileStat {
	size: number;
	isFile: boolean;
	isDirectory: boolean;
	mtimeMs: number;
}

export interface DirentInfo {
	name: string;
	isFile: boolean;
	isDirectory: boolean;
}

export interface FileSystemOperations {
	readTextFile(path: string, encoding?: BufferEncoding): Promise<string>;
	/**
	 * Optional streaming reader for bounded large-file reads. When present, Read
	 * scans huge files in chunks without materializing the whole file or every
	 * line; backends without it keep the readTextFile fallback.
	 */
	readTextChunks?(path: string, encoding?: BufferEncoding): AsyncIterable<string>;
	writeTextFile(path: string, content: string): Promise<void>;
	/** Write atomically-ish: temp file + rename (best effort on Windows). */
	writeTextFileAtomic(path: string, content: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	stat(path: string): Promise<FileStat>;
	readdir(path: string): Promise<DirentInfo[]>;
	mkdir(path: string, recursive?: boolean): Promise<void>;
	deleteFile(path: string): Promise<void>;
	move(from: string, to: string): Promise<void>;
}

// Long-form design notes: docs/dev/tools.md
/** How much of each captured stream stays in memory: a head and a tail of this many characters. */
const CAPTURE_HEAD_CHARS = 30_000;
const CAPTURE_TAIL_CHARS = 30_000;

/** How long a killed POSIX child gets to honour `SIGTERM` before the tree kill escalates to `SIGKILL`. */
const KILL_ESCALATE_MS = 250;

/**
 * The exit code a shell would report for a child a signal ended: 128 plus the
 * signal number. Node reports `code: null` in that case, and zero said the
 * command succeeded. A null signal as well — a `close` whose child never
 * reported either — has no number to add, so it reports the ordinary failure 1.
 */
/** Signal a POSIX process group (the child is spawned detached) or fall back to its pid. */
export function signalPosixProcessTree(pid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		try {
			process.kill(pid, signal);
			return true;
		} catch {
			return false;
		}
	}
}

export function signalExitCode(signal: NodeJS.Signals | null): number {
	if (signal === null) return 1;
	return 128 + (constants.signals[signal] ?? 0);
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	/**
	 * The exit code, or `null` for a call that ended without the command ending —
	 * a process handed over at its timeout. A decoy `0` here would say the
	 * command succeeded, and what it went on to do is the adopter's to report.
	 */
	exitCode: number | null;
	killed: boolean;
	/**
	 * True when the timeout elapsed and the caller's `onTimeout` took the live
	 * process over instead of the timeout killing it. `exitCode` is `null` then.
	 */
	handedOff?: boolean;
	// Long-form design notes: docs/dev/tools.md
	/** Set when the output outgrew the capture bound and the whole stream went to a file. */
	spill?: { path: string; chars: number };
	/**
	 * What confined this run, when anything did: the resolver's own kind for the
	 * policy the caller passed, so a surface can say which backend produced a
	 * result instead of re-deriving it from the machine. Absent when nothing
	 * confined the run — an unrestricted policy, or a refusal that returned
	 * before any process was started.
	 */
	sandboxBackend?: SandboxBackend;
}

/**
 * A spawn a host performs itself, shaped by the policy.
 *
 * The same fields a `child_process` spawn takes, because the callers that
 * send these through {@link ExecOperations.confineSpawn} — the MCP stdio
 * transport, the hook runner — own their spawn and only borrow the wrapping
 * `exec` would have done.
 */
export interface SpawnSpec {
	command: string;
	args: string[];
	/** What the policy adds to the environment, not the environment itself. */
	env?: Record<string, string>;
	cwd?: string;
}

/** @see {@link ExecOperations.confineSpawn} */
export type SpawnConfiner = (spawn: SpawnSpec) => Promise<SpawnSpec>;

/** A live process, handed to the caller at the moment its wait expired. */
export interface ExecHandoff {
	child: ChildProcess;
	/** Kills the whole process tree — the same function the timeout would have called. */
	killTree: () => void;
	/** When the process was spawned; elapsed time counts from here, not from the handoff. */
	startedAt: number;
	/**
	 * What the command had printed by the moment of the handoff — bounded text
	 * when the call had a capture (`spillDir`), with `ExecResult.spill` naming
	 * where the rest went; the adopter opens its log with exactly these.
	 */
	stdout: string;
	stderr: string;
}

export interface ExecOperations {
	/**
	 * Run a command line through the platform shell. Streams decoded output
	 * chunks to `onOutput` when provided. Never throws on non-zero exit.
	 */
	exec(options: {
		command: string;
		cwd: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		env?: Record<string, string>;
		onOutput?: (chunk: string) => void;
		// Long-form design notes: docs/dev/tools.md
		/** Take the process over when `timeoutMs` elapses, instead of killing it. */
		onTimeout?: (handoff: ExecHandoff) => void;
		// Long-form design notes: docs/dev/tools.md
		/** A confinement policy to put around the shell, or `undefined` for none. */
		sandbox?: SandboxPolicy;
		// Long-form design notes: docs/dev/tools.md
		/** Where a command's output goes once it outgrows the in-memory capture; presence turns the capture on. */
		spillDir?: string;
	}): Promise<ExecResult>;

	// Long-form design notes: docs/dev/tools.md
	/** The proxy variables a child under `policy` needs, or `undefined` when the policy confines no network. */
	networkEnvFor?(policy: SandboxPolicy): Promise<Record<string, string> | undefined>;

	// Long-form design notes: docs/dev/tools.md
	/**
	 * The loopback ports a running proxy for `policy` listens on, or `undefined`
	 * when no proxy runs. The macOS profile names them one rule at a time — it
	 * denies every route off the machine except these — so the caller that
	 * builds the argv needs them before the spawn, from the same listener
	 * `networkEnvFor` hands out variables for.
	 */
	networkPortsFor?(policy: SandboxPolicy): Promise<readonly number[] | undefined>;

	// Long-form design notes: docs/dev/tools.md
	/**
	 * The host side of the Linux loopback bridge a running proxy for `policy`
	 * publishes, or `undefined` when none runs. The bwrap wrapper names the
	 * bridge's sockets before the spawn, the same way the macOS profile names
	 * the ports — from the same listener `networkEnvFor` hands out variables
	 * for.
	 */
	networkBridgeFor?(policy: SandboxPolicy): Promise<UnixBridge | undefined>;

	// Long-form design notes: docs/dev/tools.md
	/**
	 * The wrapping `exec` would put around a command line, delivered as a spawn
	 * spec for a caller that owns its own spawn — the MCP stdio transport, the
	 * hook runner. Same resolver, same proxy, same order as `exec`; the callers
	 * that cannot take a wrapper back get the plain spec with the proxy
	 * variables still added, which is what an unconfined `exec` hands its child
	 * too. `env` carries only what the policy adds — the caller merges it onto
	 * its own environment, which is a whitelist for one caller and `process.env`
	 * for the other.
	 */
	confineSpawn?(options: {
		policy: SandboxPolicy;
		command: string;
		args?: readonly string[];
		env?: Record<string, string>;
		cwd?: string;
	}): Promise<SpawnSpec>;

	// Long-form design notes: docs/dev/tools.md
	/** What confines commands run through here, when this implementation knows. */
	readonly sandboxBackend?: SandboxBackend;
	/**
	 * Why the Windows container probe declined, when it declined and this
	 * implementation knows. Carried beside the backend for the same reason the
	 * backend is carried: "not selected" without the machine's own why is the
	 * half a user cannot act on.
	 */
	readonly appContainerReason?: string;
}

export type Operations = FileSystemOperations & ExecOperations;

// ---------------------------------------------------------------------------
// Default implementations
// ---------------------------------------------------------------------------

export class NodeFileSystemOperations implements FileSystemOperations {
	async readTextFile(path: string, encoding: BufferEncoding = "utf8"): Promise<string> {
		return readFile(path, encoding);
	}

	async *readTextChunks(path: string, encoding: BufferEncoding = "utf8"): AsyncGenerator<string> {
		const stream = createReadStream(path, { encoding, highWaterMark: 64 * 1024 });
		try {
			for await (const chunk of stream) yield chunk as string;
		} finally {
			stream.destroy();
		}
	}

	async writeTextFile(path: string, content: string): Promise<void> {
		await writeFile(path, content, "utf8");
	}

	async writeTextFileAtomic(path: string, content: string): Promise<void> {
		// A predictable name beside a writable target is a redirect target: a
		// process that can write the directory can pre-create
		// `${path}.lbb-tmp-<clock>` as a link, and a plain open follows it. `wx`
		// refuses anything already at the name, the random suffix makes the name
		// unguessable in the first place, and 0600 keeps the content private while
		// it waits beside the target.
		const tmp = `${path}.lbb-tmp-${randomBytes(8).toString("hex")}`;
		await writeFile(tmp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
		let lastError: unknown;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				await rename(tmp, path);
				return;
			} catch (error) {
				lastError = error;
				// A transient lock on Windows can clear after a short pause; retrying
				// the atomic replace is always safer than truncating the target.
				if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
			}
		}
		// Never fall back to an in-place write: a failure partway through that
		// would destroy the original file. Leave the target untouched, remove the
		// temp sibling, and report the rename error.
		await unlink(tmp).catch(() => {});
		throw lastError instanceof Error ? lastError : new Error(`Could not replace ${path}`);
	}

	async exists(path: string): Promise<boolean> {
		try {
			await access(path);
			return true;
		} catch {
			return false;
		}
	}

	async stat(path: string): Promise<FileStat> {
		const s = await stat(path);
		return { size: s.size, isFile: s.isFile(), isDirectory: s.isDirectory(), mtimeMs: s.mtimeMs };
	}

	async readdir(path: string): Promise<DirentInfo[]> {
		const entries = await readdir(path, { withFileTypes: true });
		return entries.map((e) => ({ name: e.name, isFile: e.isFile(), isDirectory: e.isDirectory() }));
	}

	async mkdir(path: string, recursive = true): Promise<void> {
		await mkdir(path, { recursive });
	}

	async deleteFile(path: string): Promise<void> {
		await unlink(path);
	}

	async move(from: string, to: string): Promise<void> {
		await rename(from, to);
	}
}

// Long-form design notes: docs/dev/tools.md
/** Whether a `bash.exe` found on PATH is Windows' own WSL launcher. */
function isWindowsBash(path: string): boolean {
	const normalized = path.toLowerCase().replace(/\//g, "\\");
	const systemRoot = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
	if (normalized.startsWith(`${systemRoot.toLowerCase().replace(/\//g, "\\")}\\system32\\`)) return true;
	return normalized.includes("\\microsoft\\windowsapps\\");
}

/**
 * A `bash.exe` that ships with a Git install found through its own `git.exe`.
 *
 * Git for Windows puts `bash.exe` under `bin\` and `usr\bin\`, and puts only
 * `cmd\` — which holds `git.exe` alone — on PATH, so looking for `bash.exe`
 * along PATH misses an install that is plainly there. The install root is
 * what the PATH entry belongs to, and both bash locations are probed under
 * it. `exists` is injectable so the search can be pinned in a test without
 * depending on what this machine has installed.
 */
export function bashFromGitOnPath(
	pathValue: string = process.env.PATH ?? "",
	exists: (path: string) => boolean = isFileSync,
): string | undefined {
	const explored = new Set<string>();
	for (const git of pathCandidates("git.exe", pathValue)) {
		const root = installRootOf(git);
		if (root === null) continue;
		const base = root.endsWith("\\") ? root : `${root}\\`;
		const key = base.toLowerCase();
		if (explored.has(key)) continue;
		explored.add(key);
		for (const bash of [`${base}bin\\bash.exe`, `${base}usr\\bin\\bash.exe`]) {
			if (exists(bash)) return bash;
		}
	}
	return undefined;
}

// Long-form design notes: docs/dev/tools.md
/** A shell and the arguments that make it run one command line. */
export interface ShellResolution {
	command: string;
	args: (cmd: string) => string[];
	/**
	 * The grammar of `args`, filled by `detectShell`. Hand-made resolutions in
	 * tests may omit it; nothing on the spawn path reads it.
	 */
	kind?: ShellKind;
	/** Set for cmd.exe only: it parses its own command line, so the spawn uses shell mode. */
	cmdExe?: true;
}

/** `detectShell`'s answer: the kind is always there, because the tool text reads it. */
export interface ResolvedShell extends ShellResolution {
	kind: ShellKind;
}

/** `root\rest`, with a trailing separator on the root normalised away. */
function underRoot(root: string, rest: string): string {
	return `${root.replace(/[\\/]+$/, "")}\\${rest}`;
}

/**
 * The script PowerShell runs for one tool call.
 *
 * `-Command` takes the whole command as one argv item; PowerShell's parser
 * leaves backslashes and quotes alone there, unlike cmd's (measured on Windows
 * PowerShell 5.1 and PowerShell 7.4). The prefix fixes what the shell would
 * otherwise decide from the machine: output is UTF-8 whatever the console code
 * page is, and progress records stay off stderr.
 *
 * The error preference stays at its default (`Continue`). `Stop` was tried and
 * measured: on Windows PowerShell 5.1 it turns the first stderr line of any
 * native program run with `2>&1` into a terminating `NativeCommandError`, so
 * `git push 2>&1; echo after` died before `after` and a successful `git fetch
 * 2>&1` failed. The exit code follows the last statement instead, the way a
 * shell's does. `$?` is false for a failed last statement. A native program's
 * own code is returned then — `powershell -Command "cmd /c exit 3"` alone
 * answers 1, and a test runner's code is information the model needs — but only
 * when that statement failed: a `$LASTEXITCODE` left by an earlier command is
 * not the answer for a later one that succeeded. A failed statement with no
 * native code to return is a cmdlet error and exits 1, except on 5.1, where
 * `native 2>&1` leaves `$?` false for a program that exited 0 after writing to
 * stderr; the newest error record names that case (`NativeCommandError*`).
 */
export function powershellScript(command: string): string {
	return [
		"$ProgressPreference = 'SilentlyContinue'",
		"try { $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}",
		command,
		"if (-not $?) {",
		"if ($LASTEXITCODE) { exit $LASTEXITCODE }",
		"if ($Error.Count -eq 0 -or $Error[0].FullyQualifiedErrorId -notlike 'NativeCommandError*') { exit 1 }",
		"}",
		"exit 0",
	].join("\n");
}

/** A resolution whose argument shape follows the program's own name. */
export function resolveShell(program: string, platform: NodeJS.Platform = process.platform): ResolvedShell {
	const kind = shellKindOf(program);
	if (kind === "powershell") {
		return {
			command: program,
			kind,
			args: (cmd) => ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershellScript(cmd)],
		};
	}
	if (kind === "cmd") {
		return { command: program, kind, args: (cmd) => ["/d", "/s", "/c", cmd], cmdExe: true };
	}
	return { command: program, kind, args: (cmd) => [platform === "win32" ? "-lc" : "-c", cmd] };
}

/**
 * A value the user named, resolved to an existing executable. The name may be
 * absolute or a bare program name; a bare one is looked up on PATH the way the
 * platform spells it. `LBB_SHELL_PATH` is the name to document; the older
 * `LBB_BASH_PATH` stays an alias so existing setups keep working.
 */
function configuredShell(env: NodeJS.ProcessEnv): string | undefined {
	const value = env.LBB_SHELL_PATH ?? env.LBB_BASH_PATH;
	if (value === undefined || value === "") return undefined;
	if (value.includes("\\") || value.includes("/")) return isFileSync(value) ? value : undefined;
	const pathValue = env.PATH ?? env.Path ?? "";
	if (process.platform === "win32") {
		// PATHEXT is the reason a user may name `pwsh` and mean `pwsh.exe`.
		const names = value.includes(".") ? [value] : [value, `${value}.exe`];
		for (const name of names) {
			for (const candidate of pathCandidates(name, pathValue)) {
				if (isFileSync(candidate)) return candidate;
			}
		}
		return undefined;
	}
	for (const entry of pathValue.split(":")) {
		const dir = entry.trim().replace(/\/+$/, "");
		if (dir === "") continue;
		const candidate = `${dir}/${value}`;
		if (isFileSync(candidate)) return candidate;
	}
	return undefined;
}

/**
 * The PowerShell this machine will run by default: PowerShell 7 first, then
 * Windows PowerShell.
 *
 * Inside an AppContainer, Windows PowerShell 5.1 cannot start external
 * programs at all (measured: `& '…\git.exe' --version` fails with "Cannot
 * find drive. A drive with the name 'Microsoft.PowerShell.Core\FileSystem'
 * does not exist", while its built-in cmdlets still run), so a session whose
 * shell is 5.1 cannot use the container for real commands. PowerShell 7 runs
 * native programs inside the container, and lives under `Program Files`,
 * whose ACL already exposes it to application packages on the system drive.
 * `LBB_SHELL_PATH` still names the shell outright.
 */
function windowsPowerShell(env: NodeJS.ProcessEnv): string | undefined {
	const pathValue = env.PATH ?? env.Path ?? "";
	for (const candidate of pathCandidates("pwsh.exe", pathValue)) {
		if (isFileSync(candidate)) return candidate;
	}
	const programFiles = env.ProgramFiles;
	if (programFiles !== undefined && programFiles !== "") {
		const conventionalPwsh = underRoot(programFiles, "PowerShell\\7\\pwsh.exe");
		if (isFileSync(conventionalPwsh)) return conventionalPwsh;
	}
	for (const candidate of pathCandidates("powershell.exe", pathValue)) {
		if (isFileSync(candidate)) return candidate;
	}
	const systemRoot = env.SystemRoot ?? env.windir;
	if (systemRoot !== undefined && systemRoot !== "") {
		const conventional = underRoot(systemRoot, "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
		if (isFileSync(conventional)) return conventional;
	}
	return undefined;
}

/**
 * Git installs at the conventional Windows locations, spelled from the
 * environment rather than a drive letter: Git may live on D:, and the
 * installer puts only `Git\cmd` on PATH.
 */
function conventionalGitBash(env: NodeJS.ProcessEnv): string[] {
	const candidates: string[] = [];
	for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
		if (root === undefined || root === "") continue;
		candidates.push(underRoot(root, "Git\\bin\\bash.exe"), underRoot(root, "Git\\usr\\bin\\bash.exe"));
	}
	if (env.LOCALAPPDATA !== undefined && env.LOCALAPPDATA !== "") {
		candidates.push(
			underRoot(env.LOCALAPPDATA, "Programs\\Git\\bin\\bash.exe"),
			underRoot(env.LOCALAPPDATA, "Programs\\Git\\usr\\bin\\bash.exe"),
		);
	}
	if (env.USERPROFILE !== undefined && env.USERPROFILE !== "") {
		candidates.push(underRoot(env.USERPROFILE, ".bun\\bin\\bash.exe"));
	}
	return candidates;
}

// Long-form design notes: docs/dev/tools.md
/**
 * Shell resolution: Windows PowerShell on Windows, `/bin/bash` elsewhere.
 *
 * `LBB_SHELL_PATH` (or the older `LBB_BASH_PATH`) outranks the default and is
 * taken exactly as named. A machine with no PowerShell falls back to Git Bash,
 * found through the environment or through its own `git.exe`, and then to
 * cmd.exe. The `cmdExe` mark is what the spawn path reads: cmd parses its own
 * command line, and handing it the command as one argv item makes node escape
 * the inner quotes the way C runtimes expect (`\"`), which cmd does not undo.
 */
export function detectShell(): ResolvedShell {
	const configured = configuredShell(process.env);
	if (configured !== undefined) return resolveShell(configured);

	if (process.platform === "win32") {
		const powerShell = windowsPowerShell(process.env);
		if (powerShell !== undefined) return resolveShell(powerShell);
		for (const candidate of conventionalGitBash(process.env)) {
			if (isFileSync(candidate)) return resolveShell(candidate);
		}
		for (const candidate of pathCandidates("bash.exe")) {
			if (isWindowsBash(candidate)) continue;
			if (isFileSync(candidate)) return resolveShell(candidate);
		}
		const besideGit = bashFromGitOnPath();
		if (besideGit !== undefined) return resolveShell(besideGit);
		return resolveShell("cmd.exe");
	}
	return resolveShell("/bin/bash");
}

// Long-form design notes: docs/dev/tools.md
/** Everything a proxy is built from, as one comparable string. */
function proxyPolicyKey(policy: SandboxPolicy): string {
	return JSON.stringify([policy.network, (policy.networkRules ?? []).map((rule) => [rule.permission, rule.pattern])]);
}

// Long-form design notes: docs/dev/tools.md
/** The bounded capture `exec` runs when it was given a spill directory. */
function createExecCapture(dir: string) {
	let file: { fd: number; path: string } | null = null;
	let broken = false;
	/** Buffered spill writes: one syscall per ~64 KiB instead of per pipe chunk. */
	let pending: string[] = [];
	let pendingChars = 0;
	const SPILL_FLUSH_CHARS = 64 * 1024;

	const flush = () => {
		if (pendingChars === 0) return;
		const chunks = pending;
		pending = [];
		pendingChars = 0;
		if (!file || broken) return;
		try {
			writeSync(file.fd, chunks.join(""));
		} catch {
			broken = true;
		}
	};

	const open = (prefix: string) => {
		try {
			mkdirSync(dir, { recursive: true });
			const path = nextSpillPath(dir, "exec");
			const fd = openSync(path, "w");
			file = { fd, path };
			writeSync(fd, prefix);
		} catch {
			// No file, or one not worth pointing at. The result reports no spill
			// and carries the bounded text, which is all that can honestly be
			// said; a path to a half-written file would be worse than none.
			broken = true;
		}
	};

	const append = (chunk: string) => {
		if (!file || broken) return;
		pending.push(chunk);
		pendingChars += chunk.length;
		if (pendingChars >= SPILL_FLUSH_CHARS) flush();
	};

	const out = createStreamCapture(CAPTURE_HEAD_CHARS, CAPTURE_TAIL_CHARS);
	const err = createStreamCapture(CAPTURE_HEAD_CHARS, CAPTURE_TAIL_CHARS);
	const combined = createStreamCapture(CAPTURE_HEAD_CHARS, CAPTURE_TAIL_CHARS, {
		overflow: open,
		chunk: append,
	});

	return {
		pushOut(chunk: string): void {
			combined.push(chunk);
			out.push(chunk);
		},
		pushErr(chunk: string): void {
			combined.push(chunk);
			err.push(chunk);
		},
		/**
		 * Ends the capture: closes the file and decides whether it is worth
		 * keeping. One call per outcome — the timeout snapshot and the final
		 * settlement share one — because closing a file is not repeatable.
		 */
		assemble(): { stdout: string; stderr: string; spill?: ExecResult["spill"] } {
			const outResult = out.finish();
			const errResult = err.finish();
			flush();
			const closed = file;
			file = null;
			if (!closed) return { stdout: outResult.text, stderr: errResult.text };
			try {
				closeSync(closed.fd);
			} catch {
				// Nothing left to do about an fd that will not close; the content
				// question is decided below either way.
			}
			if (!broken && (outResult.dropped > 0 || errResult.dropped > 0)) {
				return {
					stdout: outResult.text,
					stderr: errResult.text,
					spill: { path: closed.path, chars: outResult.total + errResult.total },
				};
			}
			// Deleted for one of two reasons: the text already holds the whole output,
			// or the file is broken. Both are best effort.
			// Long-form design notes: docs/dev/tools.md
			try {
				unlinkSync(closed.path);
			} catch {
				// Leftover for the retention sweep, not an error worth failing on.
			}
			return { stdout: outResult.text, stderr: errResult.text };
		},
	};
}

/**
 * How long a child's pipes may keep draining after the process has exited.
 *
 * The `close` event means "exited and drained", and it is the drain that can
 * fail: on Windows, killing a Git Bash with `taskkill /T` while it is
 * mid-fork was measured to leave a half-forked `bash.exe` child alive holding
 * the inherited stdio handles — the shell is dead and `exit` fires on
 * schedule, but `close` never arrives. A command that leaves an ordinary
 * background process behind (`sleep 15 & echo ok`: the shell exits in under a
 * second while the sleep keeps the pipe) has the same shape with no kill at
 * all. The grace bounds the wait; a command whose pipes close normally
 * settles in milliseconds and clears the timer unseen.
 */
export const EXIT_DRAIN_GRACE_MS = 2_000;

export class ChildProcessExecOperations implements ExecOperations {
	#shell: ShellResolution;
	// Long-form design notes: docs/dev/tools.md
	/** What this machine can confine with: the runtime is built here, and the Windows probe inside it runs when a field is first read. */
	readonly #runtime: SandboxRuntime;

	// Long-form design notes: docs/dev/tools.md
	/** One proxy per policy a session has run under, keyed by `proxyPolicyKey`. */
	#proxies = new Map<string, NetworkProxy | null>();
	#starting: Promise<NetworkProxy | undefined> | undefined;
	// Long-form design notes: docs/dev/tools.md
	/** Bumped by `close`, so a start that was already in flight can tell that it is late. */
	#epoch = 0;

	// Long-form design notes: docs/dev/tools.md
	/**
	 * `runtime` and `shell` are injectable, so tests assert the branches and
	 * not the machine's own layout. The runtime is resolved in the body rather
	 * than as a default parameter because its default now *depends* on the
	 * shell: on Windows the selection probe runs this session's shell, and a
	 * default parameter list cannot see one of its own.
	 */
	constructor(runtime?: SandboxRuntime, shell: ShellResolution = detectShell()) {
		this.#runtime = runtime ?? detectRuntime(process.platform, shell);
		this.#shell = shell;
	}

	// Long-form design notes: docs/dev/tools.md
	/** Whether a proxy is listening right now. */
	get networkProxyRunning(): boolean {
		for (const proxy of this.#proxies.values()) if (proxy) return true;
		return false;
	}

	/**
	 * Stop every proxy this executor ever started.
	 *
	 * Called on shutdown. Safe to call twice and safe to call when no command ever
	 * needed one. All of them, not just the newest: leaving one listening would
	 * keep the process alive on a port nothing is going to close.
	 */
	async close(): Promise<void> {
		// Idle grants are the ones no command holds; their window ends now rather
		// than on its timer, so shutdown does not leave container ACEs behind for
		// no reason. A failure has no caller to hand it to in a shutdown path.
		const grantError = flushIdleWorkspaceGrants();
		if (grantError !== null && grantError !== "") {
			console.error(`Warning: could not release an idle sandbox grant: ${grantError}`);
		}
		const proxies = [...this.#proxies.values()].filter((proxy) => proxy !== null);
		this.#proxies.clear();
		this.#starting = undefined;
		this.#epoch++;
		await Promise.all(proxies.map((proxy) => proxy.close()));
	}

	// Long-form design notes: docs/dev/tools.md
	/** The proxy for `policy`, or `undefined` when the policy confines nothing. */
	async #proxyFor(policy: SandboxPolicy): Promise<NetworkProxy | undefined> {
		const key = proxyPolicyKey(policy);
		const cached = this.#proxies.get(key);
		if (cached !== undefined) return cached ?? undefined;

		// A start already in flight is for *some* policy. Waiting for it costs one
		// listener's startup on a policy change and buys the one property that is
		// hard to get back otherwise: at most one caller is inside `startNetworkProxy`
		// at a time, so two policies cannot race to install and whichever resolves
		// last does not overwrite the other's entry.
		if (this.#starting) {
			try {
				await this.#starting;
			} catch {
				// That start failed and its own caller has already been told so. This
				// one retries under its own key rather than inheriting a dead promise,
				// which is what would make one transient `EADDRNOTAVAIL` permanent.
			}
			const afterWaiting = this.#proxies.get(key);
			if (afterWaiting !== undefined) return afterWaiting ?? undefined;
		}

		const epoch = this.#epoch;
		const starting = startNetworkProxy({
			network: policy.network,
			rules: policy.networkRules,
			// The bridge is Linux-only: that is the one platform whose
			// namespace wall has no other way across, and asking for it
			// elsewhere would open a listener nothing can ever dial.
			unixBridge: this.#runtime.platform === "linux",
		});
		this.#starting = starting;
		try {
			const proxy = await starting;
			// `close` ran while this was starting. The caller still needs what it
			// asked for, but caching it would put a listener on a port past the
			// point everything was torn down, so it is closed instead.
			if (this.#epoch !== epoch) {
				await proxy?.close();
				return proxy;
			}
			// `null` for a start that produced nothing, so the unrestricted case is
			// answered from the map rather than re-asked every command.
			this.#proxies.set(key, proxy ?? null);
			return proxy;
		} finally {
			if (this.#starting === starting) this.#starting = undefined;
		}
	}

	/**
	 * The proxy variables for `policy`, or `undefined` when nothing is confined.
	 *
	 * Public because the background manager spawns shells itself and has to reach
	 * the same listener rather than start a second one; the sharing is the point,
	 * so this hands out the environment and keeps the lifecycle private.
	 */
	async networkEnvFor(policy: SandboxPolicy): Promise<Record<string, string> | undefined> {
		return (await this.#proxyFor(policy))?.env;
	}

	/**
	 * The loopback ports that proxy listens on, or `undefined` when none runs.
	 * Public for the same reason as the variables above — the background
	 * manager spawns shells itself — and separate from them because the macOS
	 * profile needs the numbers *before* the spawn, where the argv is built.
	 */
	async networkPortsFor(policy: SandboxPolicy): Promise<readonly number[] | undefined> {
		const proxy = await this.#proxyFor(policy);
		return proxy === undefined ? undefined : portsOf(proxy);
	}

	/**
	 * The host side of the Linux loopback bridge, or `undefined` when none runs.
	 * Public for the same reason as the ports above — the background manager
	 * builds its own argv — and separate from them because the bwrap wrapper
	 * needs the socket names, not the numbers: inside the namespace the ports
	 * are mirrored as they are, and the bridge is what answers on them.
	 */
	async networkBridgeFor(policy: SandboxPolicy): Promise<UnixBridge | undefined> {
		return (await this.#proxyFor(policy))?.bridge;
	}

	// Long-form design notes: docs/dev/tools.md
	/**
	 * The wrapping `exec` gives a command line, delivered as a spawn spec.
	 *
	 * The proxy starts before the resolution for the same reason `exec`
	 * documents: the wrapper has to name the enforcing listener — the macOS
	 * profile its ports, the bwrap one its bridge — before the argv is built,
	 * and `#proxyFor` decides from the policy alone, so sharing the order here
	 * shares the listener: a server and a shell under one policy reach the
	 * same proxy. The container backends are not
	 * attached: a plain `child_process` spawn has no attribute channel, so
	 * those come back as the plain spec with the proxy variables still added,
	 * which is also what an unconfined `exec` injects.
	 */
	async confineSpawn(options: {
		policy: SandboxPolicy;
		command: string;
		args?: readonly string[];
		env?: Record<string, string>;
		cwd?: string;
	}): Promise<SpawnSpec> {
		const proxy = await this.#proxyFor(options.policy);
		const resolution = resolveSandboxExecution({
			policy: options.policy,
			command: [options.command, ...(options.args ?? [])],
			platform: this.#runtime.platform,
			hasNativeBackend: this.#runtime.hasNativeBackend,
			hasAppContainer: this.#runtime.hasAppContainer,
			appContainerReason: this.#runtime.appContainerReason,
			executableRoots: this.#runtime.executableRoots,
			networkPorts: proxy === undefined ? undefined : portsOf(proxy),
			networkBridge: proxy?.bridge,
		});
		// The policy's variables go last, as they do in `exec`'s child
		// environment: what confines this spawn outranks what the caller's
		// configuration happened to name.
		const proxyEnv = proxy?.env;
		const env = options.env === undefined && proxyEnv === undefined ? undefined : { ...options.env, ...proxyEnv };
		if (resolution.kind === "appcontainer") {
			// A plain child_process spawn cannot carry the container attributes, so
			// the spec launches the relay instead: the relay starts the real command
			// with `spawnConfined` under the same profile and pipes stdio through.
			// This host holds the ACL grant for the child's lifetime — it never sees
			// the spawned relay exit, so the reference stays until this process ends,
			// and the ACEs name the profile's deterministic SID that the next
			// acquire reuses.
			const rewrites = this.#runtime.toolchainRewrites ?? [];
			const pathValue = options.env?.PATH ?? options.env?.Path ?? process.env.PATH ?? process.env.Path ?? "";
			const found = resolveProgramOnPath(options.command, pathValue);
			if (found === null && !options.command.includes("\\") && !options.command.includes("/")) {
				throw new Error(`the Windows container sandbox cannot run ${options.command}: it was not found on PATH`);
			}
			const program = remapProgramPath(found ?? confinedProgramName(options.command), rewrites);
			const grantedRoots = [...resolution.grantRoots, ...resolution.executableRoots];
			if (!containerCanExecute(program, grantedRoots)) {
				throw new Error(containerShellRefusal(program));
			}
			const grant = acquireWorkspaceGrant(
				resolution.workspace,
				resolution.network,
				resolution.grantRoots.slice(1),
				resolution.executableRoots,
				resolution.protectedRoots,
				resolution.readOnly,
				!resolution.network,
				resolution.deniedReadRoots,
				resolution.tempDir,
			);
			if (grant.error !== undefined || grant.profile === undefined) {
				throw new Error(grant.error ?? "the container profile could not be established");
			}
			const cwd = canonicalPathForChild(options.cwd ?? process.cwd());
			// The relay's child starts in this cwd; its ancestors need the same
			// stat/traverse door the granted roots' ancestors get.
			ensureSandboxAncestorAccess([cwd]);
			const config = encodeRelayConfig({
				workspace: resolution.workspace,
				network: resolution.network,
				readOnly: resolution.readOnly,
				command: program,
				args: (options.args ?? []).map((arg) => remapToolchainText(arg, rewrites)),
				cwd,
				rewrites: [...rewrites],
				...(resolution.env === undefined ? {} : { env: resolution.env }),
			});
			const relay = relayRuntime();
			return {
				command: relay[0] as string,
				args: [...relay.slice(1), config],
				env,
				cwd: options.cwd,
			};
		}
		if (resolution.kind === "native") {
			const argv = resolution.execution.argv;
			const [command, ...args] = argv;
			if (command === undefined)
				return { command: options.command, args: [...(options.args ?? [])], env, cwd: options.cwd };
			// This caller owns its spawn and has no seccomp descriptor to hand
			// bwrap, so the filter arrives the other way: the command tail is
			// wrapped in the seccomp-exec helper, which installs the filter
			// itself and execs the real command. A restricted network axis gets
			// the strict command filter (AF_UNIX refused); an enabled one gets
			// the base filter, where local sockets are legitimate. Without this,
			// MCP stdio servers and hook commands on Linux ran with no filter.
			if (this.#runtime.platform === "linux" && seccompCommandFilter(process.arch) !== undefined) {
				const separator = argv.lastIndexOf("--");
				if (separator >= 0) {
					const mode = options.policy.network === "enabled" ? "base" : "strict";
					const wrapped = [...argv.slice(0, separator + 1), ...seccompExecArgv(mode), ...argv.slice(separator + 1)];
					const [wrappedCommand, ...wrappedArgs] = wrapped;
					if (wrappedCommand !== undefined) {
						return { command: wrappedCommand, args: wrappedArgs, env, cwd: options.cwd };
					}
				}
			}
			return { command, args, env, cwd: options.cwd };
		}
		return { command: options.command, args: [...(options.args ?? [])], env, cwd: options.cwd };
	}

	// Long-form design notes: docs/dev/tools.md
	/** What confines a command on this machine. */
	get sandboxBackend(): SandboxBackend {
		// The third argument is the same fact the resolver takes, read from the
		// same runtime: the sentence `/permissions` prints and the branch the
		// argv comes from have to be answers to one question. A runtime that
		// does not claim the backend reports `simulated`.
		return sandboxBackendFor(this.#runtime.platform, this.#runtime.hasNativeBackend, this.#runtime.hasAppContainer);
	}

	/** The probe's own why, when it declined — the sentence's missing half. */
	get appContainerReason(): string | undefined {
		return this.#runtime.appContainerReason;
	}

	async exec(options: {
		command: string;
		cwd: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		env?: Record<string, string>;
		onOutput?: (chunk: string) => void;
		onTimeout?: (handoff: ExecHandoff) => void;
		sandbox?: SandboxPolicy;
		spillDir?: string;
	}): Promise<ExecResult> {
		const { command, cwd, timeoutMs = 120_000, signal, env, onOutput, onTimeout, sandbox, spillDir } = options;
		const { command: shellCommand, args } = this.#shell;

		// The proxy starts **before** the resolution, and the order is the point:
		// on macOS the profile must name the enforcing proxy's own loopback ports
		// — it denies every other route — and on Linux the bwrap wrapper must
		// name the bridge that same proxy publishes, so the listener has to
		// exist before the argv that reaches it can be built. `#proxyFor`
		// decides from the policy alone, so this reorder changes nothing about
		// *whether* a proxy runs; it only makes its one route known where the
		// wrapper is chosen. A restricted policy always gets a proxy
		// (`needsNetworkProxy`), so the wrapper and the listener cannot disagree
		// about which mode this command is in.
		const proxy = sandbox ? await this.#proxyFor(sandbox) : undefined;
		// The syscall filter rides on a pipe this executor owns, so it is built
		// here rather than in the resolver: `confineSpawn` hands the argv to a
		// caller that owns its own spawn and has no descriptor to offer, and a
		// `--seccomp` it could not honour would make bwrap fail to start. An
		// architecture with no table gets no filter, never a guessed one.
		const seccomp =
			sandbox !== undefined && this.#runtime.platform === "linux" ? seccompFilter(process.arch) : undefined;

		// The shell is named here and nowhere else, so this is the only place the
		// argv tail a wrapper has to enclose can be built. `resolveSandboxExecution`
		// therefore takes a policy rather than a finished command, and the
		// wrapper ends up *outside* the shell: the confinement is the parent of the
		// process tree rather than something the shell could drop. With no policy
		// this reduces to exactly the two arguments it always was, which is the
		// case the passthrough shell and most tests exercise.
		const resolution = sandbox
			? resolveSandboxExecution({
					policy: sandbox,
					command: [shellCommand, ...args(command)],
					platform: this.#runtime.platform,
					hasNativeBackend: this.#runtime.hasNativeBackend,
					hasAppContainer: this.#runtime.hasAppContainer,
					appContainerReason: this.#runtime.appContainerReason,
					executableRoots: this.#runtime.executableRoots,
					// Read from the running listener rather than re-derived from the
					// policy: a port or a socket is a fact about the proxy that is
					// actually up.
					networkPorts: proxy === undefined ? undefined : portsOf(proxy),
					networkBridge: proxy?.bridge,
					seccompFd: seccomp === undefined ? undefined : SECCOMP_FD,
				})
			: ({ kind: "unconfined" } as const);
		// Refused before anything is spawned: the policy permits no write and no wrapper can be placed here.
		// The result takes the container refusal's shape, so the model reads it as a command that never started.
		if (resolution.kind === "refused") {
			return { stdout: "", stderr: resolution.reason, exitCode: -1, killed: false };
		}
		// What this run goes through, for the result to carry: the resolution's
		// own kind, minus the case where nothing was asked for. Read once, here,
		// because every exit below — the container branch's three, the spawn
		// path's two — has to answer the same question the same way.
		const runBackend: SandboxBackend | undefined = resolution.kind === "unconfined" ? undefined : resolution.kind;
		const [program, ...programArgs] =
			resolution.kind === "native"
				? [resolution.execution.argv[0], ...resolution.execution.argv.slice(1)]
				: [shellCommand, ...args(command)];
		// Only the native branch has an argv that names the descriptor. The
		// filter was offered to the resolver above, so the two agree on whether
		// fd 3 exists.
		const seccompProgram = resolution.kind === "native" ? seccomp : undefined;

		// The proxy's variables go **after** the caller's, not before: a caller
		// that names `HTTP_PROXY` is stating where its traffic goes, and the
		// policy this command is running under is the thing that has to win.
		// A proxy that is not running injects nothing at all, which is what
		// leaves a session that confined nothing with the environment it had.
		const proxyEnv = proxy?.env;
		const childEnv = { ...process.env, ...env, ...proxyEnv };

		// The container path's view of the child environment, with the `undefined`
		// pseudo-variables of `process.env` dropped for the env block.
		// Long-form design notes: docs/dev/tools.md
		const confinedEnv = Object.fromEntries(
			Object.entries(childEnv).filter((entry): entry is [string, string] => entry[1] !== undefined),
		);

		// The Windows container path: the shell argv, the child environment, and
		// the grant roots are all decided by now, and this branch never falls
		// through to the plain spawn below.
		// Long-form design notes: docs/dev/tools.md
		if (resolution.kind === "appcontainer") {
			// The roots the probe staged are granted under their staged paths;
			// every spelling of an original root in the program name, the command
			// text, and the environment is rewritten to the copy the grant covers.
			const toolchainRewrites = this.#runtime.toolchainRewrites ?? [];
			// Refuse before the grant is acquired when this session's shell cannot
			// execute inside the container; fail closed.
			// Long-form design notes: docs/dev/tools.md
			const shellProgram = remapProgramPath(confinedProgramName(shellCommand), toolchainRewrites);
			// Both grant lists count: the shell only has to be executable, and a
			// `write` root's full-access ACE carries execute just as the
			// read+execute roots do.
			if (!containerCanExecute(shellProgram, [...resolution.grantRoots, ...resolution.executableRoots])) {
				return {
					stdout: "",
					stderr: containerShellRefusal(shellProgram),
					exitCode: -1,
					killed: false,
				};
			}
			const grant = acquireWorkspaceGrant(
				resolution.workspace,
				resolution.network,
				resolution.grantRoots.slice(1),
				resolution.executableRoots,
				resolution.protectedRoots,
				resolution.readOnly,
				!resolution.network,
				resolution.deniedReadRoots,
				resolution.tempDir,
			);
			if (grant.error !== undefined || grant.profile === undefined) {
				// Fail closed and legibly: no grant means the child could not
				// touch the workspace at all, which is a worse command than a
				// command that fails before it starts.
				return {
					stdout: "",
					stderr: grant.error ?? "the container profile could not be established",
					exitCode: -1,
					killed: false,
				};
			}
			// The child's environment: the parent's, the caller's overrides, and
			// the block format `CreateProcessW` demands, all from the one value
			// defined above — `confinedEnv` is that value with the undefined
			// pseudo-variables removed, for the reason given where it is built.
			const envBlock = confinedEnvBlock(
				remapToolchainEnv(applyAppContainerEnv(confinedEnv, resolution.env), toolchainRewrites),
			);
			// Declared outside the try so the `finally` can append the cleanup
			// error to whatever result the run produced, without the run's own
			// assignment having to know the cleanup exists.
			let result: ExecResult = { stdout: "", stderr: "", exitCode: -1, killed: false, sandboxBackend: runBackend };
			try {
				// The child's cwd, spelled the one way every reader agrees on — the
				// same canonicalisation the grant roots get, and for the same measured
				// reason: on the GitHub Windows runner the workspace is short-named
				// (`RUNNER~1`) and a confined powershell whose cwd it was died with
				// .NET's `Access to the path ... is denied` — the runtime resolves
				// its cwd itself at start-up, and it resolved a spelling the ACE did
				// not cover. Best-effort: an unresolvable cwd is handed over spelled.
				const confinedCommand = remapToolchainText(command, toolchainRewrites);
				const shellKind = this.#shell.kind ?? shellKindOf(shellCommand);
				const confinedArgv =
					shellKind === "powershell"
						? confinedPowerShellArgv(shellProgram, powershellScript(confinedCommand))
						: [shellProgram, ...args(confinedCommand)];
				const confined = runConfined(grant.profile, confinedCommandLine(confinedArgv), {
					cwd: canonicalPathForChild(cwd),
					env: envBlock,
					timeoutMs,
					signal,
					onStdout: (chunk) => onOutput?.(chunk),
					onStderr: (chunk) => onOutput?.(chunk),
				});
				if (confined.error !== undefined) {
					// The run ended by kill or never started. Either way the
					// numbers alone would read as a command that ran, so the
					// reason travels in stderr where the tool puts it.
					result = {
						stdout: confined.stdout,
						stderr: confined.error,
						exitCode: confined.exitCode,
						killed: confined.killed,
						sandboxBackend: runBackend,
					};
				} else {
					result = {
						stdout: confined.stdout,
						stderr: confined.stderr,
						exitCode: confined.exitCode,
						killed: false,
						sandboxBackend: runBackend,
					};
				}
			} finally {
				// The grant lingers, so the next command in the same workspace
				// joins it instead of writing the ACLs again — the propagation is
				// the expensive part of a confined Windows command and a session
				// runs commands back to back. An idle grant tears itself down when
				// the window ends, and `close` flushes the rest.
				const dropError = releaseWorkspaceGrant(
					resolution.workspace,
					resolution.network,
					resolution.readOnly,
					DEFAULT_GRANT_LINGER_MS,
				);
				// A failed cleanup is reported, not thrown: the command already
				// ran and its exit code is what the caller acts on, so raising
				// here would turn a successful command into an exception. The
				// warning rides along on the same result, appended to stderr,
				// because that is where the tool surfaces it. A leftover ACE
				// names the container SID — which the next run derives again —
				// so it is reusable rather than dangerous.
				if (dropError !== null && dropError !== "") {
					result.stderr = result.stderr === "" ? dropError : `${result.stderr}\n${dropError}`;
				}
			}
			return result;
		}

		return new Promise((resolve) => {
			const startedAt = Date.now();
			// fd 3 carries the filter when the argv above names it. It is a pipe
			// rather than a file so the program never touches the filesystem on
			// its way to bwrap, and the child reads it to EOF while parsing
			// arguments.
			//
			// cmd.exe parses its own command line. Handed the command as one
			// argv item, node escapes the inner quotes the way a C runtime
			// expects — `cd /d "G:\dir"` becomes `cd /d \"G:\dir\"` — and cmd
			// does not undo that, so the command died with its own syntax
			// error. Node's shell mode wraps the command in the outer pair cmd
			// wants and passes it verbatim. Every other shell keeps the argv
			// built above, and the container branch never reaches here.
			const child =
				resolution.kind === "unconfined" && this.#shell.cmdExe === true
					? spawn(command, {
							shell: shellCommand,
							cwd,
							windowsHide: true,
							env: childEnv,
							stdio: ["ignore", "pipe", "pipe"],
						})
					: spawn(program, programArgs, {
							cwd,
							windowsHide: true,
							detached: process.platform !== "win32",
							env: childEnv,
							stdio: seccompProgram === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"],
						});
			// The type definitions spell out overloads only for three-slot stdio
			// arrays, so the four-slot form falls back to the ChildProcess whose
			// streams may be null. Slots 1 and 2 name pipes in both arrays above,
			// and they are read once through this guard so no handler carries a
			// null check for a shape the literal rules out.
			const childOut = child.stdout;
			const childErr = child.stderr;
			if (childOut === null || childErr === null) {
				child.kill("SIGKILL");
				resolve({
					stdout: "",
					stderr: "spawn did not create the piped stdout/stderr it asked for",
					exitCode: 127,
					killed: true,
					sandboxBackend: runBackend,
				});
				return;
			}
			if (seccompProgram !== undefined && !feedSeccompFilter(child, seccompProgram)) {
				// The argv promised a descriptor this spawn did not create. Running
				// without the filter is the one outcome the flag exists to prevent,
				// so the child is ended instead; the close path reports the signal.
				child.kill("SIGKILL");
			}

			// The unbounded strings, kept only when there is no capture; the capture
			// is what a spilled call accumulates into instead, and the two never
			// both fill.
			let stdout = "";
			let stderr = "";
			let killed = false;
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | null = null;
			const capture = spillDir ? createExecCapture(spillDir) : null;

			const killTree = () => {
				if (process.platform === "win32" && child.pid) {
					// Fire and forget, and a taskkill that never starts (not on
					// PATH, spawn failure) must not take the whole call down with
					// it — the child, not the killer, is what this function is
					// about. The helper registers the `error` handler, so the
					// event cannot escape as an uncaught throw.
					void killProcessTree(child.pid);
				} else {
					// `SIGTERM` alone reaches the shell, and a shell blocked in
					// `wait` can take the signal and leave the command running —
					// so a short escalation to `SIGKILL` follows. It is unref'd
					// so it cannot hold the process open, it is a no-op once the
					// child exits (through a settled call the handle is gone),
					// and the `settled` guard keeps it from reaching a process
					// its adopter now owns after a timeout handoff.
					if (child.pid) signalPosixProcessTree(child.pid, "SIGTERM");
					else child.kill("SIGTERM");
					const pid = child.pid;
					setTimeout(() => {
						if (settled) return;
						if (pid) signalPosixProcessTree(pid, "SIGKILL");
						else child.kill("SIGKILL");
					}, KILL_ESCALATE_MS).unref?.();
				}
			};

			const onAbort = () => {
				killed = true;
				killTree();
			};
			// A signal that aborted before this listener was attached never fires
			// "abort" again, so attaching alone would leave the child running for
			// a caller that had already given up — the already-aborted case is
			// read first, in the same turn the listener would have fired in.
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });

			/** The one exit from this call: whichever path arrives first decides, the rest are no-ops. */
			const settle = (result: ExecResult) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(result);
			};

			// The guard in front is about the capture, not about `settle`: the
			// argument is built before `settle` can look at it, and assembling
			// ends a capture (closes its file), so a second call — the error
			// event's finish after a timeout already settled, say — must not
			// reach it.
			const finish = (exitCode: number) => {
				if (settled) return;
				settle(
					capture
						? { ...capture.assemble(), exitCode, killed, sandboxBackend: runBackend }
						: { stdout, stderr, exitCode, killed, sandboxBackend: runBackend },
				);
			};

			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					if (!onTimeout) {
						killed = true;
						killTree();
						return;
					}
					// The handoff runs before the promise settles, so the callback owns
					// the process by the time the caller resumes and no chunk falls
					// between the two. `settle` detaches the abort listener in the same
					// turn: a process an embedder has adopted must not die when some
					// later turn's signal fires.
					//
					// One snapshot, used twice: the adopter's log opens with exactly
					// what the result carries, and a capture is assembled exactly once.
					const snapshot = capture ? capture.assemble() : { stdout, stderr };
					onTimeout({ child, killTree, startedAt, stdout: snapshot.stdout, stderr: snapshot.stderr });
					settle({ ...snapshot, exitCode: null, killed: false, handedOff: true, sandboxBackend: runBackend });
				}, timeoutMs);
			}

			childOut.setEncoding("utf8");
			childErr.setEncoding("utf8");
			childOut.on("data", (chunk: string) => {
				// Once handed off, this call's windows on the streams belong to the
				// adopter's log: chunks still forward through `onOutput`, but
				// accumulating them here would grow without bound for the life of a
				// server nobody is waiting on anymore. A settled capture is frozen
				// the same way — the adopter owns the stream past the handoff.
				if (!settled) {
					if (capture) capture.pushOut(chunk);
					else stdout += chunk;
				}
				onOutput?.(chunk);
			});
			childErr.on("data", (chunk: string) => {
				if (!settled) {
					if (capture) capture.pushErr(chunk);
					else stderr += chunk;
				}
				onOutput?.(chunk);
			});
			child.on("error", (error) => {
				const note = String(error);
				// Through the capture when there is one, so the error lands in the
				// spill file in arrival order like everything else — and so the
				// result's own text shows it with the marker if the window let it
				// go.
				if (capture) capture.pushErr(note);
				else stderr += note;
				finish(127);
			});
			// Settling on `close` alone waits for a drain that can never finish:
			// see EXIT_DRAIN_GRACE_MS for the measured shapes. `exit` is the
			// process ending, which always arrives; `close` is the normal, prompt
			// path and cancels the grace; whichever comes first settles the call.
			// A null code is the child being ended by a signal, not a success: a
			// shell reports 128 + the signal number there, and `code ?? 0` told the
			// model a segfaulted or SIGTERMed command had exited cleanly.
			const end = (code: number | null, signal: NodeJS.Signals | null) =>
				finish(killed ? 124 : (code ?? signalExitCode(signal)));
			let exitGrace: ReturnType<typeof setTimeout> | null = null;
			child.on("exit", (code, signal) => {
				if (settled) return;
				exitGrace = setTimeout(() => end(code, signal), EXIT_DRAIN_GRACE_MS);
			});
			child.on("close", (code, signal) => {
				if (exitGrace) clearTimeout(exitGrace);
				end(code, signal);
			});
		});
	}
}

// Long-form design notes: docs/dev/tools.md
/** The operations the app runs on, with the executor's own answers forwarded. */
export function defaultOperations(exec: ChildProcessExecOperations = new ChildProcessExecOperations()): Operations {
	const fs = new NodeFileSystemOperations();
	return {
		readTextFile: (path, encoding) => fs.readTextFile(path, encoding),
		readTextChunks: (path, encoding) => fs.readTextChunks(path, encoding),
		writeTextFile: (path, content) => fs.writeTextFile(path, content),
		writeTextFileAtomic: (path, content) => fs.writeTextFileAtomic(path, content),
		exists: (path) => fs.exists(path),
		stat: (path) => fs.stat(path),
		readdir: (path) => fs.readdir(path),
		mkdir: (path, recursive) => fs.mkdir(path, recursive),
		deleteFile: (path) => fs.deleteFile(path),
		move: (from, to) => fs.move(from, to),
		exec: (options) => exec.exec(options),
		networkEnvFor: (policy) => exec.networkEnvFor(policy),
		networkPortsFor: (policy) => exec.networkPortsFor(policy),
		networkBridgeFor: (policy) => exec.networkBridgeFor(policy),
		// Forwarded as getters so constructing the default bundle stays lazy:
		// reading either one is what triggers the Windows selection probe, and
		// callers that never inspect the backend should not pay for it.
		get sandboxBackend() {
			return exec.sandboxBackend;
		},
		get appContainerReason() {
			return exec.appContainerReason;
		},
	};
}
