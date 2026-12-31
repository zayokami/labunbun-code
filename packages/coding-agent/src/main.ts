#!/usr/bin/env bun
// Only the constants module, the tiny pure terminal-profile table and erased
// type imports are static: `--version` and `--help` must not pay for the engine,
// the TUI bundle or any mode implementation. Everything else is imported inside
// the branch that needs it.
import { parseTerminalProfileId, TERMINAL_PROFILE_HELP } from "@labunbun/tui/terminal-profile";
import {
	AUTONOMY_LEVELS,
	type AutonomyLevel,
	CLI_NAME,
	CODING_AGENT_VERSION,
	DEFAULT_HISTORY_LIMIT,
	DEFAULT_MODE_CHOICE,
	MIGRATION_SOURCE_IDS,
	NETWORK_SANDBOX_POLICIES,
	type NetworkSandboxPolicy,
	PERMISSION_MODES,
	type PermissionMode,
	SANDBOX_MODES,
	type SandboxMode,
} from "./cli-constants.ts";
import type { RawSettingsInput } from "./settings.ts";

/**
 * Check `--permission-mode`, `--sandbox`, `--network` and `--autonomy` against
 * the lists that define them.
 *
 * Returns the typed values or a sentence naming the valid ones, so the caller
 * has one thing to do either way. Absent flags come back as `undefined`, which
 * is the whole point: the session then derives the axis from its default rather
 * than this function inventing one, so `--sandbox` alone and no flag at all
 * cannot disagree about what confined means.
 */
export function validateModeFlags(args: {
	permissionMode: string | null;
	sandbox: string | null;
	network: string | null;
	/** Optional so the callers that predate the flag — and their tests — keep working. */
	autonomy?: string | null;
}): {
	mode?: PermissionMode;
	sandbox?: SandboxMode;
	network?: NetworkSandboxPolicy;
	autonomy?: AutonomyLevel;
	error?: string;
} {
	const validModes = new Set<string>(PERMISSION_MODES);
	if (args.permissionMode && !validModes.has(args.permissionMode)) {
		return { error: `Invalid permission mode: ${args.permissionMode} (${PERMISSION_MODES.join(" | ")})` };
	}
	const validSandboxes = new Set<string>(SANDBOX_MODES);
	if (args.sandbox && !validSandboxes.has(args.sandbox)) {
		return { error: `Invalid sandbox: ${args.sandbox} (${SANDBOX_MODES.join(" | ")})` };
	}
	const validNetworks = new Set<string>(NETWORK_SANDBOX_POLICIES);
	if (args.network && !validNetworks.has(args.network)) {
		return { error: `Invalid network: ${args.network} (${NETWORK_SANDBOX_POLICIES.join(" | ")})` };
	}
	const validAutonomy = new Set<string>(AUTONOMY_LEVELS);
	if (args.autonomy && !validAutonomy.has(args.autonomy)) {
		return { error: `Invalid autonomy level: ${args.autonomy} (${AUTONOMY_LEVELS.join(" | ")})` };
	}
	// An untyped flag comes back as `undefined` and not as the `null` the
	// argument parser produced. The two behave the same under `??`, so nothing
	// downstream was reading the difference — which is exactly why the return
	// type claiming `undefined` while the value was `null` went unnoticed, and
	// why a consumer that checked `"mode" in flags` would have been told the
	// flag was there when nobody typed it.
	const validated: {
		mode?: PermissionMode;
		sandbox?: SandboxMode;
		network?: NetworkSandboxPolicy;
		autonomy?: AutonomyLevel;
	} = {
		mode: args.permissionMode ? (args.permissionMode as PermissionMode) : undefined,
		sandbox: args.sandbox ? (args.sandbox as SandboxMode) : undefined,
		network: args.network ? (args.network as NetworkSandboxPolicy) : undefined,
	};
	// Added only when typed: the mode-and-sandbox callers compare the whole
	// object, and an `autonomy: undefined` row would change every one of those
	// comparisons for a flag they did not pass.
	if (args.autonomy) validated.autonomy = args.autonomy as AutonomyLevel;
	return validated;
}

