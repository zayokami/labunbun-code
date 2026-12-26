import type { PadBridge } from "@labunbun/gamepad";
import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { isAimedAt, usePadAction } from "../pad.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { dropLastChar } from "../terminal-input.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { useTheme } from "../theme.ts";
import type { PhraseConfirmState } from "../ui-state.ts";

/**
 * The YOLO confirmation: a typed sentence, matched exactly.
 *
 * Deliberately not the structured question dialog. That dialog's free-text row
 * resolves whatever was typed, which is the opposite of a safety confirmation:
 * here a mismatch keeps the dialog open, shows why, and counts for nothing. The
 * comparison is exact after trimming surrounding whitespace, case included.
 *
 * The field is keyboard territory. The pad can cancel with ○, but its confirm
 * button does nothing — a button that accepts a phrase nobody typed would turn
 * the one typed acknowledgment in the app back into a keypress.
 */
export function PhraseConfirmDialog({
	phrase,
	title,
	off,
	on,
	sandbox,
	note,
	resolve,
	pad,
}: PhraseConfirmState & { pad?: PadBridge }) {
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const [typed, setTyped] = useState("");
	const [error, setError] = useState<string | null>(null);
	/** When this dialog appeared, so a button held from before cannot act on it. */
	const openedAt = useRef(Date.now());

	const submit = (): void => {
		if (typed.trim() === phrase) {
			resolve(true);
			return;
		}
		// The dialog stays up. The phrase is displayed above the field; the error
		// only has to say the typed text did not match it.
		setError("Doesn't match. Type it exactly.");
	};

	usePadAction(pad, (action) => {
		if (action.phase === "release" || !isAimedAt(action, openedAt.current)) return false;
		// The only pad key that does anything is cancel. Confirm is swallowed on
		// purpose: the phrase has to be typed, and there is no button that types.
		if (action.kind === "cancel") {
			resolve(false);
			return true;
		}
		return true;
	});

	useInput((input, key) => {
		if (key.escape) {
			resolve(false);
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
		// Control and meta chords are not phrase characters. Arrows and function
		// keys arrive with escape sequences that the printable filter below drops.
		if (key.ctrl || key.meta) return;
		const printable = [...input]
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

	return (
		<Box
			flexDirection="column"
			borderStyle={boxBorderStyle(terminal)}
			borderColor={theme.permission}
			paddingX={1}
			marginBottom={1}
		>
			<Text {...resolveTextStyle("title", "permission", theme, terminal)}>{title}</Text>
			<Box flexDirection="column" marginTop={1}>
				<Text {...resolveTextStyle("body", "warning", theme, terminal)}>Stops:</Text>
				{off.map((line) => (
					<Text key={line} {...resolveTextStyle("secondary", "default", theme, terminal)}>
						{"  "}
						{line}
					</Text>
				))}
			</Box>
			<Box flexDirection="column" marginTop={1}>
				<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>Still applies:</Text>
				{on.map((line) => (
					<Text key={line} {...resolveTextStyle("secondary", "default", theme, terminal)}>
						{"  "}
						{line}
					</Text>
				))}
			</Box>
			<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>
				Sandbox: <Text {...resolveTextStyle("body", "accent", theme, terminal)}>{sandbox}</Text>
			</Text>
			{note ? <Text {...resolveTextStyle("secondary", "default", theme, terminal)}>{note}</Text> : null}
			<Box flexDirection="column" marginTop={1}>
				<Text {...resolveTextStyle("body", "default", theme, terminal)}>
					Type exactly: <Text {...resolveTextStyle("title", "accent", theme, terminal)}>{phrase}</Text>
				</Text>
			</Box>
			{/* The same marker and block caret the prompt draws, for the same
			    reason: a field without a cursor looks like a label. The phrase is
			    the one thing this dialog asks for, and there was no sign that the
			    keystrokes had anywhere to land. */}
			<Box marginTop={1}>
				<Text {...resolveTextStyle("body", "accent", theme, terminal)}>{"> "}</Text>
				<Text {...resolveTextStyle("body", "default", theme, terminal)}>{typed}</Text>
				<Text inverse> </Text>
			</Box>
			{error ? (
				<Text {...resolveTextStyle("body", "error", theme, terminal)}>
					{theme.marks.error} {error}
				</Text>
			) : null}
			<Box marginTop={1}>
				<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
					Enter confirm · Esc cancel{pad ? " · ○ cancel" : ""}
				</Text>
			</Box>
		</Box>
	);
}
