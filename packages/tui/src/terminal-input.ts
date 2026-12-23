import { prevChar } from "./vim.ts";

/**
 * `text` without its last character, as Backspace means it. `slice(0, -1)` cuts
 * one UTF-16 unit, so it leaves half of an emoji behind, which prints as garbage;
 * this steps over a whole pair or cluster, and over a paste token.
 */
export function dropLastChar(text: string): string {
	return text.slice(0, prevChar(text, text.length));
}

/** The part of a TTY input stream this module touches. */
export interface RawModeStream {
	isTTY?: boolean;
	setRawMode?: (mode: boolean) => unknown;
}

/**
 * Kitty keyboard codepoints for the numeric keypad. Ink parses these as key
 * names like `kpdivide` but its `useInput` hook turns non-printable kitty keys
 * into an empty input string, so Numpad `/` (and the other keypad keys) never
 * reach a prompt handler while kitty keyboard mode is active. Rewrite them to
 * the text or legacy sequence a terminal without that mode would send.
 */
const KITTY_KEYPAD: ReadonlyMap<number, string> = new Map([
	[57399, "0"],
	[57400, "1"],
	[57401, "2"],
	[57402, "3"],
	[57403, "4"],
	[57404, "5"],
	[57405, "6"],
	[57406, "7"],
	[57407, "8"],
	[57408, "9"],
	[57409, "."],
	[57410, "/"],
	[57411, "*"],
	[57412, "-"],
	[57413, "+"],
	[57414, "\r"],
	[57415, "="],
	[57416, ","],
	[57417, "\x1b[D"],
	[57418, "\x1b[C"],
	[57419, "\x1b[A"],
	[57420, "\x1b[B"],
	[57421, "\x1b[5~"],
	[57422, "\x1b[6~"],
	[57423, "\x1b[H"],
	[57424, "\x1b[F"],
	[57425, "\x1b[2~"],
	[57426, "\x1b[3~"],
]);

/** Application-keypad (SS3) sequences for terminals without the kitty protocol. */
const APP_KEYPAD: Readonly<Record<string, string>> = {
	p: "0",
	q: "1",
	r: "2",
	s: "3",
	t: "4",
	u: "5",
	v: "6",
	w: "7",
	x: "8",
	y: "9",
	n: ".",
	o: "/",
	j: "*",
	m: "-",
	k: "+",
	X: "=",
	l: ",",
};

// Built with RegExp so Biome's control-character rule does not flag the ESC
// prefix in a regex literal.
const ESC = String.fromCharCode(0x1b);
const KITTY_CSI_U = new RegExp(`${ESC}\\[(\\d+)(?::\\d*(?::\\d+)?)?(?:;(\\d*)(?::(\\d+))?)?u`, "g");
const KITTY_CSI_U_TAIL = new RegExp(`${ESC}\\[[\\d;:]*$`);
const APP_KEYPAD_SEQUENCE = new RegExp(`${ESC}O([p-ynojmkX])`, "g");

function replaceKeypadSequences(text: string): string {
	const withKitty = text.replace(KITTY_CSI_U, (whole, cpText: string, modText: string, eventText: string) => {
		const mapped = KITTY_KEYPAD.get(Number(cpText));
		if (mapped === undefined) return whole;
		if (eventText === "3") return "";
		const modifiers = modText ? Math.max(0, Number(modText) - 1) : 0;
		// Shift, Caps Lock and Num Lock are part of the key's own state, not a
		// shortcut modifier: terminals report Num Lock in this field while it is
		// on, and those presses still type the keypad character. Only Ctrl, Alt,
		// Meta, Super and Hyper change the key's meaning and stay for Ink.
		const shortcutModifiers = modifiers & ~(1 | 64 | 128);
		if (shortcutModifiers !== 0) return whole;
		return mapped;
	});
	return withKitty.replace(APP_KEYPAD_SEQUENCE, (whole, key: string) => APP_KEYPAD[key] ?? whole);
}

/**
 * Stateful normalizer for one stdin stream: complete kitty keypad sequences
 * become the characters they type, and a partial CSI-u sequence at the end of
 * a chunk is held for the next chunk instead of being split in half.
 */
export function createKeypadNormalizer(): (chunk: string) => string {
	let pending = "";
	return (chunk: string): string => {
		let text = pending + chunk;
		pending = "";
		const tailStart = text.lastIndexOf("\x1b[");
		if (tailStart !== -1) {
			const tail = text.slice(tailStart);
			if (KITTY_CSI_U_TAIL.test(tail)) {
				pending = tail;
				text = text.slice(0, tailStart);
			}
		} else if (text.endsWith("\x1bO")) {
			// A chunk boundary between SS3 ESC O and its final letter: hold the
			// prefix for the next chunk. A lone ESC is never held because it may be
			// the Escape key with no following byte.
			pending = text.slice(-2);
			text = text.slice(0, -2);
		}
		return replaceKeypadSequences(text);
	};
}

/** Pure wrapper used by tests and callers that hold one complete chunk. */
export function normalizeKeypadSequences(text: string): string {
	return replaceKeypadSequences(text);
}

/**
 * Wrap a TTY stdin so Ink reads keypad keys as ordinary text. A Proxy keeps
 * the real stream's flow control, raw mode and listeners intact; only `read`
 * gets the normalizer on its way to Ink's parser. Non-TTY streams pass through
 * unchanged, so embedders and tests keep the stream they supplied.
 */
export function normalizeKeypadInput(stdin: NodeJS.ReadStream): NodeJS.ReadStream {
	if (stdin.isTTY !== true || typeof stdin.setRawMode !== "function") return stdin;
	const normalize = createKeypadNormalizer();
	const transform = (chunk: unknown): unknown => {
		if (typeof chunk === "string") return normalize(chunk);
		if (Buffer.isBuffer(chunk)) return Buffer.from(normalize(chunk.toString("latin1")), "latin1");
		return chunk;
	};
	return new Proxy(stdin, {
		get(target, property) {
			if (property === "read") {
				return (...args: unknown[]) => transform((target.read as (...readArgs: unknown[]) => unknown)(...args));
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
		set(target, property, value) {
			return Reflect.set(target, property, value, target);
		},
	});
}

/**
 * Put a terminal's input into raw mode before Ink is created.
 *
 * Ink asks the terminal whether it speaks the kitty keyboard protocol
 * (`CSI ? u`) from its constructor, but asks for raw mode only when the first
 * input component mounts, a render later. A terminal that answers at once —
 * iTerm2 does, with `CSI ? 0 u` — is then talking to a line discipline that
 * still echoes, and the answer is painted on the screen as `^[[?0u`. In raw mode
 * the answer is only read. Ink restores the mode when it unmounts.
 *
 * Returns whether raw mode was entered. A stream that is not a TTY, or that
 * cannot switch modes, is left alone; so is one that refuses.
 */
export function enterRawModeEarly(stdin: RawModeStream): boolean {
	if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return false;
	try {
		stdin.setRawMode(true);
		return true;
	} catch {
		return false;
	}
}