/**
 * Subcommands, recognised only as the first argument, each spelling mapped to
 * the one canonical name.
 *
 * A map rather than a set so that a second spelling of a subcommand is a second
 * entry here instead of a second condition at the dispatch site — the place a
 * third alias would be forgotten. `migrate` is the former name of `yoshi` and
 * still works, so the old scripts and the muscle memory keep running.
 */
const SUBCOMMANDS = new Map([
	["login", "login"],
	["logout", "logout"],
	["yoshi", "yoshi"],
	["migrate", "yoshi"],
	["acp", "acp"],
]);

interface CliArgs {
	subcommand: string | null;
	/**
	 * Which subscription `login`/`logout` mean: the optional word right after
	 * the subcommand. `null` is the Claude flow, which is what the bare forms
	 * have always run.
	 */
	loginProvider: "claude" | "chatgpt" | "gemini" | null;
	help: boolean;
	version: boolean;
	print: string | null;
	model: string | null;
	permissionMode: string | null;
	sandbox: string | null;
	/** `--network <policy>`: the access half of the network axis. */
	network: string | null;
	/** `--autonomy <level>`: how much of a decision the run owns. */
	autonomy: string | null;
	maxTurns: number | null;
	noSession: boolean;
	resume: string | null;
	continueLast: boolean;
	outputFormat: string | null;
	/** `--output-schema <file>`: a JSON Schema the final answer must follow. */
	outputSchema: string | null;
	/** `--output-last-message <file>` / `-o`: where the final answer is also written. */
	outputLastMessage: string | null;
	/**
	 * `--settings <json>`: a settings object for this run alone, merged over every
	 * file tier. Kept as the raw string here; `main` parses it so a malformed one
	 * is a CLI error (exit 2) rather than something a run discovers later.
	 */
	settings: string | null;
	/**
	 * `null` means "whatever the settings say". A flag rather than a value: the
	 * two spellings are `--gamepad` and `--no-gamepad`, and neither writes the
	 * setting — a flag that edited the user's file would make "try it once"
	 * impossible.
	 */
	gamepad: boolean | null;
	apply: boolean;
	force: boolean;
	allowDangerous: boolean;
	from: string | null;
	only: string | null;
	historyScope: string | null;
	historyLimit: string | null;
	/** `--terminal-type <profile>`: terminal emulation mode for the interactive TUI. */
	terminalType: string | null;
}

/** A malformed command line: main() turns it into exit code 2, never a crash. */
export class CliUsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CliUsageError";
	}
}

