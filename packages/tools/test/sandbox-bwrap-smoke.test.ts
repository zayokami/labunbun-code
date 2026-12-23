/**
 * Run the generated bwrap argument vector through a real `bwrap`.
 *
 * **What this file is for, and why it is not another string comparison.** Every
 * other test of `bwrap.ts` compares the argv it produced. `bwrap.ts` carried an
 * assumption that no string comparison could reach, labelled it load-bearing and
 * unverified, and named the cheap thing that would settle it:
 *
 * > The cheap thing that would settle it is one `bwrap` command on a real Linux
 * > box — `mv` a directory containing a `.git` out from under its parent and see
 * > whether the repository survives.
 *
 * That is this file, and **it answered in the opposite direction from what the
 * first red row said.** The row named "does not make the .git writable" runs
 * the rename and the write in **two** `bwrap` processes, so it could not tell
 * "the bind stopped travelling" from "a new process re-derived its mounts from
 * a path that no longer exists". The ONE-PROCESS row does both in one namespace
 * and settles it:
 *
 * ```console
 * [bwrap-smoke] ONE-PROCESS verdict: the read-only bind travels with the renamed
 *              directory; the row above is measuring re-derivation
 * ```
 *
 * So the inherited belief was **right**, and the red row was measuring a
 * different bug: `protectedPathsFor` in `workspace-policy.ts` cached the scan
 * for the life of the process, so the next command mounted nothing where the
 * `.git` moved to. That bug is fixed — the scan is re-derived on every call.
 *
 * **The row then stayed red, and the runs that followed said why.** It was
 * building its own policy by hand: one list, made before the move, handed to
 * both spawns. A stale list the test wrote itself is not something any fix to
 * `workspacePolicy` can reach, so the row was measuring its own construction —
 * exactly the possibility the previous version of this comment named ("if it
 * does not, the mechanism is not the one reasoned about here"). The mechanism
 * was right; the row was not asking the product. It now derives a policy per
 * command through `workspacePolicy`, the way a Bash call does, in this one
 * process — so it is green on the re-deriving code and red again if the cache
 * ever returns. `sandbox-wiring.test.ts` ("a renamed repository is protected at
 * its new location") holds the same property where no `bwrap` is installed;
 * this row is where it is checked against a real kernel.
 *
 * ## Every row has its control, and the controls are what make the rows mean anything
 *
 * A sandbox that denies everything passes every "was refused" assertion. So each
 * one is paired with the same operation performed *outside* the sandbox, and the
 * pair has to disagree. A profile so tight nothing works at all is the
 * "narrower sandbox silently becoming a broken tool" failure `sandbox-native.test.ts`
 * already documents for a missing bind source, and it would pass a test written
 * the obvious way.
 *
 * ## Gating
 *
 * Gated on a capability probe, not on the platform: a developer with bubblewrap
 * installed locally runs this too. A probe that fails **skips with the reason
 * printed** — never a silent pass. The CI leg that installs bubblewrap gates on
 * `bwrap --unshare-user ... -- /bin/echo ok` before running the suite, so a runner
 * where AppArmor blocks unprivileged user namespaces goes red with the real error
 * rather than green with everything skipped.
 */

import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxPolicy } from "@labunbun/agent";
import { buildBwrapArgs } from "../src/sandbox/bwrap.ts";
import { detectNativeBackend } from "../src/sandbox/index.ts";
import { feedSeccompFilter, SECCOMP_FD, seccompFilter } from "../src/sandbox/seccomp.ts";
import { workspacePolicy } from "../src/sandbox/workspace-policy.ts";

/**
 * Whether a real bwrap can start a namespace here.
 *
 * The probe is deliberately the same command the CI gate step runs, so the two
 * agree by construction rather than by coincidence: if CI's gate passed, this
 * passes, and if it did not, the skip reason says why.
 */
function probeBwrap(): { ok: boolean; why: string } {
	if (process.platform !== "linux") return { ok: false, why: `not Linux (this is ${process.platform})` };
	const result = spawnSync(
		"bwrap",
		["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--", "/bin/echo", "ok"],
		{
			encoding: "utf8",
		},
	);
	if (result.error) return { ok: false, why: `bwrap is not usable here: ${result.error.message}` };
	if (result.status !== 0) {
		return {
			ok: false,
			why: `bwrap cannot create a namespace here: ${(result.stderr ?? "").trim() || `exit ${result.status}`}`,
		};
	}
	return { ok: true, why: "" };
}

const CAPABILITY = probeBwrap();
const BWRAP_ON_PATH = detectNativeBackend("linux");
if (!CAPABILITY.ok) console.warn(`[bwrap-smoke] skipped: ${CAPABILITY.why}`);

const smoke = CAPABILITY.ok ? test : test.skip;

