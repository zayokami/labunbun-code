import type { PadBridge } from "@labunbun/gamepad";
import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { useT } from "../i18n.ts";
import { isAimedAt, usePadAction } from "../pad.ts";
import type { DiffLineKind, PermissionDiff } from "../permission-diff.ts";
import { type PermissionOption, permissionOptions } from "../permission-options.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { dropLastChar } from "../terminal-input.ts";
import { resolveFocusStyle, resolveTextStyle } from "../text-hierarchy.ts";
import { type Theme, useTheme } from "../theme.ts";

export interface PermissionDialogProps {
	toolName: string;
	inputPreview: string;
	/** The input in full, for Ctrl+A. Absent means there is nothing more to show. */
	inputFull?: string;
	/**
	 * The change this call will make, when the call is a change (`Edit`,
	 * `Write`). Takes the preview's place; Ctrl+A still swaps in the raw input.
	 */
	diff?: PermissionDiff;
	/**
	 * The answers to offer. Supplied by the host, which is the only place that
	 * still holds the raw input the scope of a rule is computed from; without it
	 * the widest truthful wording is used (the bare tool).
	 */
	options?: PermissionOption[];
	/**
	 * The answer. `message` is what the fourth option collected: the sentence
	 * the model should act on instead. Absent or blank means a plain denial,
	 * which is the same answer the queue received before the field existed.
	 */
	onResolve: (allow: boolean, alwaysAllow: boolean, alwaysAsk?: boolean, message?: string) => void;
	/** Requests queued behind this one, including it (see PermissionDialogState). */
	queueLength?: number;
	/**
	 * Who raised the request when that is not this session: an ask forwarded
	 * from a subagent (see PermissionDialogState.source). Absent for the
	 * session's own calls.
	 */
	source?: string;
	/**
	 * The controller, when there is one. It may answer this dialog only if the
	 * user turned that on — see `PadBridge.allowApprove`, which is a user-tier
	 * setting nothing below it can raise.
	 */
	pad?: PadBridge;
}

/**
 * Permission dialog: 1) allow once  2) always allow, scoped to this command or
 * this directory this session  3) yes, and keep asking for the same scope  4)
 * deny. Esc denies. The promise passed in via onResolve comes from the
 * app-layer canUseTool implementation.
 *
 * The options are named for their consequences rather than for their position —
 * "don't ask again" used to grant the whole tool, so approving `git status` also
 * approved every later Bash call. Esc stays the safe answer.
 *
 * The pad's answers follow the same principle: ○ denies, ✕ takes the
 * highlighted answer, and *holding* ✕ takes the standing one — "yes, and stop
 * asking like this". A hold is deliberate in a way a tap is not, which is what
 * makes it the right gesture for the grant that outlives the question.
 */
