// The Windows backend's selection probe: whether production should put this
// session's commands inside the container, decided by running them there once.
// Long-form design notes: docs/dev/sandbox.md

/**
 * No cheaper answer is honest. An image a command names can be opened from
 * outside the container whatever the container's own token could do with it,
 * so path arithmetic proves nothing; and the profile, the ACLs and the spawn
 * machinery can all succeed while the shell itself dies at process start —
 * which is why the staged msys runtime is patched for the container before it
 * is probed. The one question — "would this session's commands run confined on
 * this machine?" — is answered the way production answers it: grant what
 * production grants (the workspace and the toolchain roots), then run the
 * session's shell, one real spawn, and classify what came back.
 *
 * A decline costs the grant attempt alone: when the roots cannot be made
 * reachable the throwaway spawn is skipped, which is the point of asking
 * before selecting. The probe workspace is one fixed directory under the
 * temp dir, so the profile it creates is one deterministic profile reused by
 * every run — nothing accumulates.
 */

import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ShellKind, shellKindOf } from "../shell-kind.ts";
import {
	acquireWorkspaceGrant,
	appContainerAvailable,
	canonicalPathForChild,
	confinedCommandLine,
	confinedEnvBlock,
	confinedPowerShellArgv,
	confinedProgramName,
	releaseWorkspaceGrant,
	runConfined,
} from "./appcontainer.ts";
import {
	detectExecutableRoots,
	remapProgramPath,
	remapToolchainEnv,
	resolveToolchainPrograms,
	type ToolchainRewrite,
} from "./toolchain-roots.ts";
import { STAGE_MANIFEST_NAME, stageToolchainRoot } from "./toolchain-stage.ts";

/** What the probe needs from a shell: how to name it, how to make it run one command. */
export interface ProbeShell {
	command: string;
	args: (cmd: string) => string[];
	/** Absent on hand-made shells; inferred from the command's name then. */
	kind?: ShellKind;
}

export interface AppContainerProbeResult {
	/** True when production can put this session's commands inside the container. */
	available: boolean;
	/** Why not, in one sentence a reader can act on. Undefined on success. */
	reason?: string;
	/** The read+execute roots a confined command needs; the roots the probe verified. */
	executableRoots: readonly string[];
	/**
	 * Toolchain roots the machine's DACL refused grants on, rewritten to the
	 * user-owned staged copies the grant did land on. Confined spawns rewrite
	 * program paths and environment values through this list.
	 */
	toolchainRewrites: readonly ToolchainRewrite[];
}

/** Printed once the shell itself is running — its absence is what a shell that died at startup looks like. */
const SHELL_MARKER = "LBB-PROBE-SHELL";
/** Printed after every listed program has run — the success marker. */
const DONE_MARKER = "LBB-PROBE-DONE";
/** Printed after the program at that index ran — which of them failed, when one did. */
function okMarker(index: number): string {
	return `LBB-PROBE-OK-${index}`;
}

/**
 * The one command the probe runs inside the container: the shell's own start
 * as the first marker, every toolchain program with its success marker after
 * it, and the done marker last. The chaining makes the output say how far it
 * got; the quoting around each program survives the shell's parsing, and a
 * program path in these positions is the machine's own (resolved from `PATH`),
 * never text a user typed.
 *
 * PowerShell has its own grammar: a quoted path at the start of a statement is
 * a string rather than a command, so the call operator is required, and `&&`
 * exists only in PowerShell 7. Semicolons run every step; `$?` stops the chain
 * where a program failed, which is what the marker pair reads.
 */
export function probeCommandLine(programs: readonly string[], kind: ShellKind = "cmd"): string {
	if (kind === "powershell") {
		// `[Console]::WriteLine` rather than `Write-Output`: PowerShell 7's
		// cmdlet modules may not load inside the container, and the marker must
		// not depend on a module the probe is not testing.
		const steps = [`[Console]::WriteLine("${SHELL_MARKER}")`];
		programs.forEach((program, index) => {
			steps.push(`& "${program}" --version`);
			steps.push("if (-not $?) { exit 1 }");
			steps.push(`[Console]::WriteLine("${okMarker(index)}")`);
		});
		steps.push(`[Console]::WriteLine("${DONE_MARKER}")`);
		return steps.join("; ");
	}
	const steps = [`echo ${SHELL_MARKER}`];
	programs.forEach((program, index) => {
		if (kind === "bash") {
			// Single quotes keep Windows backslashes literal; the outer Windows
			// command line wraps the whole script in double quotes, so inner
			// double quotes would terminate it early.
			steps.push(`'${program.replace(/'/g, "'\\''")}' --version`);
		} else {
			steps.push(`"${program}" --version`);
		}
		steps.push(`echo ${okMarker(index)}`);
	});
	steps.push(`echo ${DONE_MARKER}`);
	return steps.join(" && ");
}

