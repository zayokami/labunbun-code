/**
 * Output compatibility for legacy terminal profiles.
 *
 * Ink, Chalk, and the few direct writers in the TUI emit escape sequences for
 * modern terminals: truecolor/256-colour SGR, DEC 2026 synchronised output,
 * bracketed paste, kitty keyboard negotiation, alternate screen 1049, and OSC
 * desktop notifications. A legacy terminal ignores some of these and misreads
 * others. This stream filter sits in front of every stdout write and rewrites
 * or removes what the profile cannot take, while buffering an incomplete
 * sequence across chunk boundaries so a write cut inside CSI/OSC cannot leak
 * raw bytes.
 *
 * The filter is deliberately state-minimal: it rewrites individual sequences
 * and does not try to understand screen state. SGR state changes from Ink's
 * own frames already arrive as complete sequences, and `TerminalScreen` uses
 * the capability object directly for its own output.
 */

import type { TerminalCapabilities, TerminalColorDepth } from "./terminal-profile.ts";
import { ANSI16_RGB, nearestColorIndex, type RGB, XTERM256_RGB } from "./terminal-theme.ts";

const ESC = 0x1b;
const BEL = 0x07;

interface ParsedEscape {
	raw: string;
	end: number;
	kind: "csi" | "osc" | "string" | "charset" | "escape";
}

/** Find one complete escape sequence starting at `start`, or null if incomplete. */
function consumeEscape(data: string, start: number): ParsedEscape | null {
	if (start + 1 >= data.length) return null;
	const next = data.charCodeAt(start + 1);
	// CSI: ESC [ ... final byte 0x40-0x7e
	if (next === 0x5b) {
		let i = start + 2;
		while (i < data.length) {
			const code = data.charCodeAt(i);
			if (code >= 0x40 && code <= 0x7e) {
				return { raw: data.slice(start, i + 1), end: i + 1, kind: "csi" };
			}
			i++;
		}
		return null;
	}
	// OSC: ESC ] ... BEL or ST (ESC \)
	if (next === 0x5d) {
		let i = start + 2;
		while (i < data.length) {
			const code = data.charCodeAt(i);
			if (code === BEL) return { raw: data.slice(start, i + 1), end: i + 1, kind: "osc" };
			if (code === ESC && data.charCodeAt(i + 1) === 0x5c) {
				return { raw: data.slice(start, i + 2), end: i + 2, kind: "osc" };
			}
			i++;
		}
		return null;
	}
	// DCS / SOS / PM / APC string control: ESC P/X/^/_ ... ST
	if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
		let i = start + 2;
		while (i < data.length) {
			if (data.charCodeAt(i) === ESC && data.charCodeAt(i + 1) === 0x5c) {
				return { raw: data.slice(start, i + 2), end: i + 2, kind: "string" };
			}
			i++;
		}
		return null;
	}
	// Charset designations ESC ( X etc. and DEC line attributes ESC # X: three bytes.
	if (
		next === 0x28 ||
		next === 0x29 ||
		next === 0x2a ||
		next === 0x2b ||
		next === 0x2d ||
		next === 0x2e ||
		next === 0x2f ||
		next === 0x23
	) {
		if (start + 2 >= data.length) return null;
		return { raw: data.slice(start, start + 3), end: start + 3, kind: "charset" };
	}
	// Two-byte ESC sequences (save/restore, keypad modes, RIS, etc.).
	return { raw: data.slice(start, start + 2), end: start + 2, kind: "escape" };
}

function channelsFromIndex(index: number): RGB {
	const clamped = Math.max(0, Math.min(255, Math.trunc(index)));
	return XTERM256_RGB[clamped] ?? [0, 0, 0];
}

function colorIndexToSgr(index: number, background: boolean, depth: TerminalColorDepth): string[] {
	if (depth === "none") return [];
	const base = background ? 40 : 30;
	const bright = background ? 100 : 90;
	if (depth === "truecolor" || depth === "ansi256") {
		if (index < 8) return [String(base + index)];
		if (index < 16) return [String(bright + index - 8)];
		return [background ? "48" : "38", "5", String(index)];
	}
	const rgb = channelsFromIndex(index);
	if (depth === "ansi8") return [String(base + nearestColorIndex(rgb, ANSI16_RGB.slice(0, 8)))];
	const nearest = nearestColorIndex(rgb, ANSI16_RGB);
	return [nearest < 8 ? String(base + nearest) : String(bright + nearest - 8)];
}