export function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = {
		subcommand: null,
		loginProvider: null,
		help: false,
		version: false,
		print: null,
		model: null,
		permissionMode: null,
		sandbox: null,
		network: null,
		autonomy: null,
		maxTurns: null,
		noSession: false,
		resume: null,
		continueLast: false,
		outputFormat: null,
		outputSchema: null,
		outputLastMessage: null,
		settings: null,
		gamepad: null,
		apply: false,
		force: false,
		allowDangerous: false,
		from: null,
		only: null,
		historyScope: null,
		historyLimit: null,
		terminalType: null,
	};
	// A leading bare word is a subcommand. Only the first argument is eligible,
	// so a stray word later in the line is still the error it was before. The
	// canonical name is what lands in `args`, so everything downstream reads one
	// spelling rather than testing which one the user happened to type.
	let rest = argv;
	if (argv.length > 0 && !argv[0].startsWith("-") && SUBCOMMANDS.has(argv[0])) {
		args.subcommand = SUBCOMMANDS.get(argv[0]) ?? null;
		rest = argv.slice(1);
	}
	// A provider word directly after login/logout picks the subscription. It is
	// consumed here, before the flag loop, which would otherwise reject it as an
	// unknown argument; only the two subscription subcommands take it, so a bare
	// word anywhere else stays the error it always was.
	if (
		(args.subcommand === "login" || args.subcommand === "logout") &&
		(rest[0] === "claude" || rest[0] === "chatgpt" || rest[0] === "gemini")
	) {
		args.loginProvider = rest[0];
		rest = rest.slice(1);
	}
	const takeValue = (flag: string): string => {
		const value = rest[++i];
		if (value === undefined || (value.startsWith("-") && value.length > 1)) {
			throw new CliUsageError(`${flag} requires a value`);
		}
		return value;
	};
	let i = 0;
	for (; i < rest.length; i++) {
		const arg = rest[i];
		switch (arg) {
			case "--help":
			case "-h":
				args.help = true;
				break;
			case "--version":
			case "-v":
				args.version = true;
				break;
			case "--print":
			case "-p":
				args.print = takeValue(arg);
				break;
			case "--model":
				args.model = takeValue(arg);
				break;
			case "--permission-mode":
				args.permissionMode = takeValue(arg);
				break;
			case "--sandbox":
				args.sandbox = takeValue(arg);
				break;
			case "--network":
				args.network = takeValue(arg);
				break;
			case "--autonomy":
				args.autonomy = takeValue(arg);
				break;
			case "--terminal-type":
				args.terminalType = takeValue(arg);
				break;
			case "--max-turns": {
				// `Number(x) || null` turned every typo into "unbounded", which is
				// the one value a user naming a cap cannot have meant. A missing
				// value is the same error, not the default.
				const raw = rest[++i];
				const value = raw === undefined ? Number.NaN : Number(raw);
				if (!Number.isInteger(value) || value < 1) {
					throw new CliUsageError(`Invalid --max-turns value: ${raw ?? "(missing)"} (expected a positive integer)`);
				}
				args.maxTurns = value;
				break;
			}
			case "--no-session":
				args.noSession = true;
				break;
			case "--resume":
				args.resume = takeValue(arg);
				break;
			case "--continue":
			case "-c":
				args.continueLast = true;
				break;
			case "--output-format":
				args.outputFormat = takeValue(arg);
				break;
			case "--output-schema":
				// Empty string rather than null when the value is missing, so a
				// bare flag is a visible error rather than "flag not given".
				args.outputSchema = rest[++i] ?? "";
				break;
			case "--output-last-message":
			case "-o":
				args.outputLastMessage = rest[++i] ?? "";
				break;
			case "--settings":
				// Empty string rather than null when the value is missing, so a
				// bare `--settings` is a visible error instead of "flag not given"
				// — the same distinction `-p` draws for its prompt.
				args.settings = rest[++i] ?? "";
				break;
			case "--gamepad":
				args.gamepad = true;
				break;
			case "--no-gamepad":
				args.gamepad = false;
				break;
			case "--apply":
				args.apply = true;
				break;
			case "--force":
				args.force = true;
				break;
			case "--allow-dangerous":
				args.allowDangerous = true;
				break;
			case "--from":
				args.from = takeValue(arg);
				break;
			case "--yoshi":
			case "--migrate":
				// Alias for the subcommand, handled here so it too runs before the
				// API-key check — importing a configuration is what someone does
				// when they have no working configuration yet. `--migrate` is the
				// spelling this command had before it was renamed.
				args.subcommand = "yoshi";
				break;
			case "--acp":
				// Alias for the subcommand, the way `--yoshi` is one: an editor's
				// launch command is a single argv template, and a leading bare word
				// is the one thing some of them cannot write.
				args.subcommand = "acp";
				break;
			case "--only":
				args.only = takeValue(arg);
				break;
			case "--history-scope":
				args.historyScope = takeValue(arg);
				break;
			case "--history-limit":
				args.historyLimit = takeValue(arg);
				break;
			default:
				throw new CliUsageError(`Unknown argument: ${arg} (see --help)`);
		}
	}
	return args;
}