/**
 * Run `command` with no sandbox at all, which is what a control has to be.
 *
 * **The first version of these controls passed an `unrestricted` policy to
 * `buildBwrapArgs`, and that argv is broken.** It is `--bind / /` plus the
 * namespace flags with no read baseline, and on a real Linux box it fails with
 * `bwrap: execvp /bin/sh: No such file or directory` — so every control row
 * errored on the harness and the file went red for a reason that had nothing to
 * do with confinement.
 *
 * It is broken *and unreachable*: `resolveSandboxExecution` short-circuits on
 * `fileSystem.kind === "unrestricted"` and returns `{kind: "unconfined"}` before
 * calling the translator, so nothing in this build produces that argv. Reaching
 * it required calling the translator directly, which is what a control must not
 * do — a control that exercises a code path the product never takes is
 * measuring the wrong thing.
 *
 * The honest control is the plain shell with no wrapper at all, which is what
 * `danger-full-access` actually does at runtime.
 */
function runUnconfined(command: string): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Temporary trees this file made, swept when the run ends. */
const made: string[] = [];
afterAll(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A workspace with a real `.git` inside it, and a sibling directory outside it.
 *
 * Written out on disk rather than named as a literal, because the argv this file
 * feeds to bwrap has to name paths the kernel can actually resolve. The other
 * bwrap tests use `/w/repo` and that is right for a string comparison and wrong
 * for this one.
 */
function workspaceFixture(): { workspace: string; git: string; outside: string; sub: string } {
	const base = mkdtempSync(join(tmpdir(), "lbb-bwrap-smoke-"));
	made.push(base);
	const workspace = join(base, "repo");
	const git = join(workspace, ".git");
	const outside = join(base, "outside");
	const sub = join(workspace, "sub");
	const nestedGit = join(sub, ".git");
	for (const dir of [git, outside, nestedGit]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n", "utf8");
	writeFileSync(join(nestedGit, "HEAD"), "ref: refs/heads/main\n", "utf8");
	return { workspace, git, outside, sub };
}

/** The `workspace-write` policy over a real tree. */
function policyFor(workspace: string, protectedPaths: string[]): SandboxPolicy {
	return {
		fileSystem: { kind: "restricted", entries: [{ path: workspace, access: "write" }] },
		network: "enabled",
		networkRules: [],
		protected: protectedPaths,
	};
}

/** The production classifier for denied read paths: exists, kind, and symlink-resolved canonical path. */
function inspectDeniedPath(path: string): { isDirectory: boolean; canonicalPath: string } | null {
	try {
		const canonicalPath = realpathSync(path);
		return { isDirectory: statSync(canonicalPath).isDirectory(), canonicalPath };
	} catch {
		return null;
	}
}

/** Run `command` — a shell command string — under the argv the translator produces. */
function runUnder(policy: SandboxPolicy, command: string): { status: number | null; stdout: string; stderr: string } {
	const argv = buildBwrapArgs(
		policy,
		["/bin/sh", "-c", command],
		(path) => existsSync(path),
		undefined,
		undefined,
		inspectDeniedPath,
	);
	const result = spawnSync("bwrap", argv, { encoding: "utf8" });
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Write to `path`, reporting whether it worked. Used as a payload. */
function touchPayload(path: string): string {
	return `if echo x > ${JSON.stringify(path)} 2>/dev/null; then echo WROTE; else echo refused; fi`;
}

// ---------------------------------------------------------------------------

smoke("the generated argv compiles and starts a process", () => {
	// The same shape as the seatbelt smoke file's first row: an option bwrap
	// would reject fails the whole thing, and no string comparison in the suite
	// can see it. Gated for the same reason as every other row — without bwrap
	// there is nothing to compile the argv with.
	const { workspace, git } = workspaceFixture();
	const run = runUnder(policyFor(workspace, [git]), "echo alive");
	expect(run.status, `bwrap refused the argv: ${run.stderr.slice(0, 400)}`).toBe(0);
	expect(run.stdout.trim()).toBe("alive");
});

smoke("CONTROL: the same write outside the workspace succeeds with no sandbox", () => {
	// The control for the row below. Unwrapped, this write works; wrapped, it
	// cannot. If the control failed, the refusal would be attributable to
	// something other than the sandbox. `runUnconfined`, not an unrestricted
	// policy: see its doc comment for why that argv is the wrong control.
	const { outside } = workspaceFixture();
	const target = join(outside, "control.txt");
	const run = runUnconfined(touchPayload(target));
	expect(run.status, run.stderr.slice(0, 300)).toBe(0);
	expect(run.stdout.trim()).toBe("WROTE");
});

smoke("a write outside the workspace is refused under workspace-write", () => {
	const { workspace, git, outside } = workspaceFixture();
	const target = join(outside, "escaped.txt");
	const run = runUnder(policyFor(workspace, [git]), touchPayload(target));
	expect(run.stdout.trim(), `the write escaped: ${run.stderr.slice(0, 300)}`).toBe("refused");
	expect(existsSync(target)).toBe(false);
});

smoke("CONTROL: a write inside the workspace succeeds under the same policy", () => {
	// The other half of every confinement claim: a profile that refuses
	// everything would also pass the row above.
	const { workspace, git } = workspaceFixture();
	const target = join(workspace, "notes.md");
	const run = runUnder(policyFor(workspace, [git]), touchPayload(target));
	expect(run.status, run.stderr.slice(0, 300)).toBe(0);
	expect(existsSync(target)).toBe(true);
});

smoke("a write to the protected path is refused", () => {
	const { workspace, git } = workspaceFixture();
	const run = runUnder(policyFor(workspace, [git]), touchPayload(join(git, "HEAD")));
	expect(run.stdout.trim(), `the protected path was writable: ${run.stderr.slice(0, 300)}`).toBe("refused");
});

smoke("CONTROL: the same write to the protected path succeeds with no sandbox", () => {
	const { git } = workspaceFixture();
	const run = runUnconfined(touchPayload(join(git, "HEAD")));
	expect(run.stdout.trim(), run.stderr.slice(0, 300)).toBe("WROTE");
});

/**
 * The product's own sequence, end to end: one command moves a repository and a
 * later command writes through the new location. Both policies come from
 * `workspacePolicy`, so this row is where re-derivation is measured against a
 * real kernel — the same property `sandbox-wiring.test.ts` ("a renamed
 * repository is protected at its new location") holds on machines without
 * `bwrap`.
 *
 * **The control is what makes the row mean anything.** The same rename performed
 * outside the sandbox must leave the moved `.git` writable; if it did not, the
 * refusal below would be a fact about the filesystem rather than about the
 * sandbox, and a verdict of "safe" would be measuring the wrong thing.
 *
 * **If this row comes back writable, the product lost the protection** — read
 * its list assertion first (that names the derivation half) and the ONE-PROCESS
 * row second (that separates the kernel half). Whether a read-only bind travels
 * with a renamed directory is measured there, not here: this row's two
 * `spawnSync` calls are two mount namespaces, and nothing in it can see the
 * difference.
 */
smoke("CONTROL: renaming a directory that holds a .git leaves it writable, unsandboxed", () => {
	const { workspace, sub } = workspaceFixture();
	expect(existsSync(sub)).toBe(true);
	// `mv sub relocated` is the move the sandboxed row repeats.
	const relocated = join(workspace, "relocated");
	const run = runUnconfined(`mv ${JSON.stringify(sub)} ${JSON.stringify(relocated)}`);
	expect(
		run.status,
		`the control rename failed, so the sandboxed row would measure the filesystem: ${run.stderr.slice(0, 300)}`,
	).toBe(0);
	// The moved `.git` is writable when nothing protects it. This is the answer
	// the sandboxed row is compared against.
	const after = runUnconfined(touchPayload(join(relocated, ".git", "HEAD")));
	expect(
		after.stdout.trim(),
		"the control could not write the moved .git, so the sandboxed refusal would prove nothing",
	).toBe("WROTE");
});

smoke("renaming a directory that holds a .git is refused, and the .git stays protected", async () => {
	const { workspace, sub } = workspaceFixture();
	const relocated = join(workspace, "relocated");
	// The policy comes from `workspacePolicy` the way a Bash call derives it.
	// The ancestor `sub/` is bound onto itself read-write, so it is a mount
	// point and the kernel refuses the rename with EBUSY; the bypass that the
	// old argv left open is closed at the kernel, not re-derived after the fact.
	const policy = await workspacePolicy(workspace, { sandbox: "workspace-write" });
	expect(
		policy.protected.some((path) => path === join(sub, ".git")),
		`the derivation did not name the nested .git: ${policy.protected.join(", ")}`,
	).toBe(true);
	const run = runUnder(policy, `mv ${JSON.stringify(sub)} ${JSON.stringify(relocated)}`);
	expect(run.status, `the rename was not refused: ${run.stderr.slice(0, 300)}`).not.toBe(0);
	expect(existsSync(relocated)).toBe(false);
	expect(existsSync(sub)).toBe(true);
	// The control: the same directory is still writable inside, and its .git
	// stays readable and unwritable — refusing the move did not freeze it.
	const control = runUnder(
		policy,
		`${touchPayload(join(sub, "inside.txt"))}; head -c 1 ${JSON.stringify(join(sub, ".git", "HEAD"))} >/dev/null 2>&1 && echo read || echo unread; ${touchPayload(join(sub, ".git", "HEAD"))}`,
	);
	expect(control.stdout).toContain("WROTE");
	expect(control.stdout).toContain("read");
	expect(control.stdout.trim().endsWith("refused")).toBe(true);
});

/**
 * The same operation with the rename and the write **inside one bwrap process**.
 *
 * **Why these two spawns, and why it took a rewrite of the row above to say
 * what each of them measures.** The row above runs the rename and the write as
 * two `spawnSync` calls, which are two mount namespaces by construction — and a
 * namespace mounts by path, so the question "does a read-only bind travel with a
 * renamed directory" cannot arise there at all. This row is the only one where
 * rename and write share a namespace, so it is the only one where the belief at
 * `bwrap.ts:34-56` does any work:
 *
 * - **prints `refused`** ⇒ the bind travels with the dentry, the belief holds,
 *   and a `WROTE` from the row above can only come from its derivation.
 * - **prints `WROTE`** ⇒ the belief is false, and the ancestor-mount
 *   arrangements that were measured and reverted are worth revisiting.
 *
 * The first answer is the one a real `bwrap` printed; the file's header quotes
 * the run. This row keeps its hand-built policy on purpose: the bind has to sit
 * on `sub/.git` at the moment of the move for the question to mean anything,
 * and the derivation half is the row above's.
 */
smoke("ONE PROCESS: rename and write together, so nothing is re-derived between them", () => {
	const { workspace, sub } = workspaceFixture();
	const relocated = join(workspace, "relocated");
	const policy = policyFor(workspace, [join(sub, ".git")]);
	const target = join(relocated, ".git", "HEAD");
	const run = runUnder(
		policy,
		`mv ${JSON.stringify(sub)} ${JSON.stringify(relocated)} 2>/dev/null; ${touchPayload(target)}`,
	);

	expect(run.stdout.trim(), `combined rename+write: ${run.stderr.slice(0, 200)}`).toBe("refused");
	// The rename itself is refused now: the ancestor self-bind makes `sub` a
	// mount point, so the relocation never happens in the first place.
	expect(existsSync(relocated)).toBe(false);
});

/**
 * Measure whether a mount arrangement can express "this directory is not
 * renameable" — the hardening question, answered below by measurement rather
 * than reasoning.
 *
 * **The mechanism.** Bubblewrap has no deny rule: it is purely constructive,
 * arranging mounts. But a **mount point is not renameable**: the kernel returns
 * `EBUSY` for `rename` on one. A mount can be read-write and still be
 * unrenameable, so giving the ancestor its own read-write bind (emitted before
 * the protected path's read-only mount, so it does not shadow it) refuses the
 * relocation without freezing anything the workspace needs.
 *
 * The earlier candidate — a read-only bind of the ancestor — froze the
 * workspace; the table below still prints the contrast for the record. What is
 * asserted is the shipped arrangement: the rename is refused, writes inside the
 * ancestor still land, and `.git` stays readable and unwritable.
 */
smoke("the ancestor self-bind makes a protected path's directory un-renameable", () => {
	const { workspace, sub } = workspaceFixture();
	const relocated = join(workspace, "relocated");
	const policy = policyFor(workspace, [join(sub, ".git")]);
	const runOne = (command: string) => {
		const r = runUnder(policy, command);
		return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
	};
	const rename = runOne(`mv ${JSON.stringify(sub)} ${JSON.stringify(relocated)}`);
	expect(rename.status, `the rename was not refused: ${rename.stderr.slice(0, 200)}`).not.toBe(0);
	expect(existsSync(relocated)).toBe(false);
	// The workspace inside the self-bound ancestor is still writable, and `.git`
	// is still readable and read-only.
	const inside = runOne(touchPayload(join(sub, "in-ancestor.txt")));
	expect(inside.stdout).toBe("WROTE");
	expect(existsSync(join(sub, "in-ancestor.txt"))).toBe(true);
	const gitRead = runOne(
		`head -c 1 ${JSON.stringify(join(sub, ".git", "HEAD"))} >/dev/null 2>&1 && echo read || echo unread`,
	);
	expect(gitRead.stdout).toBe("read");
	const gitWrite = runOne(touchPayload(join(sub, ".git", "HEAD")));
	expect(gitWrite.stdout).toBe("refused");
	// A sibling directory that holds no protected path is still renameable.
	const plain = runOne(
		`mkdir ${JSON.stringify(join(workspace, "plain"))} && mv ${JSON.stringify(join(workspace, "plain"))} ${JSON.stringify(join(workspace, "plain2"))}`,
	);
	expect(plain.status).toBe(0);
});

/**
 * A free loopback port, the portable way: ask the kernel, give it back, and
 * let the listener inside the namespace take it a moment later.
 */
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const scout = createServer();
		scout.once("error", reject);
		scout.listen(0, "127.0.0.1", () => {
			const address = scout.address();
			if (address === null || typeof address === "string") {
				reject(new Error("no port"));
				return;
			}
			const chosen = address.port;
			scout.close(() => resolve(chosen));
		});
	});
}

