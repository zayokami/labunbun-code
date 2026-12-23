// The source-checkout entry for the command syscall wrapper. A compiled build
// has no file here to point at and re-enters the CLI's main with
// `__seccomp-exec` instead — see `seccompExecRuntime` in ./seccomp-exec.ts.
import { runSeccompExec } from "./seccomp-exec.ts";

await runSeccompExec(process.argv.slice(2));