function printHelp(): void {
	console.log(`${CLI_NAME} — a coding agent for your terminal

Usage:
  labunbun                     Interactive REPL
  labunbun -p "<prompt>"       Headless: run one prompt and print the result
  cat prompt.md | labunbun     Headless: read the prompt from stdin
  labunbun acp                 Serve the Agent Client Protocol on stdio (for editors)
  labunbun login [claude|chatgpt|gemini]  Sign in to a subscription (a browser opens)
  labunbun logout [claude|chatgpt|gemini] Sign out of a subscription
  labunbun yoshi               Import settings from another agent tool
  labunbun --version           Show version

Options:
  -p, --print <prompt>         Run headless mode
      --model <provider/id>    Model to use (default openai/gpt-6.3-astra)
      --permission-mode <m>    ${PERMISSION_MODES.join(" | ")}  (default ${DEFAULT_MODE_CHOICE.mode})
      --sandbox <s>            ${SANDBOX_MODES.join(" | ")}
                               The other axis: what a run may touch at all.
      --network <n>            ${NETWORK_SANDBOX_POLICIES.join(" | ")}
                               The other axis: what a run may reach. Sets the
                               access; the domain rules stay in settings.
      --autonomy <a>           ${AUTONOMY_LEVELS.join(" | ")}
                               What the agent decides on its own. This does not
                               change any permission, sandbox or deny rule.
      --max-turns <n>          Cap agent turns in headless mode
      --no-session             Don't persist this session to disk (headless mode only)
      --resume <id>            Resume a saved session
  -c, --continue               Continue the most recent session
      --output-format <f>      Headless output: text | json | stream-json
      --output-schema <file>   JSON Schema the final answer must follow
  -o, --output-last-message <file>
                               Also write the final answer to a file
      --acp                    Same as the \`acp\` subcommand
      --settings <json>        Settings for this run as a JSON object (wins over files)
      --gamepad                Read a DualShock 4 this run (or --no-gamepad)
      --terminal-type <p>      Terminal emulation: ${TERMINAL_PROFILE_HELP}
  -h, --help                   Show this help

Examples:
  labunbun "explain this repository"
  labunbun --model openai/gpt-6.3-astra "add a health check endpoint"
  labunbun -p "fix the failing test" --output-format json
  labunbun -c                  Resume the most recent session

yoshi options:
      --from <sources>         ${MIGRATION_SOURCE_IDS.join(" | ")} | all (default all)
      --only <categories>      settings | assets | history | all (default all)
      --history-scope <s>      cwd | all | none (default cwd)
      --history-limit <n>      Sessions to import per source (default ${DEFAULT_HISTORY_LIMIT}, 0 for none)
      --apply                  Write the changes (default is a dry run)
      --force                  Overwrite values and files that already exist
      --allow-dangerous        Carry never-ask modes and disabled sandboxes verbatim
                               instead of downgrading them for safety

  Both \`yoshi\` and \`--yoshi\` run this; \`migrate\` and \`--migrate\` are the
  spellings this command had before it was renamed, and still work.`);
}

/**
 * Read a piped stdin as the prompt.
 *
 * Only called when stdin is not a terminal and `-p` named no prompt:
 * `cat task.md | labunbun` is how a script hands over a prompt longer than an
 * argv entry can comfortably hold, and a terminal keeps the REPL. The caller
 * decides what an empty read means; this function only collects bytes.
 */
const MAX_STDIN_BYTES = 8_000_000;