function rgbToSgr(rgb: RGB, background: boolean, depth: TerminalColorDepth): string[] {
	if (depth === "none") return [];
	if (depth === "truecolor") {
		return [background ? "48" : "38", "2", String(rgb[0]), String(rgb[1]), String(rgb[2])];
	}
	if (depth === "ansi256") {
		const index = nearestColorIndex(rgb, XTERM256_RGB);
		return colorIndexToSgr(index, background, depth);
	}
	if (depth === "ansi8") {
		return [String((background ? 40 : 30) + nearestColorIndex(rgb, ANSI16_RGB.slice(0, 8)))];
	}
	const nearest = nearestColorIndex(rgb, ANSI16_RGB);
	return [nearest < 8 ? String((background ? 40 : 30) + nearest) : String((background ? 100 : 90) + nearest - 8)];
}

function filterSgr(body: string, profile: TerminalCapabilities): string {
	if (body === "") return "\x1b[0m";
	const tokens = body.split(";");
	const out: string[] = [];
	const push = (...values: string[]) => out.push(...values);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "") {
			push("0");
			continue;
		}
		if (token.includes(":")) {
			// Colon sub-parameters (underline styles, etc.) are left to modern
			// terminals; legacy profiles drop the unsupported form.
			if (profile.id === "auto") push(token);
			continue;
		}
		const code = Number(token);
		if (!Number.isInteger(code)) {
			if (profile.id === "auto") push(token);
			continue;
		}
		if (code === 0) {
			push("0");
			continue;
		}
		if (code === 1) {
			if (profile.bold) push("1");
			continue;
		}
		if (code === 2) {
			if (profile.dim) push("2");
			continue;
		}
		if (code === 3) {
			if (profile.italic) push("3");
			continue;
		}
		if (code === 4) {
			if (profile.underline) push("4");
			continue;
		}
		if (code === 5 || code === 6) {
			if (profile.blink) push(String(code));
			continue;
		}
		if (code === 7) {
			if (profile.inverse) push("7");
			continue;
		}
		if (code === 9) {
			if (profile.strikethrough) push("9");
			continue;
		}
		if (code === 39 || code === 49) {
			push(String(code));
			continue;
		}
		if (code >= 30 && code <= 37) {
			push(...colorIndexToSgr(code - 30, false, profile.color));
			continue;
		}
		if (code >= 40 && code <= 47) {
			push(...colorIndexToSgr(code - 40, true, profile.color));
			continue;
		}
		if (code >= 90 && code <= 97) {
			push(...colorIndexToSgr(code - 90 + 8, false, profile.color));
			continue;
		}
		if (code >= 100 && code <= 107) {
			push(...colorIndexToSgr(code - 100 + 8, true, profile.color));
			continue;
		}
		if (code === 38 || code === 48) {
			const background = code === 48;
			const mode = Number(tokens[i + 1]);
			if (mode === 5 && i + 2 < tokens.length) {
				const index = Math.max(0, Math.min(255, Number(tokens[i + 2])));
				push(...colorIndexToSgr(index, background, profile.color));
				i += 2;
				continue;
			}
			if (mode === 2 && i + 4 < tokens.length) {
				const rgb: RGB = [
					Math.max(0, Math.min(255, Number(tokens[i + 2]) || 0)),
					Math.max(0, Math.min(255, Number(tokens[i + 3]) || 0)),
					Math.max(0, Math.min(255, Number(tokens[i + 4]) || 0)),
				];
				push(...rgbToSgr(rgb, background, profile.color));
				i += 4;
				continue;
			}
			// Malformed extended colour: drop the remainder of this SGR rather than
			// re-reading its arguments as unrelated attributes.
			i = tokens.length;
			continue;
		}
		if (code === 58 || code === 59) {
			if (profile.id === "auto") push(String(code));
			continue;
		}
		// Closing codes and codes we do not classify: keep them. They are harmless
		// on legacy terminals and dropping e.g. SGR 22 would leave bold stuck on.
		push(String(code));
	}
	if (out.length === 0) return "";
	return `\x1b[${out.join(";")}m`;
}

