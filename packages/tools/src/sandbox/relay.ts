// The Windows container has no argv wrapper: confinement is a spawn-time
// property of CreateProcessW, and the SDK transports and the hook runner open
// their own children with child_process.spawn. The relay is the bridge between
// the two: `confineSpawn` hands the caller a plain SpawnSpec that launches this
// helper (unconfined), and the helper starts the real command with
// `spawnConfined` in the session's profile, piping stdio both ways and
// forwarding the exit code. The host holds the ACL grant for the helper's
// lifetime; the helper only derives the same deterministic profile name and
// spawns under it.
// Long-form design notes: docs/dev/sandbox.md
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	applyAppContainerEnv,
	canonicalPathForChild,
	confinedCommandLine,
	confinedEnvBlock,
	ensureAppContainerProfile,
	spawnConfined,
	windowsArgvCommandLine,
} from "./appcontainer.ts";
import { remapToolchainEnv, type ToolchainRewrite } from "./toolchain-roots.ts";

/** What the host and the relay process agree on, carried as one argv token. */
export interface RelayConfig {
	workspace: string;
	network: boolean;
	readOnly: boolean;
	command: string;
	args: readonly string[];
	cwd: string;
	rewrites: readonly ToolchainRewrite[];
	/** Environment overrides for the confined child (TEMP/TMP and cache variables when redirected). */
	env?: Record<string, string>;
}

// Long-form design notes: docs/dev/sandbox.md
/**
 * The argv that starts the relay under this same executable. Two shapes, the
 * same two the Linux bridge has: a source checkout runs `relay-main.ts` beside
 * this file, and a compiled binary re-enters its own entry point with
 * `__relay`, because on disk there is no script to point at. `exists` is
 * injected so a test can hold either shape still.
 */
export function relayRuntime(exists: (path: string) => boolean = existsSync): string[] {
	const script = join(import.meta.dir, "relay-main.ts");
	return exists(script) ? [process.execPath, script] : [process.execPath, "__relay"];
}

/** One argv-safe token carrying the relay's configuration. */
export function encodeRelayConfig(config: RelayConfig): string {
	return Buffer.from(JSON.stringify(config), "utf8").toString("base64url");
}

/** Read the token back, refusing a malformed one rather than spawning under a guessed configuration. */
export function decodeRelayConfig(encoded: string): RelayConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
	} catch {
		throw new Error("the Windows sandbox relay received an unreadable configuration");
	}
	if (parsed === null || typeof parsed !== "object")
		throw new Error("the Windows sandbox relay configuration is not an object");
	const value = parsed as Record<string, unknown>;
	const args = value.args;
	const rewrites = value.rewrites;
	if (
		typeof value.workspace !== "string" ||
		value.workspace === "" ||
		typeof value.network !== "boolean" ||
		typeof value.readOnly !== "boolean" ||
		typeof value.command !== "string" ||
		value.command === "" ||
		typeof value.cwd !== "string" ||
		value.cwd === "" ||
		!Array.isArray(args) ||
		!args.every((arg): arg is string => typeof arg === "string") ||
		!Array.isArray(rewrites)
	) {
		throw new Error("the Windows sandbox relay configuration is missing a required field");
	}
	const parsedRewrites: ToolchainRewrite[] = [];
	for (const rewrite of rewrites) {
		if (
			rewrite === null ||
			typeof rewrite !== "object" ||
			typeof (rewrite as Record<string, unknown>).from !== "string" ||
			typeof (rewrite as Record<string, unknown>).to !== "string"
		) {
			throw new Error("the Windows sandbox relay configuration carries a malformed staged-toolchain rewrite");
		}
		parsedRewrites.push({ from: rewrite.from, to: rewrite.to });
	}
	let parsedEnv: Record<string, string> | undefined;
	if (value.env !== undefined) {
		if (value.env === null || typeof value.env !== "object" || Array.isArray(value.env)) {
			throw new Error("the Windows sandbox relay configuration carries malformed environment overrides");
		}
		parsedEnv = {};
		for (const [key, entry] of Object.entries(value.env as Record<string, unknown>)) {
			if (typeof entry !== "string") {
				throw new Error("the Windows sandbox relay configuration carries malformed environment overrides");
			}
			parsedEnv[key] = entry;
		}
	}
	return {
		workspace: value.workspace,
		network: value.network,
		readOnly: value.readOnly,
		command: value.command,
		args,
		cwd: value.cwd,
		rewrites: parsedRewrites,
		...(parsedEnv === undefined ? {} : { env: parsedEnv }),
	};
}

// Long-form design notes: docs/dev/sandbox.md
/**
 * The relay process: derive the session's profile, start the configured
 * command confined inside it, forward stdin/stdout/stderr in both directions,
 * and exit with the child's code. Reached two ways — `relay-main.ts` in a
 * checkout and the `__relay` branch of the CLI's main in a compiled build.
 */
export async function runRelay(args: readonly string[]): Promise<void> {
	const encoded = args[0];
	if (encoded === undefined) {
		process.stderr.write("the Windows sandbox relay was started without a configuration\n");
		process.exitCode = 1;
		return;
	}
	let config: RelayConfig;
	try {
		config = decodeRelayConfig(encoded);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
		return;
	}
	const profile = ensureAppContainerProfile(config.workspace, config.network, config.readOnly);
	if ("error" in profile) {
		process.stderr.write(`${profile.error}\n`);
		process.exitCode = 1;
		return;
	}
	const env = Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
	);
	// cmd.exe (the hook runner's shell) parses its own command line and needs
	// the verbatim single-layer quoting; every other program (an MCP server's
	// argv) expects the standard backslash-escaping rules.
	const isCmd = /(^|[\\/])cmd(\.exe)?$/i.test(config.command);
	const argv = [config.command, ...config.args];
	const child = spawnConfined(profile, isCmd ? confinedCommandLine(argv) : windowsArgvCommandLine(argv), {
		cwd: canonicalPathForChild(config.cwd),
		env: confinedEnvBlock(remapToolchainEnv(applyAppContainerEnv(env, config.env), config.rewrites)),
	});
	if ("error" in child) {
		process.stderr.write(`${child.error}\n`);
		process.exitCode = 1;
		return;
	}
	await new Promise<void>((resolve) => {
		child.stdout.on("data", (chunk) => {
			process.stdout.write(chunk);
		});
		child.stderr.on("data", (chunk) => {
			process.stderr.write(chunk);
		});
		process.stdin.on("data", (chunk: Buffer | string) => {
			const bytes = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk);
			child.stdin.write(bytes);
		});
		process.stdin.on("end", () => {
			child.stdin.end();
		});
		process.stdin.on("error", () => {
			// The caller closing its side of the pipe is the normal end, not a relay failure.
		});
		process.stdin.resume();
		process.once("SIGINT", () => child.kill());
		process.once("SIGTERM", () => child.kill());
		child.on("close", (code: number) => {
			child.stdin.end();
			process.exitCode = code;
			resolve();
		});
	});
}