export function PermissionDialog({
	toolName,
	inputPreview,
	inputFull,
	diff,
	options,
	onResolve,
	queueLength,
	source,
	pad,
}: PermissionDialogProps) {
	const theme = useTheme();
	const t = useT();
	const terminal = useTerminalCapabilities();
	const [selected, setSelected] = useState(0);
	/**
	 * The stepping truth behind `selected`, which exists to paint. One read can
	 * carry several keys — a held key's autorepeat, or a burst the terminal
	 * coalesced — and the dispatcher runs them all before React has committed
	 * the first move. A move and the Enter it earned, read from the rendered
	 * value, would answer the row the screen was still showing a keystroke ago.
	 * Every read of the highlight goes through this ref.
	 */
	const selectedRef = useRef(0);
	const [expanded, setExpanded] = useState(false);
	const answers = options ?? permissionOptions(toolName, undefined);
	const body = expanded && inputFull ? inputFull : inputPreview;
	/** The row a held ✕ takes — the one that stops the asking — or -1 for none. */
	const standing = answers.findIndex((answer) => answer.alwaysAllow);
	/**
	 * The fourth answer's text field. A string, possibly empty, while the field
	 * is up; null while the option list owns the keys. Kept apart from the list
	 * rather than as a fifth row, because it is not an answer — it is the tail of
	 * the option that was chosen.
	 */
	const [feedback, setFeedback] = useState<string | null>(null);

	/** Move the highlight, wrapping. */
	const step = (delta: number): void => {
		const next = (((selectedRef.current + delta) % answers.length) + answers.length) % answers.length;
		selectedRef.current = next;
		setSelected(next);
	};

	/**
	 * Take one option. The feedback row opens its field instead of answering:
	 * the label promised a sentence, and a denial without one is what the plain
	 * no already is.
	 */
	const choose = (answer: PermissionOption): void => {
		if (answer.collectsFeedback) {
			setFeedback("");
			return;
		}
		onResolve(answer.allow, answer.alwaysAllow, answer.alwaysAsk);
	};

	const openedAt = useRef(Date.now());
	usePadAction(pad, (action) => {
		if (action.phase === "release" || !isAimedAt(action, openedAt.current)) return false;
		// The field is keyboard territory: a controller has no way to type the
		// sentence it exists to collect. ○ goes back to the list and ✕ sends the
		// plain no — the answer the row gives when the field is left empty.
		if (feedback !== null) {
			if (action.kind === "cancel") {
				setFeedback(null);
				return true;
			}
			if (action.kind === "confirm") onResolve(false, false);
			return true;
		}
		// Denying is always safe, and always the pad's to do: a controller that
		// could only say yes would be worse than one that said nothing.
		if (action.kind === "cancel") {
			// The pad's own no, said out loud. The screen answers either way, but a
			// press with nothing behind it is a press the thumb cannot tell from a
			// report that never arrived — and this is the answer the dialog is happy to
			// let the pad give, so confirming it costs nothing and settles the doubt.
			pad?.buzz("refused");
			onResolve(false, false);
			return true;
		}
		// The highlight moves the way the arrows move it. Without this the pad
		// could say "yes, once" and — by holding ✕ — "yes, always", but a "no,
		// and tell the model what to do differently" is a *different* no from
		// ○'s, and one only a person reading the screen would pick.
		if (action.kind === "up" || action.kind === "left") {
			step(-1);
			return true;
		}
		if (action.kind === "down" || action.kind === "right") {
			step(1);
			return true;
		}
		if (action.kind !== "confirm") return false;
		// The gate the whole feature is built around. Approving is off unless the
		// user turned it on, and a pad that is not allowed to answer says so out
		// loud — a buzz, because the thumb that just pressed ✕ is the only
		// evidence the press happened at all.
		if (!pad?.allowApprove) {
			pad?.buzz("refused");
			return true;
		}
		const standing = answers.find((answer) => answer.alwaysAllow);
		const answer = action.phase === "hold" && standing ? standing : answers[selectedRef.current % answers.length];
		// A pad cannot type, so the feedback row can only be the plain no here.
		if (answer.collectsFeedback) {
			onResolve(false, false);
			return true;
		}
		onResolve(answer.allow, answer.alwaysAllow, answer.alwaysAsk);
		return true;
	});

	useInput((input, key) => {
		if (feedback !== null) {
			// The field's keys, and only these: Esc steps back to the list rather
			// than denying, so a person who opened the field by mistake has not
			// answered the question differently from the one they meant.
			if (key.escape) {
				setFeedback(null);
				return;
			}
			if (key.return) {
				const message = feedback.trim();
				onResolve(false, false, false, message || undefined);
				return;
			}
			if (key.backspace || key.delete) {
				setFeedback((text) => dropLastChar(text ?? ""));
				return;
			}
			// Modifiers are commands, not text. Control characters (Tab included)
			// are dropped; anything else printable is appended, so a pasted line
			// arrives whole (the same filter PlanReviewDialog uses).
			if (key.ctrl || key.meta) return;
			const printable = [...input]
				.filter((char) => {
					const code = char.codePointAt(0) ?? 0;
					return code >= 0x20 && code !== 0x7f;
				})
				.join("");
			if (printable) setFeedback((text) => (text ?? "") + printable);
			return;
		}
		if (key.upArrow) step(-1);
		else if (key.downArrow) step(1);
		else if (key.ctrl && input === "a") setExpanded((e) => !e);
		else if (key.return) {
			choose(answers[selectedRef.current % answers.length]);
		} else if (key.escape) {
			onResolve(false, false);
		} else if (key.ctrl || key.meta || key.super || key.hyper) {
			// Modifier combinations are not answers. Ink hands Ctrl+Y to the
			// handler as input "y" with `ctrl` set, and Alt+Y as "y" with
			// `meta`; without this guard a key aimed at the terminal or the
			// shell would grant the tool — and `a` would also write a standing
			// rule the person never chose.
			return;
		} else if (input === "y") {
			onResolve(true, false);
		} else if (input === "a") {
			// The standing answer, when the list offers one. An escalated Bash call
			// has no such row, and `a` then does nothing rather than guessing at a
			// grant the engine would not honour.
			const answer = answers.find((option) => option.alwaysAllow);
			if (answer) choose(answer);
		} else if (input === "n") {
			onResolve(false, false);
		} else if (input === "1" || input === "2" || input === "3" || input === "4") {
			const answer = answers[Number(input) - 1];
			if (answer) choose(answer);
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
			<Text {...resolveTextStyle("title", "permission", theme, terminal)}>
				{t("tui.permission.allow", { tool: toolName })}
				{queueLength !== undefined && queueLength > 1
					? ` ${t("tui.permission.waiting", { count: queueLength - 1 })}`
					: ""}
			</Text>
			{source ? (
				// The label stays dim and the source wears the agent token, as
				// siblings rather than one dim Text with a nested color: ink applies
				// `dimColor` as a transform over the whole squashed line, so a nested
				// color could not stand on its own. Who is asking is the fact this
				// line exists for — the session's own asks carry no source at all.
				<Text>
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{t("tui.permission.requestedBy")}</Text>
					<Text {...resolveTextStyle("body", "agent", theme, terminal)}>{source}</Text>
				</Text>
			) : null}
			{diff && !expanded ? (
				<Box flexDirection="column">
					{diff.lines.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: diff lines are positional and never reordered
						<Text key={`diff-${i}`} color={diffColor(line.kind, theme)}>
							{diffPrefix(line.kind)}
							{line.segments
								? line.segments.map((segment, s) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reordered
										<Text key={`segment-${s}`} bold={segment.changed}>
											{segment.text}
										</Text>
									))
								: line.text}
						</Text>
					))}
					{diff.notice ? <Text {...resolveTextStyle("hint", "default", theme, terminal)}>{diff.notice}</Text> : null}
				</Box>
			) : (
				<Text {...resolveTextStyle("body", "args", theme, terminal)}>{body}</Text>
			)}
			<Box flexDirection="column" marginTop={1}>
				{answers.map((answer, i) => (
					<Text
						key={answer.label}
						{...(i === selected
							? resolveFocusStyle(theme, terminal)
							: resolveTextStyle("body", "default", theme, terminal))}
					>
						{i === selected ? `${theme.marks.selected} ` : "  "}
						{i + 1}. {answer.label}
					</Text>
				))}
			</Box>
			{feedback !== null ? (
				<Box flexDirection="column" marginTop={1}>
					<Text {...resolveTextStyle("body", "permission", theme, terminal)}>{t("tui.permission.tellModel")}</Text>
					<Text {...resolveTextStyle("body", "default", theme, terminal)}>{feedback.length > 0 ? feedback : " "}</Text>
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
						{feedback.trim() ? t("tui.permission.feedbackFilled") : t("tui.permission.feedbackEmpty")}
						{pad ? t("tui.permission.padFeedback") : ""}
					</Text>
				</Box>
			) : (
				<Box marginTop={1}>
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
						{t("tui.permission.controls")}
						{inputFull ? ` · ${expanded ? t("tui.permission.collapse") : t("tui.permission.expand")}` : ""}
						{/* The pad's answers, named next to the keyboard's the way the wheel
						    and the on-screen keyboard name them. The hold is the part that has
						    to be said out loud: nobody holds a button by accident, so the one
						    gesture that grants a standing allowance is the one no user finds
						    by trying buttons. It points at the numbered row a hold would take
						    rather than promising an "always" the list is not offering.
						    A ✕ that does nothing reads as a broken controller, so the refusal
						    says why — the setting is one the user chose, not one to guess — and
						    ○ stays named, because a pad that can only refuse is still a pad
						    that can answer the question. */}
						{pad
							? pad.allowApprove
								? ` · ${t("tui.permission.padConfirm")}${standing >= 0 ? ` · ${t("tui.permission.padHoldRow", { row: standing + 1 })}` : ""} · ${t("tui.permission.padDeny")}`
								: ` · ${t("tui.permission.padMayNotApprove")} · ${t("tui.permission.padDeny")}`
							: ""}
					</Text>
				</Box>
			)}
		</Box>
	);
}

/** The marker a unified diff puts in front of the line, and the indent of context. */
function diffPrefix(kind: DiffLineKind): string {
	if (kind === "added") return "+";
	if (kind === "removed") return "-";
	if (kind === "context") return " ";
	return "";
}

/**
 * The palette a result diff already uses (MessageList): one set of colours for
 * one idea of a change.
 */
function diffColor(kind: DiffLineKind, theme: Theme): string {
	if (kind === "added") return theme.diffAdded;
	if (kind === "removed") return theme.diffRemoved;
	if (kind === "header") return theme.diffHeader;
	return theme.toolOutput;
}
