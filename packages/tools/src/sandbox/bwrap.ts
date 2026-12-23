// The Linux backend: a `bwrap` argument vector generated from a `SandboxPolicy`.
// Pure: which policy is in force is the only thing this file branches on, and
// `exists` is injected so a test's verdict is a fact about the policy.
// Long-form design notes: docs/dev/sandbox.md
import { canWrite, type SandboxPolicy } from "@labunbun/agent";
import { type UnixBridge, wrapWithBridge } from "./bridge.ts";
import { seccompExecRuntime } from "./seccomp-exec.ts";

/** What the bwrap translator needs to know about one denied read path, answered by an injected filesystem probe. */
export interface DeniedPathInfo {
	/** Whether the resolved path is a directory (masked with an empty tmpfs) or anything else (masked with /dev/null). */
	readonly isDirectory: boolean;
	/** Where the path really lives after symlinks; bwrap refuses to mount onto a symlink. */
	readonly canonicalPath: string;
}

// Long-form design notes: docs/dev/sandbox.md
/** Build the `bwrap` argument vector for `policy`, wrapping `command`. */
export function buildBwrapArgs(
	policy: SandboxPolicy,
	command: string[],
	exists: (path: string) => boolean = () => true,
	bridge?: UnixBridge,
	seccompFd?: number,
	inspectDeniedPath: (path: string) => DeniedPathInfo | null = (path) =>
		exists(path) ? { isDirectory: true, canonicalPath: path } : null,
): string[] {
	// The bridge only ever wraps a command the namespace is about to cut off.
	// On an open axis there is no namespace and nothing to bridge; with no
	// bridge, or with no `/bin/bash` to run the wrapper (wrapping declines),
	// the command keeps the bare argv it had — the dead network, which is the
	// fail-closed shape. Computed once, here, because both branches below
	// reach the same `--unshare-net` and a bridge on only one of them would be
	// the same bug the shared `namespaceArgs` exists to prevent.
	const bridged =
		policy.network === "enabled" || bridge === undefined ? undefined : wrapWithBridge(command, bridge, exists);
	// A restricted command with no bridge wrapper still gets the command's own
	// AF_UNIX refusal stacked by the helper when this caller is handing bwrap a
	// seccomp descriptor (the production spawn paths always are). With a bridge,
	// `wrapWithBridge` already ends in this same helper after the bridge is up.
	const effective =
		bridged ??
		(policy.network !== "enabled" && seccompFd !== undefined
			? [...seccompExecRuntime(exists), "--", ...command]
			: command);

	if (policy.fileSystem.kind === "unrestricted") {
		return policy.network === "enabled"
			? [...command]
			: [...fullFilesystemArgs(bridged, seccompFd), "--", ...effective];
	}

	const writable = policy.fileSystem.entries.filter((entry) => canWrite(entry.access));
	// Bubblewrap is purely constructive: it has no deny rule, so a read deny is
	// a mount that hides the path. Directories become an empty mode-000 tmpfs
	// remounted read-only; files and sockets get /dev/null bound over them.
	// Both land after every bind/protection so they shadow whatever would have
	// made the path reachable, the writable roots included.
	const readDenies = readDenyArgs(policy, inspectDeniedPath);
	const protectedPaths = policy.protected;

	return [
		"--new-session",
		"--die-with-parent",
		// Read baseline: readable everywhere, matching this build's read-only mode.
		// `read` entries are additions to this and so produce no mount at all,
		// which is what `buildSandboxPolicy` means by "on the backends where the
		// default is readable they are not emitted at all".
		"--ro-bind",
		"/",
		"/",
		// A minimal writable /dev with the standard nodes. It has to come before
		// the writable roots so an explicit writable bind under /dev still lands.
		"--dev",
		"/dev",
		// Writable roots first, read-only paths after them: a later mount shadows
		// an earlier one at the same path, and this is the ordering that protects
		// `.git`. See the file header.
		...writable.flatMap((entry) => ["--bind", entry.path, entry.path]),
		// Every existing directory between a writable root and a protected path
		// gets a read-write bind onto itself. The mount makes it a mount point,
		// and the kernel refuses rename(2) on a mount point with EBUSY — that
		// closes the relocation bypass (renaming `sub/` so `sub/.git` lands at a
		// path no longer covered by the policy) without freezing anything: the
		// bind is read-write, so writes anywhere inside still land, and it lands
		// before the protected path's own read-only mount so that mount is not
		// shadowed. The writable root itself is already a mount point from the
		// binds above and is skipped.
		...protectedAncestors(policy, writable, exists).flatMap((dir) => ["--bind", dir, dir]),
		// Long-form design notes: docs/dev/sandbox.md
		...protectedPaths.flatMap((path) => readOnlyPathArgs(path, exists)),
		// Last of the filesystem mounts, so a denied path under a writable root
		// or a protected directory is still hidden.
		...readDenies,
		...namespaceArgs(policy.network),
		"--cap-drop",
		"ALL",
		// The wrapper's `ip` fallback for older bubblewrap's down `lo` takes
		// CAP_NET_ADMIN; current bubblewrap raises `lo` itself on
		// `--unshare-net` (its `loopback_setup()`, measured against 0.9.0 in
		// CI), so on those versions this grant sits unused. It is scoped to
		// the namespace its holder already lives in — it can configure these
		// interfaces and nothing the host owns — and it is granted only when
		// a bridge is actually in the argv. Without one the drop stays total.
		...(bridged === undefined ? [] : ["--cap-add", "CAP_NET_ADMIN"]),
		// Last option before the command: bubblewrap applies the filter after
		// every mount and namespace is in place and immediately before exec.
		...(seccompFd === undefined ? [] : ["--seccomp", String(seccompFd)]),
		"--",
		...effective,
	];
}