async function readStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of process.stdin) {
		const buffer = Buffer.from(chunk);
		total += buffer.byteLength;
		if (total > MAX_STDIN_BYTES) {
			throw new CliUsageError(`Standard input is larger than ${MAX_STDIN_BYTES} bytes`);
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * What a piped stdin contributes to a prompt. Whitespace-only input is no
 * prompt, so a closed empty pipe falls through to the interactive path rather
 * than sending the model a blank message. Exported for the test that pins the
 * rule without opening a pipe.
 */
export function promptFromStdin(text: string): string | null {
	const trimmed = text.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * `home` is the directory the run reads and writes user-owned state under. The
 * process entry point has no reason to want one, and takes the default; it is
 * here because `argv` is already injectable and a caller that supplies it is
 * running the CLI in-process, where "which home" is otherwise only answerable by
 * mutating `process.env` — which resolves differently depending on the platform
 * the code happens to be running on.
 */
export interface MainOptions {
	home?: string;
}

export async function main(argv: string[] = process.argv.slice(2), options: MainOptions = {}): Promise<number> {
	// The Linux loopback bridge re-enters this same executable with `__bridge`
	// when it was built rather than run from a checkout — on disk there is no
	// script to point at, so the binary is the script. It runs before
	// `parseArgs`, which would read the arguments as a broken subcommand, and
	// it never returns: `runBridge` serves until the namespace around it is
	// torn down, and a returned `main` would `process.exit` on a live bridge.
	// The import is dynamic so an ordinary start-up pays nothing for it.
	if (argv[0] === "__bridge") {
		const { runBridge } = await import("@labunbun/tools");
		await runBridge(argv.slice(1));
		return 0;
	}
	// The command syscall wrapper uses the same re-entry. It runs after the
	// Linux bridge is up, stacks the stricter AF_UNIX-refusing filter on the
	// command, and execs it; `runSeccompExec` only returns by exiting when exec
	// fails.
	if (argv[0] === "__seccomp-exec") {
		const { runSeccompExec } = await import("@labunbun/tools");
		await runSeccompExec(argv.slice(1));
		return 0;
	}
	// The Windows container relay uses the same re-entry: a confined MCP stdio
	// server or hook command is spawned through this executable when there is no
	// script to point at, exactly as `relayRuntime` describes.
	if (argv[0] === "__relay") {
		const { runRelay } = await import("@labunbun/tools");
		await runRelay(argv.slice(1));
		return 0;
	}
	// The one-time elevated Windows sandbox provisioning pass. Run in an
	// elevated console; it grants the sandbox capability stat/traverse on the
	// directories an AppContainer child cannot get any other way.
	if (argv[0] === "__sandbox-provision") {
		const { provisionWindowsSandboxAccess } = await import("@labunbun/tools");
		const result = provisionWindowsSandboxAccess();
		if (result.error !== undefined) {
			console.error(result.error);
			return 1;
		}
		console.log(`sandbox capability: ${result.capabilitySid ?? "(unavailable)"}`);
		let failed = false;
		for (const entry of result.entries) {
			if (entry.error !== undefined) {
				failed = true;
				console.log(`  failed   ${entry.path}: ${entry.error}`);
			} else {
				console.log(`  ${entry.changed ? "granted " : "present "} ${entry.path}`);
			}
		}
		if (failed) {
			console.error("Run this command from an elevated console (Administrator).");
			return 1;
		}
		return 0;
	}
	let args: CliArgs;
	try {
		args = parseArgs(argv);
	} catch (error) {
		if (error instanceof CliUsageError) {
			console.error(error.message);
			return 2;
		}
		throw error;
	}

	if (args.version) {
		console.log(`${CLI_NAME} ${CODING_AGENT_VERSION}`);
		return 0;
	}
	if (args.help) {
		printHelp();
		return 0;
	}

	// One install for every mode but ACP: on a Windows console a single write
	// past the buffer budget strands the viewport where it was, and this process
	// is about to emit whole-transcript reprints. See `conpty.ts` in the tui
	// package; the subpath import is that file alone, so this step does not load
	// the barrel and the ink/react tree behind it.
	//
	// ACP is excluded. That stdout carries newline-delimited JSON-RPC and
	// nothing else, and the transform below is written for a console's viewport,
	// not for a frame stream: it inspects its argument with
	// `data.lastIndexOf("\n")`, which over the `Uint8Array` that
	// `Writable.toWeb` hands it is `-1` — so it falls through to cutting every
	// 8 KiB raw. That is byte-preserving over a pipe (measured), and it is an
	// accident of type coercion either way; the ACP path never imports it.
	if (
		args.subcommand === null &&
		args.print === null &&
		process.stdin.isTTY === true &&
		process.stdout.isTTY === true
	) {
		const { chunkWritesForConPTY, isConPTYHost } = await import("@labunbun/tui/conpty");
		if (isConPTYHost()) chunkWritesForConPTY(process.stdout);
	}

	// Subcommands run before model resolution and the API-key check: importing a
	// configuration is exactly what someone does when they have no working
	// configuration yet, so it must not require one.
	if (args.subcommand === "yoshi") {
		const { runMigration } = await import("./migrate.ts");
		const result = runMigration({
			from: args.from ?? undefined,
			apply: args.apply,
			force: args.force,
			allowDangerous: args.allowDangerous,
			only: args.only ?? undefined,
			historyScope: args.historyScope ?? undefined,
			historyLimit: args.historyLimit ?? undefined,
			home: options.home,
		});
		if (result.error) {
			console.error(result.error);
			return 2;
		}
		console.log(result.report);
		return result.applied && result.applied.failed.length > 0 ? 1 : 0;
	}

	// The subscription subcommands run here for the same reason: signing in is
	// how someone gets a working setup, so it cannot require one first. The
	// provider word — absent, or `claude` — selects the Claude flow the bare
	// forms have always run; `gemini` selects the Gemini one.
	if (args.subcommand === "login") {
		if (args.loginProvider === "chatgpt") {
			const { runChatGptLoginCli } = await import("./chatgpt-login.ts");
			return runChatGptLoginCli({ home: options.home });
		}
		if (args.loginProvider === "gemini") {
			const { runGeminiLoginCli } = await import("./gemini-login.ts");
			return runGeminiLoginCli({ home: options.home });
		}
		const { runClaudeLoginCli } = await import("./claude-login.ts");
		return runClaudeLoginCli({ home: options.home });
	}
	if (args.subcommand === "logout") {
		if (args.loginProvider === "chatgpt") {
			const { runChatGptLogoutCli } = await import("./chatgpt-login.ts");
			return runChatGptLogoutCli({ home: options.home });
		}
		if (args.loginProvider === "gemini") {
			const { runGeminiLogoutCli } = await import("./gemini-login.ts");
			return runGeminiLogoutCli({ home: options.home });
		}
		const { runClaudeLogoutCli } = await import("./claude-login.ts");
		return runClaudeLogoutCli({ home: options.home });
	}

	// yoshi's own flags without the subcommand word used to parse and then be
	// dropped: `labunbun --apply` started a plain REPL having done nothing the
	// user asked. Only the word selects the subcommand, so the error names it.
	const yoshiOnlyFlags: Array<[keyof CliArgs, string]> = [
		["apply", "--apply"],
		["force", "--force"],
		["allowDangerous", "--allow-dangerous"],
		["from", "--from"],
		["only", "--only"],
		["historyScope", "--history-scope"],
		["historyLimit", "--history-limit"],
	];
	const strayYoshiFlags = yoshiOnlyFlags
		.filter(([key]) => args[key] !== null && args[key] !== false)
		.map(([, flag]) => flag);
	if (strayYoshiFlags.length > 0) {
		console.error(`${strayYoshiFlags.join(", ")} only applies to the \`yoshi\` subcommand (see --help)`);
		return 2;
	}

	// `--settings` is parsed here, where a malformed value is a CLI error like any
	// unknown flag: downstream reads a plain object, never a string it might have
	// to defend against.
	let flagSettings: RawSettingsInput | undefined;
	if (args.settings !== null) {
		if (!args.settings.trim()) {
			console.error("--settings requires a JSON object");
			return 2;
		}
		try {
			const parsed: unknown = JSON.parse(args.settings);
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				throw new Error("must be a JSON object");
			}
			flagSettings = parsed as RawSettingsInput;
		} catch (error) {
			console.error(`Invalid --settings: ${error instanceof Error ? error.message : String(error)}`);
			return 2;
		}
	}

	// Both axes, validated once, before either path branches. This used to live
	// inside the `-p` branch only, so the interactive path reached the session
	// with `permissionMode: args.permissionMode as never` — a cast, no check. A
	// typo in `--permission-mode` exited 2 when there was a prompt and was
	// silently dropped to the default when there wasn't, which is the worse half
	// being the one nobody runs.
	const flags = validateModeFlags(args);
	if (flags.error !== undefined) {
		console.error(flags.error);
		return 2;
	}
	// `--autonomy` is a prompt posture rather than a permission axis, so it
	// reaches the session through the flag settings tier like `--settings` does.
	// Applying it here, after the flag is validated, means all three hosts read
	// one merged value and none of them has to know the flag exists. A value
	// typed in `--settings` is overlaid by the flag, which is the order the flag
	// tier promises.
	if (flags.autonomy) {
		flagSettings = { ...(flagSettings ?? {}), autonomy: flags.autonomy };
	}

	// The ACP server: an editor starts this and speaks JSON-RPC over stdio until
	// it closes the pipe. Before the `-p` branch because the two are different
	// modes of the same binary, and after `--settings` and both axis flags because
	// it reads them the same way the other two modes do.
	if (args.subcommand === "acp") {
		// Flags this mode has no use for, rejected rather than parsed and dropped —
		// the failure class the yoshi flags taught this file twice. `-p` and
		// `--resume` name a different mode's behavior, `--no-session` its opposite,
		// and `--output-format` and `--gamepad` are the REPL's and a one-shot run's.
		const conflicting: Array<[keyof CliArgs, string]> = [
			["print", "-p"],
			["resume", "--resume"],
			["continueLast", "-c"],
			["noSession", "--no-session"],
			["outputFormat", "--output-format"],
			["outputSchema", "--output-schema"],
			["outputLastMessage", "--output-last-message"],
			["gamepad", "--gamepad/--no-gamepad"],
		];
		const stray = conflicting.filter(([key]) => args[key] !== null && args[key] !== false).map(([, flag]) => flag);
		if (stray.length > 0) {
			console.error(`${stray.join(", ")} cannot be combined with \`acp\` (see --help)`);
			return 2;
		}
		const { runAcp } = await import("./acp.ts");
		return runAcp({
			modelRef: args.model ?? undefined,
			permissionMode: flags.mode,
			sandbox: flags.sandbox,
			network: flags.network,
			maxTurns: args.maxTurns ?? undefined,
			flagSettings,
			home: options.home,
		});
	}

	// A piped stdin with no `-p` is the prompt. Only a non-TTY stdin qualifies:
	// an interactive terminal keeps the REPL, and a subcommand owns its own
	// input. Whitespace-only input is not a prompt and falls through, the same
	// way an empty `-p` is refused below.
	let printPrompt = args.print;
	if (printPrompt === null && args.subcommand === null && process.stdin.isTTY !== true) {
		try {
			printPrompt = promptFromStdin(await readStdinText());
		} catch (error) {
			console.error(
				error instanceof CliUsageError
					? error.message
					: `Could not read stdin: ${error instanceof Error ? error.message : String(error)}`,
			);
			return 2;
		}
	}

	if (printPrompt !== null) {
		if (!printPrompt.trim()) {
			console.error("-p requires a prompt string");
			return 2;
		}
		const validFormats = new Set(["text", "json", "stream-json"]);
		if (args.outputFormat && !validFormats.has(args.outputFormat)) {
			console.error(`Invalid output format: ${args.outputFormat} (text | json | stream-json)`);
			return 2;
		}
		if (args.outputSchema === "") {
			console.error("--output-schema requires a file path");
			return 2;
		}
		if (args.outputLastMessage === "") {
			console.error("--output-last-message requires a file path");
			return 2;
		}
		// `--no-session` writes nothing and a resume target reads what a previous
		// run wrote: honored together, one of them would be silently ignored —
		// the failure class the acp conflict list above exists to prevent.
		const sessionFlags = (
			[
				["resume", "--resume"],
				["continueLast", "-c"],
			] as const
		)
			.filter(([key]) => args[key] !== null && args[key] !== false)
			.map(([, flag]) => flag);
		if (args.noSession && sessionFlags.length > 0) {
			console.error(`--no-session cannot be combined with ${sessionFlags.join(", ")} (see --help)`);
			return 2;
		}
		const { runHeadless } = await import("./headless.ts");
		return runHeadless({
			prompt: printPrompt,
			modelRef: args.model ?? undefined,
			permissionMode: flags.mode,
			sandbox: flags.sandbox,
			network: flags.network,
			maxTurns: args.maxTurns ?? undefined,
			noSession: args.noSession,
			resumeSessionId: args.resume ?? undefined,
			continueLast: args.continueLast,
			outputFormat: (args.outputFormat as never) ?? undefined,
			outputSchemaPath: args.outputSchema ?? undefined,
			outputLastMessagePath: args.outputLastMessage ?? undefined,
			flagSettings,
			home: options.home,
		});
	}

	// README's flag table has said "headless mode only" since both paths existed,
	// but the interactive path accepted the flag and no code read it — the same
	// silent drop the yoshi flags had. Reject it where it cannot mean anything.
	if (args.noSession) {
		console.error("--no-session works in headless mode only; interactive sessions always persist");
		return 2;
	}
	// The same class, for the two flags added with the headless automation
	// surface: an interactive run has no single final answer to shape or write.
	if (args.outputSchema !== null) {
		console.error("--output-schema works in headless mode only; it shapes a one-shot run's answer");
		return 2;
	}
	if (args.outputLastMessage !== null) {
		console.error("--output-last-message works in headless mode only; a one-shot run has one final answer");
		return 2;
	}
	// These flags were parsed and then never read on this path: the REPL renders
	// its own way and a user watching it is the one stopping the run.
	if (args.terminalType !== null && parseTerminalProfileId(args.terminalType) === undefined) {
		console.error(`Invalid terminal type: ${args.terminalType} (${TERMINAL_PROFILE_HELP})`);
		return 2;
	}
	if (args.outputFormat !== null) {
		console.error("--output-format works in headless mode only; the REPL has its own rendering");
		return 2;
	}
	if (args.maxTurns !== null) {
		console.error("--max-turns works in headless mode only; an interactive run ends when you stop it");
		return 2;
	}

	// Ink needs raw mode, which needs a terminal on stdin. Without one the first
	// frame is drawn and then the renderer throws, so a launcher that does not
	// give the process a console shows the interface for a moment and closes —
	// read as "it flashed and disappeared" rather than as "this mode needs a
	// terminal". Say so before mounting anything; `-p` is the door for the rest.
	if (process.stdin.isTTY !== true) {
		console.error(
			`${CLI_NAME}'s interactive mode needs a terminal.\n` +
				`Use \`${CLI_NAME} -p "<prompt>"\` for a one-shot run, or \`${CLI_NAME} --help\` for the full list.`,
		);
		return 2;
	}

	// No startup line here. It used to print `<name> <version> — starting
	// interactive mode…` and then hand over, but a scrollback line saying the
	// thing the welcome panel is about to say in full is noise above the first
	// frame, and it is the one line Ink cannot take back. The greeting owns the
	// first screen now (packages/tui/src/components/WelcomeBanner.tsx).
	const { runInteractive } = await import("./interactive.ts");
	return runInteractive({
		modelRef: args.model ?? undefined,
		permissionMode: flags.mode,
		sandbox: flags.sandbox,
		network: flags.network,
		resumeSessionId: args.resume ?? undefined,
		continueLast: args.continueLast,
		gamepad: args.gamepad ?? undefined,
		terminalType: args.terminalType ?? undefined,
		flagSettings,
		home: options.home,
	});
}

if (import.meta.main) {
	let code = 1;
	try {
		code = await main();
	} catch (error) {
		console.error(`Fatal: ${error instanceof Error ? error.message : String(error)}`);
	}
	// Let stdout flush naturally rather than calling process.exit, which can
	// truncate a piped JSON result on Windows.
	process.exitCode = code;
}
