/**
 * Reaching a toolchain the container cannot be granted on disk.
 *
 * An AppContainer's read+execute access is either already in the root's DACL
 * (`ALL APPLICATION PACKAGES` on the system drive's program directories) or
 * has to be written into it. Writing an ACE needs WRITE_DAC on the root, and a
 * non-elevated user does not hold it on a program directory on another drive
 * (measured: `D:\Program Files\Git` and `D:\Program Files\nodejs`, owned by
 * Administrators, with no principal the container token carries). The grant is
 * refused with access-denied before any confined command can rely on it.
 *
 * Staging turns that refusal into a reachable copy: the root is copied once
 * into a user-owned cache directory, the copy gets the grant the original
 * refused, and every confined spawn rewrites the machine's spelling of the
 * root to the staged path — in its environment and in the resolved program
 * paths. The cache is keyed by the source root; a manifest records the size
 * and mtime of each resolved program under it so an upgraded toolchain is
 * copied again instead of running stale binaries.
 *
 * A fresh copy is also patched in place before it is published: relocatable PE
 * images gain DYNAMIC_BASE so parent and forked child share image bases under
 * the container's mandatory ASLR, and a known msys-2.0.dll build gets the
 * container compatibility fixes in msys-runtime.ts. The source installation is
 * never modified. The stage manifest version is bumped whenever the patch set
 * changes, so an older unpatched cache is rebuilt instead of reused.
 */
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grantAllApplicationPackagesReadExecute } from "./appcontainer.ts";
import { patchStagedToolchain } from "./msys-runtime.ts";
import { isFileSync, type ToolchainRewrite } from "./toolchain-roots.ts";

/** Written at the top of every staged root; its absence makes the copy stale. */
export const STAGE_MANIFEST_NAME = ".labunbun-stage.json";

interface StageAnchor {
	/** Path relative to the source root, spelled with the root's own separators. */
	path: string;
	size: number;
	mtimeMs: number;
}

interface StageManifest {
	version: 2;
	source: string;
	anchors: StageAnchor[];
}

export interface StageToolchainOptions {
	env?: Readonly<Record<string, string | undefined>>;
	/** Override the cache directory, for tests. */
	cacheRoot?: string;
}

export interface StageToolchainOutcome {
	/** The user-owned copy that can be granted read+execute. */
	staged?: string;
	error?: string;
}

/** The cache the staged toolchains live under: per user, outside any granted workspace. */
export function defaultToolchainCacheRoot(
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
	const local = (env.LOCALAPPDATA ?? "").trim();
	if (local !== "") return join(local, "labunbun", "toolchains");
	const profile = (env.USERPROFILE ?? "").trim();
	if (profile !== "") return join(profile, "AppData", "Local", "labunbun", "toolchains");
	return null;
}