/**
 * Directories inside a writable root that hold a protected path below them
 * (`sub` for `sub/.git`) and exist on disk. Each gets a read-write self-bind
 * so it becomes a mount point, which the kernel will not rename. The writable
 * root itself is excluded: it is already a mount point from its own `--bind`.
 * Paths that do not exist are skipped because bubblewrap refuses to start on a
 * missing bind source.
 */
function protectedAncestors(
	policy: SandboxPolicy,
	writable: readonly { path: string }[],
	exists: (path: string) => boolean,
): string[] {
	const roots = writable.map((entry) => normalizeMountPath(entry.path));
	const rootSet = new Set(roots);
	const found = new Set<string>();
	for (const raw of policy.protected) {
		const path = normalizeMountPath(raw);
		for (const root of roots) {
			if (!isAtOrBelow(path, root) || path === root) continue;
			let current = path;
			// Bounded walk: the policy is data, and a path that never reaches
			// the root (or a malformed one) must not spin here.
			for (let guard = 0; guard < 256; guard++) {
				const parent = parentOfPath(current);
				if (parent === "" || parent === current || !isAtOrBelow(parent, root)) break;
				if (parent !== root && !rootSet.has(parent) && exists(parent)) found.add(parent);
				if (parent === root) break;
				current = parent;
			}
		}
	}
	return [...found].sort();
}

/** One spelling of a mount path for the ancestry walk: no trailing slash unless it is `/`. */
function normalizeMountPath(path: string): string {
	if (path === "/") return path;
	const trimmed = path.replace(/\/+$/, "");
	return trimmed === "" ? "/" : trimmed;
}

/** The parent of a slash-separated mount path, or `""` at a root. */
function parentOfPath(path: string): string {
	if (path === "/" || path === "") return "";
	const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
	const slash = trimmed.lastIndexOf("/");
	if (slash < 0) return "";
	if (slash === 0) return "/";
	const parent = trimmed.slice(0, slash);
	// A bare drive (`C:`) is its own root; stop rather than walk to "".
	return /^[A-Za-z]:$/.test(parent) ? "" : parent;
}

// Long-form design notes: docs/dev/sandbox.md
/** The argv that makes one protected path read-only, chosen by whether it is there. */
function readOnlyPathArgs(path: string, exists: (path: string) => boolean): string[] {
	if (exists(path)) return ["--ro-bind", path, path];
	return ["--perms", "555", "--tmpfs", path, "--remount-ro", path];
}