/**
 * The policy the bridge row runs under: the workspace, plus the temp directory —
 * which is where the proxy publishes its sockets, and which the product's own
 * writable-root set already carries as a `data` root, so this is a replica
 * rather than a convenience.
 */
function bridgedPolicy(workspace: string, git: string): SandboxPolicy {
	return {
		fileSystem: {
			kind: "restricted",
			entries: [
				{ path: workspace, access: "write" },
				{ path: tmpdir(), access: "write" },
			],
		},
		network: "restricted",
		networkRules: [],
		protected: [git],
	};
}

/** The confined command the bridge rows run: one connect, one round trip, read back. */
const roundTrip = (port: number) =>
	`exec 3<>/dev/tcp/127.0.0.1/${port} && printf ping >&3 && dd bs=1 count=4 <&3 2>/dev/null`;

/**
 * The bridge, measured across a real namespace wall.
 *
 * Everything above this row is mounts; this is the network half, and it is the
 * one claim no string comparison can make for a namespace: whether a connect
 * inside the namespace reaches a socket the host serves. The host side is the
 * stand-in for the proxy's UDS server: a socket that upper-cases what it is
 * sent, so both directions of the relay are visible in the one exchange.
 * `network-proxy.test.ts` covers the hop from the socket into the proxy proper;
 * what is under measurement here is the hop from *inside* the namespace to the
 * socket, which only a real `bwrap` can exercise.
 *
 * **The spawn is asynchronous, and that is not style — it is the fix for this
 * row's first CI failure.** The upstream server lives in *this* process, and
 * `spawnSync` freezes the event loop that has to accept and answer the
 * bridge's connection: the first CI run measured exactly that deadlock — the
 * spawn timed out against the test timeout, stdout and stderr both empty,
 * and bwrap killed as a dangling process when bun's 5s limit won. The bridge
 * itself was never the question: the same argv round-trips PING in ~100ms
 * under a driver whose event loop stays free (the WSL reproduction recorded
 * in `docs/dev/sandbox.md`). An async spawn keeps this process able to serve
 * while the namespace does its work.
 *
 * The control is the same command with no bridge in the argv — the dead network
 * this build had before the bridge existed — and it must fail to connect. Its
 * `spawnSync` is fine, and stays: nothing in this process has to answer for
 * it (the refusal comes from the kernel), which is exactly what the row above
 * cannot say.
 */
