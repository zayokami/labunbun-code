/**
 * How the read-deny list flows from `workspacePolicy` into a policy and into
 * the OS translators: the sensitive defaults, the user's configured additions,
 * and the concrete argv/profile rules both native backends emit.
 */
import { describe, expect, test } from "bun:test";
import type { SandboxPolicy } from "@labunbun/agent";
import { policyFor, resolveSandboxExecution } from "../src/sandbox/index.ts";
import { decideRead, decideWrite } from "../src/sandbox/simulated.ts";
import { workspacePolicy } from "../src/sandbox/workspace-policy.ts";

const HOME = "/home/u";
const WORKSPACE = "/w/repo";

function deniedPaths(policy: SandboxPolicy): string[] {
	return policy.fileSystem.entries.filter((entry) => entry.access === "deny").map((entry) => entry.path);
}

describe("workspacePolicy carries the read-deny list", () => {
	test("workspace-write gets the home defaults, the Docker socket, and configured extras", async () => {
		const policy = await workspacePolicy(WORKSPACE, {
			sandbox: "workspace-write",
			home: HOME,
			denyReadPaths: ["~/private", "/etc/keys"],
		});
		expect(deniedPaths(policy)).toEqual([
			`${HOME}/.ssh`,
			`${HOME}/.aws`,
			`${HOME}/.gnupg`,
			`${HOME}/.kube`,
			"/var/run/docker.sock",
			`${HOME}/private`,
			"/etc/keys",
		]);
	});

	test("read-only carries them too", async () => {
		const policy = await workspacePolicy(WORKSPACE, { sandbox: "read-only", home: HOME });
		expect(deniedPaths(policy)).toContain(`${HOME}/.ssh`);
		expect(deniedPaths(policy)).toContain("/var/run/docker.sock");
	});

	test("danger-full-access carries none, because it is the absence of a policy", async () => {
		const policy = await workspacePolicy(WORKSPACE, {
			sandbox: "danger-full-access",
			home: HOME,
			denyReadPaths: ["/etc/keys"],
		});
		expect(policy.fileSystem.kind).toBe("unrestricted");
		expect(deniedPaths(policy)).toEqual([]);
	});

	test("without a home only the machine-wide default and configured paths are denied", async () => {
		const policy = await workspacePolicy(WORKSPACE, {
			sandbox: "workspace-write",
			denyReadPaths: ["/etc/keys"],
		});
		expect(deniedPaths(policy)).toEqual(["/var/run/docker.sock", "/etc/keys"]);
	});
});

describe("read and write decisions see the deny entries", () => {
	test("a secret under the home is refused for reading and writing, a sibling is not", async () => {
		const policy = await workspacePolicy(WORKSPACE, { sandbox: "workspace-write", home: HOME });
		expect(decideRead(policy, `${HOME}/.ssh/id_ed25519`, WORKSPACE).allowed).toBe(false);
		expect(decideWrite(policy, `${HOME}/.ssh/id_ed25519`, WORKSPACE).allowed).toBe(false);
		expect(decideRead(policy, `${WORKSPACE}/src/index.ts`, WORKSPACE).allowed).toBe(true);
	});

	test("a configured path inside the workspace is refused by the tool layer too", async () => {
		const policy = await workspacePolicy(WORKSPACE, {
			sandbox: "workspace-write",
			denyReadPaths: [`${WORKSPACE}/secret.txt`],
		});
		expect(decideRead(policy, `${WORKSPACE}/secret.txt`, WORKSPACE).allowed).toBe(false);
		expect(decideWrite(policy, `${WORKSPACE}/secret.txt`, WORKSPACE).allowed).toBe(false);
		expect(decideRead(policy, `${WORKSPACE}/README.md`, WORKSPACE).allowed).toBe(true);
	});
});

describe("the native translators receive the deny entries", () => {
	test("seatbelt emits deny file-read* rules for every default path", () => {
		const policy = policyFor({
			sandbox: "workspace-write",
			workspace: WORKSPACE,
			denyReadPaths: [`${HOME}/.ssh`, "/var/run/docker.sock"],
		});
		const resolution = resolveSandboxExecution({
			policy,
			command: ["bash", "-lc", "true"],
			platform: "darwin",
			hasNativeBackend: true,
		});
		expect(resolution.kind).toBe("native");
		if (resolution.kind !== "native") return;
		const profile = resolution.execution.argv[2] as string;
		expect(profile).toContain('(deny file-read* file-write* (subpath (param "DENIED_1")))');
		expect(resolution.execution.argv).toContain(`-DDENIED_1=${HOME}/.ssh`);
		expect(resolution.execution.argv).toContain("-DDENIED_2=/var/run/docker.sock");
	});

	test("bwrap masks an existing directory with mode 000 tmpfs and an existing file with /dev/null", () => {
		const policy = policyFor({
			sandbox: "workspace-write",
			workspace: WORKSPACE,
			denyReadPaths: [`${HOME}/.ssh`, "/var/run/docker.sock", `${HOME}/missing`],
		});
		const resolution = resolveSandboxExecution({
			policy,
			command: ["bash", "-lc", "true"],
			platform: "linux",
			hasNativeBackend: true,
			exists: (path) => path !== `${HOME}/missing`,
			inspectDeniedPath: (path) => {
				if (path === `${HOME}/.ssh`) return { isDirectory: true, canonicalPath: path };
				if (path === "/var/run/docker.sock") {
					return { isDirectory: false, canonicalPath: "/run/docker.sock" };
				}
				return null;
			},
		});
		expect(resolution.kind).toBe("native");
		if (resolution.kind !== "native") return;
		const argv = resolution.execution.argv;
		const tmpfs = argv.indexOf("--tmpfs");
		expect(argv.slice(tmpfs - 10, tmpfs + 3)).toContain("--perms");
		expect(argv.slice(argv.indexOf("--perms"), argv.indexOf("--perms") + 6)).toEqual([
			"--perms",
			"000",
			"--tmpfs",
			`${HOME}/.ssh`,
			"--remount-ro",
			`${HOME}/.ssh`,
		]);
		const mask = argv.indexOf("/run/docker.sock");
		expect(mask).toBeGreaterThan(0);
		expect(argv.slice(mask - 2, mask + 1)).toEqual(["--ro-bind", "/dev/null", "/run/docker.sock"]);
		expect(argv.includes(`${HOME}/missing`)).toBe(false);
	});
});
