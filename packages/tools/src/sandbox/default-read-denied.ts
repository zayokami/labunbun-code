// The paths a confined command must not read: the user's secret stores and the
// local container socket, plus whatever the user lists in permissions.denyRead.
// Long-form design notes: docs/dev/sandbox.md
// Kept pure like default-writable-roots.ts: `home` is an argument, never read
// from the process, so a policy is a function of what the caller supplied.

/**
 * Home-relative directories that hold credentials or keys. Denied by default
 * for confined commands in every restricted sandbox mode. They are added only
 * when the caller named a home directory.
 */
export const DEFAULT_DENIED_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".kube"] as const;

/**
 * Machine-wide sensitive paths. `/var/run/docker.sock` is the usual host escape
 * hatch: access to the Docker daemon is root on the host regardless of uid. On
 * Linux `/var/run` is a symlink to `/run`; the bwrap translator masks where the
 * path resolves, so the real socket is covered through both spellings.
 */
export const DEFAULT_DENIED_SYSTEM_PATHS = ["/var/run/docker.sock"] as const;

export interface DeniedReadRootOptions {
	/** The home directory this session serves; absent means no home-relative defaults. */
	home?: string;
	/** Extra paths from `permissions.denyRead`, added after the defaults. */
	configured?: readonly string[];
}

function normalizedHome(home: string | undefined): string {
	return (home ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Collapse `.`/`..` segments and repeated separators without touching the filesystem. */
function collapseLexicalSegments(value: string): string {
	if (value.startsWith("//")) return `//${value.slice(2).replace(/\/+/g, "/")}`;
	let prefix = "";
	let rest = value;
	if (/^[A-Za-z]:/.test(rest)) {
		prefix = rest.slice(0, 2);
		rest = rest.slice(2);
	} else if (rest.startsWith("/")) {
		prefix = "/";
		rest = rest.slice(1);
	}
	const segments: string[] = [];
	for (const segment of rest.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (segments.length > 0) segments.pop();
			continue;
		}
		segments.push(segment);
	}
	const joined = segments.join("/");
	if (prefix === "/") return `/${joined}`;
	if (prefix !== "") return joined === "" ? `${prefix}/` : `${prefix}/${joined}`;
	return joined;
}

function normalizeDeniedPath(raw: string, home: string): string | null {
	let value = raw.trim();
	if (value === "") return null;
	// Tilde expansion is home-relative on both separators. Without a home the
	// entry cannot be made absolute, so it is dropped rather than left as a
	// literal "~" that would match nothing.
	if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) {
		if (home === "") return null;
		value = value === "~" ? home : `${home}/${value.slice(2)}`;
	}
	value = value.replace(/\\/g, "/");
	value = collapseLexicalSegments(value);
	const absolute = value.startsWith("/") || /^[A-Za-z]:\//.test(value);
	if (!absolute) return null;
	value = value.replace(/\/+$/, "");
	// Denying the filesystem root would make every command unable to start
	// (dyld/dynamic loader, bwrap's own mounts), and a bare drive root has the
	// same effect. Neither is a "sensitive path"; both are refused here.
	if (value === "" || value === "/" || /^[A-Za-z]:$/.test(value)) return null;
	return value;
}

// Long-form design notes: docs/dev/sandbox.md
/** The full read-deny list: defaults plus configured paths, canonical `/` spelling, deduplicated. */
export function resolveDeniedReadPaths(options: DeniedReadRootOptions = {}): string[] {
	const home = normalizedHome(options.home);
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (raw: string): void => {
		const path = normalizeDeniedPath(raw, home);
		if (path === null) return;
		// Exact dedupe only: on a case-sensitive filesystem two spellings are two
		// paths, and folding them could drop one of them from the deny list.
		if (seen.has(path)) return;
		seen.add(path);
		out.push(path);
	};
	if (home !== "") for (const dir of DEFAULT_DENIED_HOME_DIRS) add(`${home}/${dir}`);
	for (const path of DEFAULT_DENIED_SYSTEM_PATHS) add(path);
	for (const path of options.configured ?? []) add(path);
	return out;
}

// Long-form design notes: docs/dev/sandbox.md
/** The `/permissions` line for the read-deny list, from the same resolver that builds the policy. */
export function describeDeniedReadPaths(options: DeniedReadRootOptions = {}): string {
	const paths = resolveDeniedReadPaths(options);
	if (paths.length === 0) return "Read denied: none.";
	const home = normalizedHome(options.home);
	const shown = paths.map((path) =>
		home !== "" && path.toLowerCase().startsWith(`${home.toLowerCase()}/`) ? `~${path.slice(home.length)}` : path,
	);
	return `Read denied: ${shown.join(", ")}`;
}