function filterCsi(raw: string, profile: TerminalCapabilities): string {
	const body = raw.slice(2, -1);
	const final = raw[raw.length - 1];
	if (final === "m") return filterSgr(body, profile);

	// Device attribute / cursor position / terminal identification queries.
	if (final === "c" || final === "n") {
		if (!profile.queries) return "";
		return raw;
	}
	// Kitty keyboard protocol: query `CSI ? u`, enable `CSI > ... u`, disable `CSI < u`.
	if (final === "u") {
		if (!profile.kittyKeyboard) return "";
		return raw;
	}
	if (body.startsWith("?")) {
		const modes = body.slice(1).split(";");
		const kept: string[] = [];
		const enable = final === "h";
		const disable = final === "l";
		if (!enable && !disable) return raw;
		for (const mode of modes) {
			const code = Number(mode);
			if (code === 2026) {
				if (profile.synchronizedOutput) kept.push(mode);
			} else if (code === 2004) {
				if (profile.bracketedPaste) kept.push(mode);
			} else if (code === 1049) {
				if (profile.alternateScreen === "dec1049") kept.push(mode);
				else if (profile.alternateScreen === "dec47") {
					return enable ? "\x1b7\x1b[?47h" : "\x1b[?47l\x1b8";
				}
			} else if (code === 47 || code === 1047) {
				if (profile.alternateScreen !== "none") kept.push(mode);
			} else if (code === 25) {
				if (profile.cursorHide) kept.push(mode);
			} else if (code >= 1000 && code <= 1015) {
				// No mouse reporting is wired into the TUI; leave the mode alone on
				// modern profiles and strip it on legacy ones.
				if (profile.id === "auto") kept.push(mode);
			} else {
				kept.push(mode);
			}
		}
		if (kept.length === 0) return "";
		return `\x1b[?${kept.join(";")}${final}`;
	}
	// Erase scrollback (3J) is not supported by VT100/VT220 and snaps readers to the
	// top on some hosts; modern profiles keep it (ConPTY strips it separately).
	if (final === "J" && body === "3" && profile.id !== "auto") return "";
	return raw;
}

function filterOsc(raw: string, profile: TerminalCapabilities): string {
	const st = raw.endsWith("\x1b\\") ? 2 : 1;
	const payload = raw.slice(2, raw.length - st);
	const separator = payload.indexOf(";");
	const code = separator >= 0 ? payload.slice(0, separator) : payload;
	const rest = separator >= 0 ? payload.slice(separator + 1) : "";
	if (code === "0" || code === "1" || code === "2") return profile.windowTitle ? raw : "";
	if (code === "8") return profile.hyperlinks ? raw : "";
	if (code === "52") return profile.clipboard ? raw : "";
	if (code === "9" || code === "777" || code === "99") {
		return profile.notifications === "osc9" || profile.notifications === "auto" ? raw : "";
	}
	if (code === "11" || code === "10" || code === "12") {
		if (rest.includes("?")) return profile.queries ? raw : "";
		return raw;
	}
	// Any OSC with a query payload is a terminal query; withhold it when probing
	// is disabled.
	if (!profile.queries && rest.includes("?")) return "";
	return raw;
}

function filterEscape(parsed: ParsedEscape, profile: TerminalCapabilities): string {
	const { raw, kind } = parsed;
	if (kind === "csi") return filterCsi(raw, profile);
	if (kind === "osc") return filterOsc(raw, profile);
	if (kind === "string") return profile.id === "auto" ? raw : "";
	if (kind === "charset") {
		// ACS line drawing (`ESC ( 0`) is a VT100 feature and useful on all
		// profiles; keep charset designations, including the reset `ESC ( B`.
		return raw;
	}
	// Two-byte ESC sequences: `ESC =`/`ESC >` switch keypads, `ESC 7/8` save and
	// restore the cursor, `ESC M` reverse index. All are widely understood; keep
	// them, but strip the application-keypad toggles on profiles that do not use
	// them so output never changes the terminal's keyboard mode.
	if (profile.keypad === "ansi" && (raw === "\x1b=" || raw === "\x1b>")) return raw;
	if ((raw === "\x1b=" || raw === "\x1b>") && profile.id !== "auto") return "";
	return raw;
}