/** The shape `runConfined` returns, as far as the classification reads it. */
export interface ProbeRun {
	exitCode: number;
	stdout: string;
	stderr: string;
	error?: string;
}

/** How the probe run ended, as one of the shapes the runtime reports. */
export type ProbeVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Read the one probe run. The markers say how far the script got; the exit
 * codes say why the shell never got that far. Both win32 codes are checked
 * unsigned — the FFI surfaces them as signed 32-bit numbers.
 */
export function classifyProbeRun(run: ProbeRun, programs: readonly string[]): ProbeVerdict {
	const unsigned = run.exitCode >>> 0;
	const output = `${run.stdout}\n${run.stderr}`.trim();
	if (run.error !== undefined) {
		return { ok: false, reason: `the probe child could not start: ${run.error}` };
	}
	if (output.includes(DONE_MARKER)) return { ok: true };
	if (output.includes(SHELL_MARKER)) {
		// The shell ran, so a missing marker belongs to the program at that
		// index — and so does the exit code beside it. `cmd` propagates its
		// child's code, so the same 0xC0000142 that means "the shell died at
		// startup" when no marker was printed means "this program's own
		// runtime died at process start" when one was. Programs can also fail
		// on a dependency the grant does not cover, which is why every one of
		// them runs for real.
		for (let index = 0; index < programs.length; index += 1) {
			if (!output.includes(okMarker(index))) {
				const startupDeath =
					unsigned === 0xc0000142 ? " — its own runtime died at process start inside the container (0xC0000142)" : "";
				const detail = output.length > 0 ? `: ${output.slice(-300)}` : "";
				return {
					ok: false,
					reason: `the container could not run ${programs[index]} (the probe ended at exit ${unsigned})${startupDeath}${detail}`,
				};
			}
		}
	}
	// No shell marker: the codes below describe the shell itself, which never
	// printed its first line.
	if (unsigned === 0xc0000142) {
		return {
			ok: false,
			reason:
				"the session's shell dies inside the container at startup (0xC0000142, STATUS_DLL_INIT_FAILED): " +
				"its runtime could not initialize inside the container (for an msys/Git Bash shell, the staged runtime " +
				"must carry the container compatibility patches). " +
				"Point the session's shell at one the container can run — LBB_SHELL_PATH to cmd.exe under System32 — " +
				"and the container is selected; until then the session's commands run outside it",
		};
	}
	if (unsigned === 0xc0000135) {
		return {
			ok: false,
			reason:
				"the session's shell cannot load its own dependencies inside the container (0xC0000135, " +
				"STATUS_DLL_NOT_FOUND) — a shell outside C:\\Windows\\System32 must keep its runtime beside it",
		};
	}
	return {
		ok: false,
		reason: `the container probe ended with exit ${unsigned}${output.length > 0 ? `: ${output.slice(-300)}` : ""}`,
	};
}

const PROBE_WORKSPACE_NAME = "lbb-container-probe";
const PROBE_TIMEOUT_MS = 15_000;

/** The fixed probe workspace: deterministic, so the profile it anchors is one profile, reused. */
export function probeWorkspacePath(): string {
	return join(tmpdir(), PROBE_WORKSPACE_NAME);
}

// Long-form design notes: docs/dev/sandbox.md
/**
 * Whether production should select the container for this machine and shell,
 * and why not when it should not. The `run` seam is the one `runConfined`
 * call — injectable so the classification has tests on every platform; the
 * grant half has no seam on purpose, because stubbing it would make the
 * probe's own answer the thing under test.
 */
