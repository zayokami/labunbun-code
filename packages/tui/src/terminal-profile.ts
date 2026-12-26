/**
 * The terminal emulation profiles the TUI can run under.
 *
 * The app talks to the terminal through Ink, Chalk, and a handful of direct
 * writes. Most terminals today implement an xterm superset and answer every
 * optional protocol query; older or emulated terminals (VT100+, VT220,
 * X11R6-era xterm) implement only a subset. Sniffing individual escape
 * sequences at every call site would spread that knowledge across the tree, so
 * this module resolves one capability description from `TERM` (with an
 * explicit override) and every output/input path reads it from there.
 *
 * The table is deliberately conservative. A capability is true only when the
 * classic terminal entry or the common implementation is known to support it;
 * guessing true on a legacy terminal sends bytes that turn into visible
 * garbage, while guessing false only loses an optional nicety.
 */

/** Profile ids accepted on the command line, in `LABUNBUN_TERM`, and in tests. */
export const TERMINAL_PROFILE_IDS = ["auto", "vt100+", "vt220", "xterm-r6", "xterm"] as const;

export type TerminalProfileId = (typeof TERMINAL_PROFILE_IDS)[number];

/** How many colours the terminal understands. */
export type TerminalColorDepth = "none" | "ansi8" | "ansi16" | "ansi256" | "truecolor";

/** How the terminal takes over the screen for a full-screen view. */
export type TerminalAlternateScreen = "none" | "dec47" | "dec1049";

/** How a notification is delivered, if at all. `auto` keeps the current heuristic. */
export type TerminalNotificationMode = "auto" | "none" | "bel" | "osc9";

/** The keyboard-letter part of a legacy terminal's keypad/cursor mode. */
export type TerminalKeypadMode = "ansi" | "vt100" | "vt220" | "xterm-r6";

export interface TerminalCapabilities {
	/** The resolved profile. `auto` means "keep the modern Ink/Chalk defaults". */
	id: TerminalProfileId;
	/** Short label for `/doctor` and startup diagnostics. */
	label: string;
	/** The `TERM` (or explicit override) value that selected this profile, when one did. */
	term: string | undefined;
	/** Where the profile came from: explicit flag/env or `TERM`. */
	source: "flag" | "env" | "term" | "default";
	color: TerminalColorDepth;
	bold: boolean;
	dim: boolean;
	italic: boolean;
	underline: boolean;
	blink: boolean;
	inverse: boolean;
	strikethrough: boolean;
	alternateScreen: TerminalAlternateScreen;
	cursorHide: boolean;
	synchronizedOutput: boolean;
	bracketedPaste: boolean;
	kittyKeyboard: boolean;
	windowTitle: boolean;
	notifications: TerminalNotificationMode;
	hyperlinks: boolean;
	clipboard: boolean;
	/** Whether sending terminal queries (DA1, OSC 11, kitty) is allowed. */
	queries: boolean;
	/** Decorative UI symbols may use Unicode box drawing / braille / emoji-like glyphs. */
	unicodeGlyphs: boolean;
	keypad: TerminalKeypadMode;
}

const MODERN: Omit<TerminalCapabilities, "term" | "source"> = {
	id: "auto",
	label: "auto (modern terminal)",
	color: "truecolor",
	bold: true,
	dim: true,
	italic: true,
	underline: true,
	blink: true,
	inverse: true,
	strikethrough: true,
	alternateScreen: "dec1049",
	cursorHide: true,
	synchronizedOutput: true,
	bracketedPaste: true,
	kittyKeyboard: true,
	windowTitle: true,
	notifications: "auto",
	hyperlinks: true,
	clipboard: true,
	queries: true,
	unicodeGlyphs: true,
	keypad: "ansi",
};

/** The modern default capabilities, used by tests and standalone components. */
export const DEFAULT_TERMINAL_CAPABILITIES: TerminalCapabilities = { ...MODERN, term: undefined, source: "default" };

const VT100_PLUS: Omit<TerminalCapabilities, "term" | "source"> = {
	id: "vt100+",
	label: "VT100+",
	color: "none",
	bold: true,
	dim: false,
	italic: false,
	underline: true,
	blink: false,
	inverse: true,
	strikethrough: false,
	alternateScreen: "none",
	cursorHide: false,
	synchronizedOutput: false,
	bracketedPaste: false,
	kittyKeyboard: false,
	windowTitle: false,
	notifications: "bel",
	hyperlinks: false,
	clipboard: false,
	queries: false,
	unicodeGlyphs: false,
	keypad: "vt100",
};

const VT220: Omit<TerminalCapabilities, "term" | "source"> = {
	id: "vt220",
	label: "VT220",
	color: "none",
	bold: true,
	dim: false,
	italic: false,
	underline: true,
	blink: true,
	inverse: true,
	strikethrough: false,
	alternateScreen: "none",
	cursorHide: true,
	synchronizedOutput: false,
	bracketedPaste: false,
	kittyKeyboard: false,
	windowTitle: false,
	notifications: "bel",
	hyperlinks: false,
	clipboard: false,
	queries: false,
	unicodeGlyphs: false,
	keypad: "vt220",
};