export interface TerminalOutputFilterOptions {
	/** Maximum bytes held while an escape sequence is incomplete. */
	maxPending?: number;
}

/**
 * Stateful output filter for one terminal profile.
 *
 * `push` returns the filtered portion of the chunk. An incomplete sequence at
 * the end is held for the next push; `flush` returns it unchanged (the stream
 * is ending and there is no later chunk to complete it).
 */
export class TerminalOutputFilter {
	private readonly profile: TerminalCapabilities;
	private readonly maxPending: number;
	private pending = "";

	constructor(profile: TerminalCapabilities, options: TerminalOutputFilterOptions = {}) {
		this.profile = profile;
		this.maxPending = options.maxPending ?? 4096;
	}

	push(chunk: string): string {
		if (chunk === "") return "";
		const data = this.pending + chunk;
		this.pending = "";
		let out = "";
		let i = 0;
		while (i < data.length) {
			if (data.charCodeAt(i) !== ESC) {
				const next = data.indexOf("\x1b", i);
				if (next === -1) {
					out += data.slice(i);
					break;
				}
				out += data.slice(i, next);
				i = next;
				continue;
			}
			const parsed = consumeEscape(data, i);
			if (parsed === null) {
				const tail = data.slice(i);
				if (tail.length > this.maxPending) {
					// A sequence longer than any terminal control should be is noise,
					// not a real escape; pass the tail through rather than buffering
					// without bound.
					out += tail;
				} else {
					this.pending = tail;
				}
				break;
			}
			out += filterEscape(parsed, this.profile);
			i = parsed.end;
		}
		return out;
	}

	/** Return any incomplete tail. The caller is closing the stream. */
	flush(): string {
		const rest = this.pending;
		this.pending = "";
		return rest;
	}
}

export interface WritableLike {
	write: (...args: any[]) => any;
	end?: (...args: any[]) => any;
}

/**
 * Install the profile filter on a stdout-like stream. Returns a restore
 * function for tests and embedders; production leaves it in place for the
 * process lifetime.
 */
export function installTerminalOutputAdapter(stream: WritableLike, profile: TerminalCapabilities): () => void {
	const filter = new TerminalOutputFilter(profile);
	const originalWrite = stream.write.bind(stream);
	const originalEnd = typeof stream.end === "function" ? stream.end.bind(stream) : undefined;
	stream.write = (chunk: unknown, ...rest: unknown[]) => {
		if (typeof chunk === "string") {
			const filtered = filter.push(chunk);
			if (filtered === "" && rest.length === 0) return true;
			return originalWrite(filtered, ...rest);
		}
		if (Buffer.isBuffer(chunk)) {
			const filtered = filter.push(chunk.toString("utf8"));
			if (filtered === "" && rest.length === 0) return true;
			return originalWrite(Buffer.from(filtered, "utf8"), ...rest);
		}
		if (chunk instanceof Uint8Array) {
			const filtered = filter.push(Buffer.from(chunk).toString("utf8"));
			if (filtered === "" && rest.length === 0) return true;
			return originalWrite(Buffer.from(filtered, "utf8"), ...rest);
		}
		return originalWrite(chunk, ...rest);
	};
	if (originalEnd) {
		stream.end = (...args: unknown[]) => {
			const rest = filter.flush();
			if (rest) originalWrite(rest);
			return originalEnd(...args);
		};
	}
	return () => {
		stream.write = originalWrite;
		if (originalEnd) stream.end = originalEnd;
	};
}

/** Convenience for tests and pure callers: filter one complete string. */
export function filterTerminalOutput(data: string, profile: TerminalCapabilities): string {
	const filter = new TerminalOutputFilter(profile);
	return filter.push(data) + filter.flush();
}

/** True when a colour value is a legacy profile that needs quantizing. */
export function needsColorQuantization(depth: TerminalColorDepth): boolean {
	return depth !== "truecolor";
}
