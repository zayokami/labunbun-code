import type { PadBridge } from "@labunbun/gamepad";
import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { useT } from "../i18n.ts";
import { isAimedAt, usePadAction } from "../pad.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { dropLastChar } from "../terminal-input.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";
import type { TextPromptState } from "../ui-state.ts";

/** How many masked characters are drawn before the rest is elided. */
const MASK_WIDTH = 40;
const ESCAPE = String.fromCharCode(27);
const TERMINAL_SEQUENCE = new RegExp(`${ESCAPE}\\[[0-9;?]*[ -/]*[@-~]`, "g");

/**
 * One line of text, asked for on purpose.
 *
 * The dialog exists for answers that are a value rather than a choice: an API
 * key, a base URL, a provider id. The structured question dialog cannot serve
 * that — its free-text row is one option among several and resolves whatever
 * was typed — and the phrase confirmation is about matching a known sentence,
 * not collecting an unknown one.
 *
 * `mask` is the reason it is a surface of its own rather than the prompt. A
 * key typed into the prompt stays on screen, in the scrollback and in any
 * screenshot of it; here it is drawn as dots, and the value leaves through the
 * promise rather than through the transcript.
 */
export function TextPromptDialog({
	title,
	hint,
	initial,
	mask,
	optional,
	validate,
	resolve,
	pad,
}: TextPromptState & { pad?: PadBridge }) {
	const t = useT();
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const [typed, setTyped] = useState(initial ?? "");
	const [error, setError] = useState<string | null>(null);
	/** When this dialog appeared, so a button held from before cannot act on it. */
	const openedAt = useRef(Date.now());

	const submit = (): void => {
		// Surrounding whitespace is almost always paste noise — a trailing newline
		// from a copied key, a space before a URL — and no value this dialog asks
		// for wants it. Interior text is left exactly as typed.
		const value = typed.trim();
		if (value === "") {
			if (optional) {
				resolve("");
				return;
			}
			setError(t("tui.textPrompt.required"));
			return;
		}
		const problem = validate?.(value);
		if (problem !== undefined) {
			setError(problem);
			return;
		}
		resolve(value);
	};

	usePadAction(pad, (action) => {
		if (action.phase === "release" || !isAimedAt(action, openedAt.current)) return false;
		// A controller cannot type, so the only button with anything to say is
		// cancel. Confirm is swallowed for the same reason it is in the phrase
		// dialog: an empty field is not an answer.
		if (action.kind === "cancel") {
			resolve(null);
			return true;
		}
		return true;
	});

	useInput((input, key) => {
		if (key.escape) {
			resolve(null);
			return;
		}
		if (key.return) {
			submit();
			return;
		}
		if (key.backspace || key.delete) {
			setError(null);
			setTyped((text) => dropLastChar(text));
			return;
		}
		if (key.ctrl) {
			if (input === "u" || input === "\x15") {
				setError(null);
				setTyped("");
			} else if (input === "w" || input === "\x17") {
				setError(null);
				setTyped((text) => text.replace(/\s*\S+\s*$/u, ""));
			}
			return;
		}
		// Control and meta chords are not value characters. Arrows and function
		// keys arrive with escape sequences that the printable filter below drops.
		if (key.meta) return;
		const printable = [...input.replace(TERMINAL_SEQUENCE, "")]
			.filter((char) => {
				const code = char.codePointAt(0) ?? 0;
				return code >= 0x20 && code !== 0x7f;
			})
			.join("");
		if (printable) {
			setError(null);
			setTyped((text) => text + printable);
		}
	});

	// A key can be longer than the row it is drawn on. The elision is on the
	// dots only: what is shown is never the value, so a truncated view cannot
	// mislead about which characters were typed.
	const shownChars = [...typed];
	const shown = mask
		? shownChars.length > MASK_WIDTH
			? `…${"•".repeat(MASK_WIDTH)}`
			: "•".repeat(shownChars.length)
		: typed;

	return (
		<Box
			flexDirection="column"
			borderStyle={boxBorderStyle(terminal)}
			borderColor={theme.accent}
			paddingX={1}
			marginBottom={1}
		>
			<Text {...resolveTextStyle("title", "accent", theme, terminal)}>{title}</Text>
			{hint ? <Text {...resolveTextStyle("secondary", "default", theme, terminal)}>{hint}</Text> : null}
			{/* The same marker and block caret the prompt draws: a field without a
			    cursor looks like a label. */}
			<Box marginTop={1}>
				<Text {...resolveTextStyle("body", "accent", theme, terminal)}>{"> "}</Text>
				<Text {...resolveTextStyle("body", "default", theme, terminal)}>{shown}</Text>
				<Text inverse> </Text>
				{mask && shownChars.length > 0 ? (
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
						{` ${shownChars.length} char${shownChars.length === 1 ? "" : "s"}`}
					</Text>
				) : null}
			</Box>
			{error ? (
				<Text {...resolveTextStyle("body", "error", theme, terminal)}>
					{theme.marks.error} {error}
				</Text>
			) : null}
			<Box marginTop={1}>
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
					{optional ? t("tui.textPrompt.footerOptional") : t("tui.textPrompt.footer")}
					{pad ? t("tui.textPrompt.footerPad") : ""}
				</Text>
			</Box>
		</Box>
	);
}
