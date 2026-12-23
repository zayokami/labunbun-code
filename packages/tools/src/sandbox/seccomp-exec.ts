// The exec helper that puts a confined command behind its own syscall filter.
// The bwrap `--seccomp` descriptor covers the whole namespace — the wrapper
// script and the loopback bridge included — so the filter loaded there has to
// allow AF_UNIX for the bridge's host socket. This helper runs after the bridge
// is up: it stacks the stricter command filter (io_uring, AF_VSOCK, and the two
// AF_UNIX entry points) on the calling process and execs the real command, so
// the command and everything it starts inherit it while the bridge keeps its
// socket. It is also how `confineSpawn` gets the filter without owning an fd:
// the spawn spec names this executable as the program.
// Long-form design notes: docs/dev/sandbox.md
import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { seccompCommandFilter, seccompFilter } from "./seccomp.ts";

// Linux prctl(2) options used to install a filter without libseccomp.
const PR_SET_SECCOMP = 22;
const PR_SET_NO_NEW_PRIVS = 38;
const SECCOMP_MODE_FILTER = 2;

/**
 * The argv prefix that runs this helper. Two shapes, the same rule as the
 * bridge: a source checkout runs the script beside this module, and a compiled
 * binary re-enters the CLI's main with `__seccomp-exec` because no script
 * exists on disk.
 */
export function seccompExecRuntime(exists: (path: string) => boolean = existsSync): string[] {
	const script = join(import.meta.dir, "seccomp-exec-main.ts");
	return exists(script) ? [process.execPath, script] : [process.execPath, "__seccomp-exec"];
}

/**
 * Which filter the helper installs: `base` is the io_uring + AF_VSOCK filter
 * (network enabled, where local sockets are legitimate); `strict` is the
 * command filter that also refuses AF_UNIX (a restricted network axis).
 */
export type SeccompExecMode = "base" | "strict";

/** The argv prefix for one helper mode, ending with the `--` that separates the command. */
export function seccompExecArgv(mode: SeccompExecMode, exists: (path: string) => boolean = existsSync): string[] {
	const runtime = seccompExecRuntime(exists);
	return mode === "base" ? [...runtime, "--base", "--"] : [...runtime, "--"];
}

/** `command`, wrapped so the helper installs the chosen filter before exec. */
export function wrapWithSeccompExec(command: readonly string[], mode: SeccompExecMode = "strict"): string[] {
	return [...seccompExecArgv(mode), ...command];
}

let libcCache: ReturnType<typeof loadLibcRaw> | null | undefined;

function loadLibcRaw() {
	if (process.platform !== "linux") return null;
	try {
		return dlopen("libc.so.6", {
			// int prctl(int option, unsigned long arg2, ...) — variadic C, so the
			// last three slots are declared as pointer-width values.
			prctl: {
				args: [FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
			// int execvp(const char *file, char *const argv[])
			execvp: {
				args: [FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
		});
	} catch {
		return null;
	}
}

function libc(): ReturnType<typeof loadLibcRaw> | null {
	if (libcCache === undefined) libcCache = loadLibcRaw();
	return libcCache;
}

/**
 * Install `program` on the current process with prctl. Returns null on
 * success, or a sentence naming what failed. `no_new_privs` is required
 * before an unprivileged process may install a seccomp filter.
 */
export function installSeccompFilter(program: Uint8Array): string | null {
	const lib = libc();
	if (lib === null) return "libc.so.6 is not loadable";
	if (program.byteLength === 0 || program.byteLength % 8 !== 0) {
		return `the syscall filter has an invalid length (${program.byteLength})`;
	}
	if (lib.symbols.prctl(PR_SET_NO_NEW_PRIVS, 1, null, null, null) !== 0) {
		return "prctl(PR_SET_NO_NEW_PRIVS) failed";
	}
	// struct sock_fprog { unsigned short len; struct sock_filter *filter; } —
	// 2-byte length, 6 bytes padding, then the 8-byte pointer on 64-bit.
	const fprog = new Uint8Array(16);
	const view = new DataView(fprog.buffer);
	view.setUint16(0, program.byteLength / 8, true);
	view.setBigUint64(8, BigInt(Number(ptr(program))), true);
	if (lib.symbols.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ptr(fprog), null, null) !== 0) {
		return "prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER) failed";
	}
	return null;
}

/** Replace this process with `argv`, or stop with a message when exec fails. */
function execCommand(argv: readonly string[]): never {
	const lib = libc();
	if (lib === null || argv.length === 0 || argv[0] === "") {
		process.stderr.write("labunbun: the command syscall wrapper could not start the command\n");
		process.exit(127);
	}
	// One buffer for every C string, plus a pointer table into it: execvp reads
	// both until the call succeeds, so both stay referenced as locals.
	const encoded = argv.map((arg) => `${arg}\0`);
	const buffer = Buffer.from(encoded.join(""), "utf8");
	const table = new Uint8Array((argv.length + 1) * 8);
	const tableView = new DataView(table.buffer);
	const base = Number(ptr(buffer));
	let offset = 0;
	for (let index = 0; index < encoded.length; index++) {
		tableView.setBigUint64(index * 8, BigInt(base + offset), true);
		offset += Buffer.byteLength(encoded[index] as string, "utf8");
	}
	tableView.setBigUint64(argv.length * 8, 0n, true);
	lib.symbols.execvp(ptr(buffer), ptr(table));
	process.stderr.write(`labunbun: execvp(${JSON.stringify(argv[0])}) failed\n`);
	process.exit(127);
}

/**
 * Entry point of the helper: install the chosen filter (`--base` before `--`
 * selects the base filter without the AF_UNIX refusal; otherwise the strict
 * command filter), then replace the process with the command. The `--`
 * separates the helper's own argv from the command's.
 */
export async function runSeccompExec(args: readonly string[]): Promise<void> {
	const base = args[0] === "--base";
	const rest = base ? args.slice(1) : args;
	const command = rest[0] === "--" ? rest.slice(1) : rest;
	if (command.length === 0) {
		process.stderr.write("labunbun: the command syscall wrapper received no command\n");
		process.exit(127);
	}
	if (process.platform === "linux") {
		const program = base ? seccompFilter(process.arch) : seccompCommandFilter(process.arch);
		if (program !== undefined) {
			const error = installSeccompFilter(program);
			if (error !== null) {
				process.stderr.write(`labunbun: could not install the command syscall filter: ${error}\n`);
				process.exit(126);
			}
		}
	}
	execCommand(command);
}