export function probeAppContainerSelection(
	shell: ProbeShell | null | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
	run: typeof runConfined = runConfined,
): AppContainerProbeResult {
	if (process.platform !== "win32") {
		return {
			available: false,
			reason: "the container backend exists only on Windows hosts",
			executableRoots: [],
			toolchainRewrites: [],
		};
	}
	if (!appContainerAvailable()) {
		return {
			available: false,
			reason: "userenv.dll and kernel32 are not loadable, so the container API is unavailable",
			executableRoots: [],
			toolchainRewrites: [],
		};
	}
	if (shell === null || shell === undefined) {
		return {
			available: false,
			reason: "no shell was resolved to probe, so the container cannot be judged for this session",
			executableRoots: [],
			toolchainRewrites: [],
		};
	}
	let roots = detectExecutableRoots(shell.command, env);
	const workspace = probeWorkspacePath();
	try {
		mkdirSync(workspace, { recursive: true });
	} catch (error) {
		return {
			available: false,
			reason: `the probe workspace could not be created: ${String(error)}`,
			executableRoots: [],
			toolchainRewrites: [],
		};
	}
	// The same call production makes before a confined command, with the same
	// all-or-nothing rule: a root this fails on is a root production would fail
	// on. One refusal has a recovery path: access-denied rewriting a toolchain
	// root's DACL (a program directory on another drive, owned by
	// Administrators) means the root cannot be granted in place, so a
	// user-owned copy is staged and granted, and the spawn below is pointed at
	// the copy. Any other failure declines.
	let profile: ReturnType<typeof acquireWorkspaceGrant>["profile"];
	const rewrites: ToolchainRewrite[] = [];
	const stagingPrograms = resolveToolchainPrograms(shell.command, env);
	// MSYS/Cygwin runtimes need container compatibility patches (their fork and
	// spawn assume fixed image bases and object DACLs a restricted token cannot
	// use). Those patches apply to the staged copy, so any root that carries an
	// msys-2.0.dll is staged even when its ACL could be granted in place.
	const msysRoots = roots.filter(
		(root) => existsSync(join(root, "usr", "bin", "msys-2.0.dll")) && !existsSync(join(root, STAGE_MANIFEST_NAME)),
	);
	for (const root of msysRoots) {
		const staged = stageToolchainRoot(root, stagingPrograms, { env });
		if (staged.staged === undefined) {
			return {
				available: false,
				reason: `staging the MSYS runtime in ${root} failed: ${staged.error ?? "unknown error"}`,
				executableRoots: [],
				toolchainRewrites: [],
			};
		}
		const copy = staged.staged;
		if (copy.toLowerCase() !== root.toLowerCase()) {
			roots = roots.map((candidate) => (candidate === root ? copy : candidate));
			rewrites.push({ from: root, to: copy });
		}
	}
	for (let attempt = 0; ; attempt += 1) {
		const grant = acquireWorkspaceGrant(workspace, true, [], roots);
		if (grant.error === undefined && grant.profile !== undefined) {
			profile = grant.profile;
			break;
		}
		const denied = grant.deniedRoot;
		const target = denied === undefined ? undefined : roots.find((root) => root.toLowerCase() === denied.toLowerCase());
		if (target !== undefined && attempt <= roots.length) {
			const staged = stageToolchainRoot(target, stagingPrograms, { env });
			if (staged.staged !== undefined) {
				const copy = staged.staged;
				roots = roots.map((root) => (root === target ? copy : root));
				rewrites.push({ from: target, to: copy });
				continue;
			}
			return {
				available: false,
				reason:
					`the container cannot reach this machine's toolchain: ${grant.error ?? "the profile could not be established"}. ` +
					`Staging a user-owned copy of ${target} failed: ${staged.error ?? "unknown error"}`,
				executableRoots: [],
				toolchainRewrites: [],
			};
		}
		return {
			available: false,
			reason:
				`the container cannot reach this machine's toolchain: ${grant.error ?? "the profile could not be established"}. ` +
				'A toolchain root the user cannot rewrite the ACL of (measured: an elevated "D:\\Program Files") has no ' +
				"path into the container; a toolchain under the user profile, or one under a program directory the " +
				"system drive already exposes to application packages, does",
			executableRoots: [],
			toolchainRewrites: [],
		};
	}
	if (profile === undefined) {
		return {
			available: false,
			reason: "the profile could not be established",
			executableRoots: [],
			toolchainRewrites: [],
		};
	}
	// The shell itself is the spawn below, so the script runs only the resolved
	// toolchain programs — through the same resolver the roots came from, with
	// every program under a staged root spelled as its staged copy.
	const shellProgram = remapProgramPath(confinedProgramName(shell.command), rewrites);
	const programs = resolveToolchainPrograms(null, env).map((program) => remapProgramPath(program, rewrites));
	const envBlock = confinedEnvBlock(
		remapToolchainEnv(
			Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
			rewrites,
		),
	);
	let verdict: ProbeVerdict;
	try {
		const kind = shell.kind ?? shellKindOf(shell.command);
		const script = probeCommandLine(programs, kind);
		const commandLine = confinedCommandLine(
			kind === "powershell" ? confinedPowerShellArgv(shellProgram, script) : [shellProgram, ...shell.args(script)],
		);
		const confined = run(profile, commandLine, {
			cwd: canonicalPathForChild(workspace),
			env: envBlock,
			timeoutMs: PROBE_TIMEOUT_MS,
		});
		verdict = classifyProbeRun(confined, programs);
	} finally {
		// One acquire, one release, whatever the spawn did.
		releaseWorkspaceGrant(workspace, true);
	}
	if (!verdict.ok) return { available: false, reason: verdict.reason, executableRoots: [], toolchainRewrites: [] };
	return { available: true, executableRoots: roots, toolchainRewrites: rewrites };
}