/**
 * The mounts that hide every denied read path that exists. Paths are resolved
 * through symlinks before mounting (bwrap refuses a symlink destination), one
 * mount per resolved location, and a path already hidden under an earlier
 * directory mask is dropped rather than mounted inside that empty tmpfs.
 */
function readDenyArgs(policy: SandboxPolicy, inspectDeniedPath: (path: string) => DeniedPathInfo | null): string[] {
	const paths = policy.fileSystem.entries.filter((entry) => entry.access === "deny").map((entry) => entry.path);
	if (paths.length === 0) return [];
	const targets: Array<{ path: string; isDirectory: boolean }> = [];
	const seen = new Set<string>();
	for (const path of paths) {
		const info = inspectDeniedPath(path);
		if (info === null) continue;
		const canonical = info.canonicalPath.replace(/\\/g, "/").replace(/\/+$/, "");
		if (canonical === "" || canonical === "/") continue;
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		targets.push({ path: canonical, isDirectory: info.isDirectory });
	}
	// Shallowest first so a parent directory's tmpfs rounds up its descendants
	// before they are considered; lexicographic tie-break keeps the argv stable.
	targets.sort((a, b) => a.path.split("/").length - b.path.split("/").length || (a.path < b.path ? -1 : 1));
	const maskedDirs: string[] = [];
	const args: string[] = [];
	for (const target of targets) {
		if (maskedDirs.some((dir) => isAtOrBelow(target.path, dir))) continue;
		if (target.isDirectory) {
			maskedDirs.push(target.path);
			// --perms 000 on the tmpfs, then --remount-ro: a bare --tmpfs is
			// writable inside the namespace, and the empty dir must be neither
			// readable nor writable.
			args.push("--perms", "000", "--tmpfs", target.path, "--remount-ro", target.path);
		} else {
			args.push("--ro-bind", "/dev/null", target.path);
		}
	}
	return args;
}

function isAtOrBelow(candidate: string, root: string): boolean {
	return candidate === root || candidate.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/**
 * The namespace flags. The network flag is present **exactly** when the policy
 * restricts the network, and the filesystem has nothing to say about it either
 * way.
 */
function namespaceArgs(network: SandboxPolicy["network"]): string[] {
	const args = [
		// Requested explicitly rather than relying on bubblewrap's auto-enable,
		// which it skips when the caller is already uid 0.
		"--unshare-user",
		"--unshare-pid",
		"--unshare-ipc",
	];
	// Fail closed, and match what `networkPolicy` does for seatbelt: the two
	// backends used to disagree about a value that should not exist, leaving the
	// network open on one and closed on the other.
	// Long-form design notes: docs/dev/sandbox.md
	if (network !== "enabled") args.push("--unshare-net");
	// A fresh procfs, so host process roots are not reachable through /proc.
	args.push("--proc", "/proc");
	return args;
}

/**
 * The full-filesystem argv: the writable-root bind for `/`, plus the namespace
 * flags. Reached only by the branch documented on `buildBwrapArgs`; the fully
 * unconfined case returns the command instead of building this.
 */
function fullFilesystemArgs(bridged: string[] | undefined, seccompFd: number | undefined): string[] {
	return [
		"--new-session",
		"--die-with-parent",
		"--bind",
		"/",
		"/",
		"--dev",
		"/dev",
		...namespaceArgs("restricted"),
		"--cap-drop",
		"ALL",
		// Same grant and same reason as the restricted-filesystem branch on
		// `buildBwrapArgs`: only a bridged command needs to configure its own
		// namespace's loopback.
		...(bridged === undefined ? [] : ["--cap-add", "CAP_NET_ADMIN"]),
		// The filesystem is open here, but the network axis is still the
		// namespace's. The syscall filter is part of that boundary, not the
		// filesystem's, so it rides along.
		...(seccompFd === undefined ? [] : ["--seccomp", String(seccompFd)]),
	];
}