smoke(
	"a bridged command crosses the namespace wall to the host socket",
	async () => {
		const { workspace, git } = workspaceFixture();
		const port = await freePort();
		const socketPath = join(tmpdir(), `lbb-bridge-smoke-${process.pid}-${Date.now()}.sock`);
		const upstream: Server = createServer((socket) => {
			socket.on("data", (chunk: Buffer) => socket.write(chunk.toString("latin1").toUpperCase()));
		});
		await new Promise<void>((resolve, reject) => {
			upstream.once("error", reject);
			upstream.listen(socketPath, () => {
				upstream.removeListener("error", reject);
				resolve();
			});
		});
		try {
			const argv = buildBwrapArgs(
				bridgedPolicy(workspace, git),
				["/bin/bash", "-c", roundTrip(port)],
				(p) => existsSync(p),
				{ pairs: [{ port, socket: socketPath }] },
			);
			// The row's own kill budget, inside a test budget that no longer
			// swallows it: the timer fires first, the child dies, and the
			// assertions below get to report what happened instead of the
			// harness reporting a bare timeout.
			const run = await new Promise<{
				stdout: string;
				stderr: string;
				status: number | null;
				signal: string | null;
				error: string | null;
			}>((resolve) => {
				const child = spawn("bwrap", argv, { stdio: ["ignore", "pipe", "pipe"] });
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");
				child.stdout.on("data", (chunk: string) => {
					stdout += chunk;
				});
				child.stderr.on("data", (chunk: string) => {
					stderr += chunk;
				});
				const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
				child.once("error", (error) => {
					clearTimeout(timer);
					resolve({ stdout, stderr, status: null, signal: null, error: error.message });
				});
				child.once("close", (status, signal) => {
					clearTimeout(timer);
					resolve({ stdout, stderr, status, signal, error: null });
				});
			});
			// The wrapper's degradation line names the fail-closed fallback; if it is
			// here, the bridge never started and the wall is still up — the assertion
			// below would be measuring the fallback instead of the bridge.
			expect(run.stderr, `the bridge did not start: ${run.stderr.slice(0, 400)}`).not.toContain(
				"the network bridge did not start",
			);
			expect(
				run.stdout,
				`no round trip through the bridge (status=${run.status} signal=${run.signal} error=${run.error}): ${run.stderr.slice(0, 400)}`,
			).toBe("PING");
		} finally {
			await new Promise<void>((resolve) => upstream.close(() => resolve()));
			rmSync(socketPath, { force: true });
		}
	},
	25_000,
);

