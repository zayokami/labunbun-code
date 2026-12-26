/**
 * React binding for the resolved terminal profile.
 *
 * Components read capabilities through this context rather than `process.env`:
 * the app resolves once at startup, tests can mount under any profile, and a
 * provider at the root covers every descendant without threading a prop
 * through the whole tree.
 */

import { createContext, useContext } from "react";
import { DEFAULT_TERMINAL_CAPABILITIES, type TerminalCapabilities } from "./terminal-profile.ts";

export const TerminalCapabilitiesContext = createContext<TerminalCapabilities>(DEFAULT_TERMINAL_CAPABILITIES);

export function useTerminalCapabilities(): TerminalCapabilities {
	return useContext(TerminalCapabilitiesContext);
}