/** The deterministic copy directory for one source root. */
export function stagedRootFor(root: string, cacheRoot: string): string {
	const key = root.replace(/\//g, "\\").toLowerCase();
	const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
	return join(cacheRoot, digest);
}

function isWithinProgram(program: string, root: string): boolean {
	const programPath = program.replace(/\//g, "\\").toLowerCase();
	const rootPath = root.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
	return programPath.startsWith(`${rootPath}\\`);
}

function anchorsFor(root: string, programs: readonly string[]): StageAnchor[] {
	const anchors: StageAnchor[] = [];
	const seen = new Set<string>();
	for (const program of programs) {
		if (!isWithinProgram(program, root)) continue;
		const relative = program.replace(/\//g, "\\").slice(root.replace(/\\+$/, "").length + 1);
		const key = relative.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		try {
			const stats = statSync(program);
			if (!stats.isFile()) continue;
			anchors.push({ path: relative, size: stats.size, mtimeMs: stats.mtimeMs });
		} catch {
			// A program that vanished between resolution and staging is not an anchor.
		}
	}
	return anchors;
}

function readManifest(dest: string): StageManifest | null {
	try {
		const parsed = JSON.parse(readFileSync(join(dest, STAGE_MANIFEST_NAME), "utf8")) as Partial<StageManifest>;
		if (parsed.version !== 2 || typeof parsed.source !== "string" || !Array.isArray(parsed.anchors)) return null;
		const anchors: StageAnchor[] = [];
		for (const anchor of parsed.anchors) {
			if (typeof anchor?.path !== "string" || typeof anchor.size !== "number" || typeof anchor.mtimeMs !== "number") {
				return null;
			}
			anchors.push({ path: anchor.path, size: anchor.size, mtimeMs: anchor.mtimeMs });
		}
		return { version: 2, source: parsed.source, anchors };
	} catch {
		return null;
	}
}

function isFreshCopy(dest: string, root: string, anchors: readonly StageAnchor[]): boolean {
	const manifest = readManifest(dest);
	if (manifest === null) return false;
	if (manifest.source.toLowerCase() !== root.toLowerCase()) return false;
	// Callers stage the same root for different shells, so the anchor set can
	// be a subset of what an earlier caller recorded. Compare by path and
	// require every requested anchor to match, rather than by position, so an
	// extra anchor from another shell does not force a fresh copy each probe.
	const recorded = new Map<string, StageAnchor>();
	for (const anchor of manifest.anchors) recorded.set(anchor.path.toLowerCase(), anchor);
	for (const expected of anchors) {
		const entry = recorded.get(expected.path.toLowerCase());
		if (entry === undefined) return false;
		if (entry.size !== expected.size || entry.mtimeMs !== expected.mtimeMs) return false;
		const stagedProgram = join(dest, expected.path);
		if (!isFileSync(stagedProgram)) return false;
		try {
			if (statSync(stagedProgram).size !== expected.size) return false;
		} catch {
			return false;
		}
	}
	return true;
}

/**
 * Make `root` reachable inside the container by copying it to the user-owned
 * cache when it is not already there, and return the copy. Idempotent: a copy
 * whose manifest still matches the source's programs is reused as is.
 */
export function stageToolchainRoot(
	root: string,
	programs: readonly string[],
	options: StageToolchainOptions = {},
): StageToolchainOutcome {
	const cacheRoot = options.cacheRoot ?? defaultToolchainCacheRoot(options.env ?? process.env);
	if (cacheRoot === null) return { error: "no user cache directory is known (LOCALAPPDATA and USERPROFILE are unset)" };
	const dest = stagedRootFor(root, cacheRoot);
	const anchors = anchorsFor(root, programs);
	if (existsSync(dest) && isFreshCopy(dest, root, anchors)) {
		// Idempotent and cheap once covered: the grant path then skips writing a
		// per-profile ACE over the whole toolchain tree on every acquire.
		grantAllApplicationPackagesReadExecute(dest);
		return { staged: dest };
	}
	try {
		mkdirSync(cacheRoot, { recursive: true });
	} catch (error) {
		return { error: `the toolchain cache ${cacheRoot} could not be created: ${String(error)}` };
	}
	const tmp = `${dest}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	try {
		cpSync(root, tmp, { recursive: true, verbatimSymlinks: true });
		patchStagedToolchain(tmp);
		const manifest: StageManifest = { version: 2, source: root, anchors };
		writeFileSync(join(tmp, STAGE_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		rmSync(dest, { recursive: true, force: true });
		renameSync(tmp, dest);
		grantAllApplicationPackagesReadExecute(dest);
		return { staged: dest };
	} catch (error) {
		rmSync(tmp, { recursive: true, force: true });
		// Another process may have finished the same copy while this one was
		// working; its copy is as good as the one this call just abandoned.
		if (existsSync(dest) && isFreshCopy(dest, root, anchors)) return { staged: dest };
		return { error: `copying ${root} to ${dest} failed: ${String(error)}` };
	}
}

/** Append one staged root to the rewrite list, keeping a single entry per source root. */
export function recordToolchainRewrite(
	rewrites: readonly ToolchainRewrite[],
	from: string,
	to: string,
): ToolchainRewrite[] {
	return [...rewrites.filter((rewrite) => rewrite.from.toLowerCase() !== from.toLowerCase()), { from, to }];
}