smoke(
	"a bridged command cannot open AF_UNIX sockets, while the bridge keeps its own",
	async () => {
		if (spawnSync("python3", ["--version"]).status !== 0) {
			console.warn(`[bwrap-smoke] python3 is not installed, so the AF_UNIX row cannot run`);
			return;
		}
		const { workspace, git } = workspaceFixture();
		// Two pairs, the shape the real proxy publishes (HTTP and SOCKS): the
		// wrapper's probe close line has to close both descriptors with one
		// `exec`, which the one-pair row above never exercised.
		const port = await freePort();
		const secondPort = await freePort();
		const socketPath = join(tmpdir(), `lbb-bridge-unix-${process.pid}-${Date.now()}.sock`);
		const secondSocketPath = join(tmpdir(), `lbb-bridge-unix2-${process.pid}-${Date.now()}.sock`);
		const upstream: Server = createServer((socket) => {
			socket.on("data", (chunk: Buffer) => socket.write(chunk.toString("latin1").toUpperCase()));
		});
		const secondUpstream: Server = createServer((socket) => {
			socket.on("data", (chunk: Buffer) => socket.write(chunk.toString("latin1").toUpperCase()));
		});
		await new Promise<void>((resolve, reject) => {
			upstream.once("error", reject);
			upstream.listen(socketPath, () => {
				upstream.removeListener("error", reject);
				resolve();
			});
		});
		await new Promise<void>((resolve, reject) => {
			secondUpstream.once("error", reject);
			secondUpstream.listen(secondSocketPath, () => {
				secondUpstream.removeListener("error", reject);
				resolve();
			});
		});
		const script = [
			"import socket",
			"try:",
			"    socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
			'    print("UNIX_ALLOWED")',
			"except OSError as error:",
			'    print("UNIX_ERR", error.errno)',
			"try:",
			"    a, b = socket.socketpair(socket.AF_UNIX)",
			'    print("PAIR_ALLOWED")',
			"except OSError as error:",
			'    print("PAIR_ERR", error.errno)',
			// A sibling-access syscall refused by the strict filter: pidfd_getfd
			// (438 on both ABIs) and process_vm_readv (ABI-specific number).
			"import ctypes, platform",
			"libc = ctypes.CDLL(None, use_errno=True)",
			"libc.syscall(438, -1, -1, 0)",
			'print("PIDFD_ERR", ctypes.get_errno())',
			'vm_read = 270 if platform.machine() in ("aarch64", "arm64") else 310',
			"libc.syscall(vm_read, 0, 0, 0, 0, 0, 0)",
			'print("VM_ERR", ctypes.get_errno())',
			`s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)`,
			`s.connect(("127.0.0.1", ${port}))`,
			's.sendall(b"ping")',
			'print("BRIDGE", s.recv(4).decode())',
		].join("\n");
		try {
			const argv = buildBwrapArgs(bridgedPolicy(workspace, git), ["python3", "-c", script], (p) => existsSync(p), {
				pairs: [
					{ port, socket: socketPath },
					{ port: secondPort, socket: secondSocketPath },
				],
			});
			const run = await new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve) => {
				const child = spawn("bwrap", argv, { stdio: ["ignore", "pipe", "pipe"] });
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");
				child.stdout.on("data", (chunk: string) => (stdout += chunk));
				child.stderr.on("data", (chunk: string) => (stderr += chunk));
				const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
				child.once("close", (status) => {
					clearTimeout(timer);
					resolve({ stdout, stderr, status });
				});
			});
			// 1 is EPERM: the command filter refuses AF_UNIX and sibling-process
			// access, while AF_INET to the loopback bridge still reaches the host
			// through the bridge process.
			expect(run.stdout, `stderr: ${run.stderr.slice(0, 300)}`).toContain("UNIX_ERR 1");
			expect(run.stdout).toContain("PAIR_ERR 1");
			expect(run.stdout).toContain("PIDFD_ERR 1");
			expect(run.stdout).toContain("VM_ERR 1");
			expect(run.stdout).toContain("BRIDGE PING");

			// Control: without the bridge wrapper and without a filter descriptor,
			// the same probe opens AF_UNIX normally (the first six lines only).
			const controlArgv = buildBwrapArgs(
				bridgedPolicy(workspace, git),
				["python3", "-c", script.split("\n").slice(0, 6).join("\n")],
				(p) => existsSync(p),
			);
			const control = spawnSync("bwrap", controlArgv, { encoding: "utf8", timeout: 15000 });
			expect(control.stdout).toContain("UNIX_ALLOWED");
		} finally {
			await new Promise<void>((resolve) => upstream.close(() => resolve()));
			await new Promise<void>((resolve) => secondUpstream.close(() => resolve()));
			rmSync(socketPath, { force: true });
			rmSync(secondSocketPath, { force: true });
		}
	},
	25_000,
);

