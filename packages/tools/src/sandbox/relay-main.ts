// The source-checkout entry for the Windows sandbox relay. A compiled build
// has no file here to point at and re-enters the CLI's main with `__relay`
// instead — see `relayRuntime` in ./relay.ts, which is the one place both
// shapes are told apart.
import { runRelay } from "./relay.ts";

await runRelay(process.argv.slice(2));