const XTERM_R6: Omit<TerminalCapabilities, "term" | "source"> = {
	id: "xterm-r6",
	label: "xterm (X11R6)",
	color: "ansi8",
	bold: true,
	dim: false,
	italic: false,
	underline: true,
	blink: false,
	inverse: true,
	strikethrough: false,
	alternateScreen: "dec47",
	cursorHide: true,
	synchronizedOutput: false,
	bracketedPaste: false,
	kittyKeyboard: false,
	windowTitle: false,
	notifications: "bel",
	hyperlinks: false,
	clipboard: false,
	queries: false,
	unicodeGlyphs: false,
	keypad: "xterm-r6",
};

const XTERM: Omit<TerminalCapabilities, "term" | "source"> = {
	id: "xterm",
	label: "xterm",
	color: "ansi16",
	bold: true,
	dim: false,
	italic: false,
	underline: true,
	blink: true,
	inverse: true,
	strikethrough: false,
	alternateScreen: "dec1049",
	cursorHide: true,
	synchronizedOutput: false,
	bracketedPaste: true,
	kittyKeyboard: false,
	windowTitle: true,
	notifications: "bel",
	hyperlinks: false,
	clipboard: false,
	queries: true,
	unicodeGlyphs: true,
	keypad: "xterm-r6",
};

const PROFILES: Record<Exclude<TerminalProfileId, "auto">, Omit<TerminalCapabilities, "term" | "source">> = {
	"vt100+": VT100_PLUS,
	vt220: VT220,
	"xterm-r6": XTERM_R6,
	xterm: XTERM,
};

/** Parse a profile id from a flag, env var, or `TERM`. Returns undefined for unknown names. */
export function parseTerminalProfileId(value: string | undefined | null): TerminalProfileId | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "auto" || normalized === "modern") return "auto";
	if (normalized === "vt100+" || normalized === "vt100plus" || normalized === "vt100-plus" || normalized === "vt100") {
		return "vt100+";
	}
	if (normalized === "vt220" || normalized === "vt200" || normalized.startsWith("vt220-") || normalized === "vt200-w") {
		return "vt220";
	}
	if (normalized === "xterm-r6" || normalized === "xterm-old") return "xterm-r6";
	if (normalized === "xterm" || normalized === "xterm-color") return "xterm";
	return undefined;
}

/**
 * Resolve the effective profile. Precedence: explicit flag override, then
 * `LABUNBUN_TERM`, then the terminal's `TERM`. Unknown or modern values resolve
 * to `auto`, which keeps the existing xterm/kitty behaviour.
 */
export function resolveTerminalCapabilities(
	options: { override?: string | null; env?: NodeJS.ProcessEnv } = {},
): TerminalCapabilities {
	const env = options.env ?? process.env;
	const pick = (
		id: Exclude<TerminalProfileId, "auto">,
		term: string | undefined,
		source: TerminalCapabilities["source"],
	) => ({
		...PROFILES[id],
		term,
		source,
	});

	if (options.override !== undefined && options.override !== null && options.override.trim() !== "") {
		const parsed = parseTerminalProfileId(options.override);
		if (parsed && parsed !== "auto") {
			return pick(parsed, options.override, "flag");
		}
		return { ...MODERN, term: options.override, source: "flag" };
	}
	const envOverride = env.LABUNBUN_TERM?.trim();
	if (envOverride && envOverride !== "auto") {
		const parsed = parseTerminalProfileId(envOverride);
		if (parsed && parsed !== "auto") return pick(parsed, envOverride, "env");
		return { ...MODERN, term: envOverride, source: "env" };
	}
	const term = env.TERM;
	const parsed = parseTerminalProfileId(term);
	if (parsed && parsed !== "auto") return pick(parsed, term, "term");
	return { ...MODERN, term, source: "default" };
}

/** The terminal profile label used by `--terminal-type` errors and `/doctor`. */
export function describeTerminalProfile(profile: TerminalCapabilities): string {
	const source =
		profile.source === "flag"
			? "--terminal-type"
			: profile.source === "env"
				? "LABUNBUN_TERM"
				: profile.source === "term"
					? "TERM"
					: "default";
	return `${profile.label} (${source}${profile.source !== "default" && profile.term ? `=${profile.term}` : ""})`;
}

/** True when the profile is one of the legacy emulations rather than the modern default. */
export function isLegacyTerminal(profile: TerminalCapabilities): boolean {
	return profile.id !== "auto";
}

/** The command list for `--terminal-type` errors and help text. */
export const TERMINAL_PROFILE_HELP = TERMINAL_PROFILE_IDS.join(" | ");