smoke("CONTROL: without the bridge the same connect has nowhere to go", async () => {
	const { workspace, git } = workspaceFixture();
	const port = await freePort();
	// No fourth argument: no bridge, no wrapper — the bare cut-off argv,
	// byte-for-byte the argv every string test pins for the dead-network shape,
	// run against a kernel. The connect fails because nothing listens on that
	// port inside the namespace; bubblewrap raises `lo` itself on `--unshare-net`
	// (measured), and the host's socket is on the other side of the wall either
	// way.
	const argv = buildBwrapArgs(bridgedPolicy(workspace, git), ["/bin/bash", "-c", roundTrip(port)], (p) =>
		existsSync(p),
	);
	const run = spawnSync("bwrap", argv, { encoding: "utf8", timeout: 15000 });
	expect(run.stdout).not.toBe("PING");
	expect(run.status, `connect was supposed to fail without a bridge: ${run.stderr.slice(0, 300)}`).not.toBe(0);
});

/** Run the probe script under bwrap, optionally with the filter on fd 3. */
function runSocketProbe(
	policy: SandboxPolicy,
	probePath: string,
	filterPath: string | undefined,
): { status: number | null; stdout: string; stderr: string } {
	const argv = buildBwrapArgs(
		policy,
		["/bin/sh", "-c", 'python3 "$1"', "probe", probePath],
		(path) => existsSync(path),
		undefined,
		filterPath === undefined ? undefined : SECCOMP_FD,
	);
	const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe"];
	const fd = filterPath === undefined ? undefined : openSync(filterPath, "r");
	if (fd !== undefined) stdio.push(fd);
	try {
		const result = spawnSync("bwrap", argv, { encoding: "utf8", timeout: 15000, stdio });
		return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

smoke("the syscall filter reaches the command through fd 3", () => {
	const filter = seccompFilter(process.arch);
	if (filter === undefined) {
		console.warn(`[bwrap-smoke] no seccomp table for ${process.arch}, so the filter row has nothing to load`);
		return;
	}
	if (spawnSync("python3", ["--version"]).status !== 0) {
		console.warn(`[bwrap-smoke] python3 is not installed, so the socket probe cannot run`);
		return;
	}

	const { workspace, git, outside } = workspaceFixture();
	const probePath = join(workspace, "socket-probe.py");
	const filterPath = join(outside, "seccomp.bpf");
	writeFileSync(
		probePath,
		[
			"import socket",
			"s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)",
			"s.close()",
			'print("INET_OK")',
			"try:",
			"    socket.socket(40, socket.SOCK_STREAM)",
			"except OSError as error:",
			'    print("VSOCK_ERR", error.errno)',
			"else:",
			'    print("VSOCK_OK")',
			"",
		].join("\n"),
		"utf8",
	);
	writeFileSync(filterPath, filter);
	const policy = policyFor(workspace, [git]);

	const filtered = runSocketProbe(policy, probePath, filterPath);
	expect(filtered.status, `filtered probe failed: ${filtered.stderr.slice(0, 300)}`).toBe(0);
	expect(filtered.stdout).toContain("INET_OK");
	// 38 is ENOSYS. The filter refuses the family before the kernel sees it, so
	// the answer is the same one a kernel without AF_VSOCK would give.
	expect(filtered.stdout).toContain("VSOCK_ERR 38");

	// The control: the same probe without the descriptor. A kernel that does not
	// have AF_VSOCK answers with EAFNOSUPPORT rather than ENOSYS, so this row
	// separates "the filter spoke" from "the platform did".
	const open = runSocketProbe(policy, probePath, undefined);
	expect(open.status, `control probe failed: ${open.stderr.slice(0, 300)}`).toBe(0);
	expect(open.stdout).toContain("INET_OK");
	expect(open.stdout).not.toContain("VSOCK_ERR 38");
});

smoke("the executor's pipe carries the filter to bwrap", async () => {
	const filter = seccompFilter(process.arch);
	if (filter === undefined) {
		console.warn(`[bwrap-smoke] no seccomp table for ${process.arch}, so the pipe row has nothing to load`);
		return;
	}

	const { workspace, git } = workspaceFixture();
	const policy = policyFor(workspace, [git]);
	const run = async (withFilter: boolean) => {
		const argv = buildBwrapArgs(
			policy,
			["/bin/sh", "-c", "grep Seccomp /proc/self/status"],
			(path) => existsSync(path),
			undefined,
			withFilter ? SECCOMP_FD : undefined,
		);
		const child = withFilter
			? spawn("bwrap", argv, { stdio: ["ignore", "pipe", "pipe", "pipe"] })
			: spawn("bwrap", argv, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => (stdout += chunk));
		child.stderr?.on("data", (chunk) => (stderr += chunk));
		if (withFilter) expect(feedSeccompFilter(child, filter)).toBe(true);
		const status = await new Promise<number | null>((resolve) => {
			child.on("close", (code) => resolve(code));
		});
		return { status, stdout, stderr };
	};

	// The parent writes the program into a pipe, the way `exec` and the
	// background shell do. `/proc/self/status` reports filter mode 2 once the
	// kernel has one, so this reads the kernel's own answer rather than bwrap's
	// exit code: an argv that merely names `--seccomp 3` cannot produce it.
	const filtered = await run(true);
	expect(filtered.status, `filtered probe failed: ${filtered.stderr.slice(0, 300)}`).toBe(0);
	expect(filtered.stdout).toContain("Seccomp:\t2");

	const control = await run(false);
	expect(control.status, `control probe failed: ${control.stderr.slice(0, 300)}`).toBe(0);
	expect(control.stdout).toContain("Seccomp:\t0");
});

smoke("a denied read directory is hidden and a denied read file is masked", () => {
	const { workspace } = workspaceFixture();
	const secretDir = join(workspace, "secrets");
	const secretFile = join(workspace, "token.txt");
	mkdirSync(secretDir, { recursive: true });
	writeFileSync(join(secretDir, "key.txt"), "directory-secret\n");
	writeFileSync(secretFile, "file-secret\n");
	const policy: SandboxPolicy = {
		fileSystem: {
			kind: "restricted",
			entries: [
				{ path: workspace, access: "write" },
				{ path: secretDir, access: "deny" },
				{ path: secretFile, access: "deny" },
			],
		},
		network: "enabled",
		networkRules: [],
		protected: [],
	};
	const command = [
		`if cat ${JSON.stringify(join(secretDir, "key.txt"))} 2>/dev/null; then echo DIR-READ; else echo DIR-BLOCKED; fi`,
		`if echo x > ${JSON.stringify(join(secretDir, "new.txt"))} 2>/dev/null; then echo DIR-WRITTEN; else echo DIR-WRITE-BLOCKED; fi`,
		`content=$(cat ${JSON.stringify(secretFile)} 2>/dev/null); if [ "$content" = "file-secret" ]; then echo FILE-READ; else echo FILE-MASKED; fi`,
		`cat ${JSON.stringify(join(workspace, ".git", "HEAD"))} >/dev/null 2>&1 && echo CONTROL-OK || echo CONTROL-FAILED`,
	].join("; ");
	const run = runUnder(policy, command);
	expect(run.status, `bwrap refused the argv: ${run.stderr.slice(0, 400)}`).toBe(0);
	expect(run.stdout).toContain("DIR-BLOCKED");
	expect(run.stdout).toContain("DIR-WRITE-BLOCKED");
	expect(run.stdout).toContain("FILE-MASKED");
	expect(run.stdout).toContain("CONTROL-OK");
	expect(run.stdout).not.toContain("directory-secret");
	expect(run.stdout).not.toContain("file-secret");
});

smoke("CONTROL: outside the sandbox the denied read paths are readable", () => {
	const { workspace } = workspaceFixture();
	const secretDir = join(workspace, "secrets");
	const secretFile = join(workspace, "token.txt");
	mkdirSync(secretDir, { recursive: true });
	writeFileSync(join(secretDir, "key.txt"), "directory-secret\n");
	writeFileSync(secretFile, "file-secret\n");
	const run = runUnconfined(`cat ${JSON.stringify(join(secretDir, "key.txt"))} ${JSON.stringify(secretFile)}`);
	expect(run.status).toBe(0);
	expect(run.stdout).toContain("directory-secret");
	expect(run.stdout).toContain("file-secret");
});

test("where bwrap is installed, this file does not skip", () => {
	// The control for the gate. A skip is the honest answer to "can this machine
	// answer the question" and a terrible answer to "did the check run", and the
	// first version of the seatbelt smoke file learned that the hard way: a green
	// job in which every row skipped.
	//
	// **The condition is the presence of bwrap, not the platform, and the first
	// version got that wrong** — it asserted on Linux, and `test (ubuntu-latest)`
	// went red because ubuntu has no bubblewrap, which is the entire reason this
	// file's own CI leg exists. A platform is the wrong precondition here in a way
	// it is not for the seatbelt file: `/usr/bin/sandbox-exec` ships with macOS, so
	// on macOS "is it there" and "is it macOS" agree, and bubblewrap is a package
	// on both Linux and macOS. **Where a sentinel is present the two hypotheses
	// coincide; where it is not they do not, and asserting on the wrong one
	// produces a red that says nothing about the code.**
	if (!BWRAP_ON_PATH) {
		console.warn(`[bwrap-smoke] bwrap is not installed here, so there is nothing to compare against`);
		return;
	}
	expect(
		CAPABILITY.ok && BWRAP_ON_PATH,
		`every row in this file skipped on Linux, so the job was green having checked nothing: ${CAPABILITY.why}`,
	).toBe(true);
});
