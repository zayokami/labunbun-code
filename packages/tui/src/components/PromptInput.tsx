import type { PadAction, PadBridge } from "@labunbun/gamepad";
import { Box, Text, useInput, usePaste } from "ink";
import { memo, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { resolveEditingMode } from "../editing-mode.ts";
import { rankItems } from "../filter-rank.ts";
import { type HistorySearchState, historyMatches, searchSelection, searchSelectionIndex } from "../history-search.ts";
import { useTextInput } from "../hooks/useTextInput.ts";
import { translateCommandDescription, useT } from "../i18n.ts";
import { inputTrace } from "../input-trace.ts";
import { type OskCursor, oskKeyAt, oskMove, oskPage, oskTurn, oskType } from "../osk.ts";
import { type PadPromptRef, usePadAction } from "../pad.ts";
import { expandPasteTokens, makePasteToken, normalizePaste, shouldPlaceholderize } from "../paste.ts";
import { applyFileCompletion, currentAtWord, filterFiles } from "../prompt-files.ts";
import { hintLine } from "../shortcuts.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { boxBorderStyle } from "../terminal-glyphs.ts";
import { dropLastChar } from "../terminal-input.ts";
import { useTerminalSize } from "../terminal-size.ts";
import { resolveFocusStyle, resolveTextStyle } from "../text-hierarchy.ts";
import { type Theme, useTheme } from "../theme.ts";
import { nextChar } from "../vim.ts";
import { AutoScrollText } from "./AutoScrollText.tsx";
import { OnScreenKeyboard } from "./OnScreenKeyboard.tsx";
import { displayWidth } from "./SplitWorkspace.tsx";

/** Rows the slash list shows before it scrolls. */
const SUGGESTION_ROWS = 8;

/**
 * What a Chinese input method makes of the `/` key before the terminal sees it:
 * U+FF0F under full-width punctuation, U+3001 under Microsoft Pinyin. Neither
 * matches the command prefix, so `/` reads as dead and no list opens.
 */
const IME_SLASH_LOOKALIKES = new Set(["／", "、", "∕", "⁄", "⧸", "·", "・", "･"]);

/**
 * The slash key as the input method delivered it: a slash, a known lookalike,
 * or any non-ASCII punctuation/symbol an IME translated the key into. Returns
 * null when the input is not a slash key at all.
 */
function slashLookalike(input: string): string | null {
	const first = Array.from(input)[0];
	if (first === undefined) return null;
	if (IME_SLASH_LOOKALIKES.has(first) || first.normalize("NFKC") === "/") return first;
	const cp = first.codePointAt(0) ?? 0;
	if (cp > 0x7f && /^\p{P}$/u.test(first)) return first;
	return null;
}

/** Whether one key is the command-door slash or a punctuation lookalike for it. */
function isImeSlash(input: string): boolean {
	return Array.from(input).length === 1 && (input === "/" || slashLookalike(input) !== null);
}

/**
 * The widest the command-name column may grow before it starts to squeeze the
 * descriptions. Command names are short; a skill named after its folder can be
 * long, and one such name must not push every description off the row.
 */
const SUGGESTION_NAME_MAX = 28;

export interface PromptInputProps {
	onSubmit: (text: string) => void;
	disabled?: boolean;
	placeholder?: string;
	/** Slash-command suggestions: [name, description]. */
	commandSuggestions?: Array<[string, string]>;
	/**
	 * Candidate file paths for @-mention completion. Receives the typed query
	 * but MAY return an unfiltered superset — this component always applies its
	 * own ranking and cap.
	 */
	completeFiles?: (query: string) => Promise<string[]>;
	/** Modal vim editing (normal/insert). */
	vim?: boolean;
	/**
	 * Modeless emacs editing. A separate prop beside `vim` rather than one
	 * `editor` for both, because only the vim half reaches the engine: the two
	 * settings are exclusive and the app layer keeps them that way, so a caller
	 * passing both has made a mistake the app layer would have refused to make.
	 */
	emacs?: boolean;
	/**
	 * The permission mode, by name, drawn beside the editor badge.
	 *
	 * A name rather than the pair because the pair is four facts and the prompt
	 * has one dim row: `Agent (no sandbox)` says the thing, and `agent` +
	 * `danger-full-access` says the same thing while implying there is a fifth
	 * mode. It is drawn here rather than in the status line because the status
	 * line collapses to nothing at an idle prompt with no context meter and no
	 * controller (`StatusLine.tsx`, and `status-battery.test.tsx` pins that
	 * empty frame) — which is the one moment there is anything to say and
	 * something to press.
	 */
	modeLabel?: string;
	/**
	 * Dim runtime status shown at the right of the legend row when the terminal
	 * has room for both: sandbox confinement, context use, session spend.
	 */
	statusText?: string;
	/**
	 * Shift+Tab. Called with no argument because the next mode is the host's to
	 * compute: the session holds both axes and the table that names them lives
	 * beside it, and a prompt that derived the answer from a label string would
	 * be parsing a caption.
	 *
	 * Optional so that a prompt rendered on its own — a test, an embedder — has
	 * no duty to answer for a mode it does not own. When it is absent the key is
	 * still **claimed**: see the handler.
	 */
	onCycleMode?: () => void;
	/**
	 * Prompts from earlier sessions, oldest first, for ↑ recall. Without this the
	 * buffer starts empty and ↑ only reaches prompts typed in this session.
	 */
	history?: string[];
	/**
	 * Filled in here with a handler the owner calls when it sees Escape (see
	 * REPL). Ink hands every press to every active listener, so the editor cannot
	 * "consume" the key on its own: this is how it gets the first look, and how an
	 * Escape it did not want still reaches the host. Without it the component
	 * handles Escape itself.
	 */
	escapeRef?: RefObject<(() => boolean) | null>;
	/**
	 * `?` on an empty prompt. Declared here rather than in the host's global key
	 * handler because `?` is an ordinary character the buffer would otherwise
	 * claim: ink delivers a press to every listener with no way to consume it,
	 * so whoever owns the buffer has to be the one to decide.
	 */
	onToggleHelp?: () => void;
	/**
	 * A run is in progress, so there is nothing to submit *to*: the keys that
	 * normally send the buffer queue it instead, for the run to pick up.
	 */
	busy?: boolean;
	/**
	 * Whether the running turn can actually take a message mid-flight (tools are
	 * executing, so another model call is coming). Without that, "send it now"
	 * would be a promise the session cannot keep, and the key queues instead.
	 */
	canSteer?: boolean;
	/** `busy` + a non-empty buffer: send after the current turn ends. */
	onQueue?: (text: string) => void;
	/**
	 * `busy` + `canSteer` + a non-empty buffer: send into the running turn, at
	 * the next tool boundary.
	 */
	onSteer?: (text: string) => void;
	/**
	 * Escape on a non-empty buffer during a run: stop the run and send what was
	 * typed. Handled here rather than by the host because the buffer is here —
	 * the same reason `?` and Ctrl+R are.
	 */
	onInterruptSend?: (text: string) => void;
	/** The controller, when there is one. */
	pad?: PadBridge;
	/**
	 * Filled in here with the editor's pad handler, for the same reason
	 * `escapeRef` exists: ink hands an action to every subscriber, so the window
	 * has to ask before it acts. The editor's answer covers the on-screen
	 * keyboard and the two things the prompt does with a pad (✕ sends, and
	 * whatever the editor is showing has the first claim on the movement keys).
	 *
	 * Handing one over hands the controller over with it: an editor with a window
	 * to ask it does not listen on its own, because the bridge would give it the
	 * same press twice.
	 */
	padRef?: PadPromptRef;
	/**
	 * On screen, or behind a full-screen view.
	 *
	 * The window that covers this editor still renders it, because what is in the
	 * buffer — and the undo stack, the folded pastes, the open history search that
	 * go with it — is not reconstructable from anywhere else, and the screen a user
	 * comes back to should be the screen they left. What a covered editor must not
	 * do is *listen*: ink hands a key to every subscriber and a pad action to every
	 * subscriber, so an editor behind the transcript would type into a buffer
	 * nobody can see, paste into it, and answer the window's Escape and pad
	 * questions for a screen it is not part of. `display: none` takes it out of the
	 * layout; this takes it out of the conversation.
	 */
	hidden?: boolean;
}

/**
 * Split the placeholder so the first character can be drawn as a caret. An empty
 * prompt with no caret reads as unfocused — there is nothing on screen saying the
 * REPL is accepting input. Returned as data so the choice is testable: rendered
 * frames carry no ANSI when stdout is not a TTY, which is every test run.
 */
export function placeholderCaret(placeholder: string): { caret: string; rest: string } {
	return { caret: placeholder.slice(0, 1) || " ", rest: placeholder.slice(1) };
}

/**
 * Not a message: a command acts on the app *now* (`/stop`, `/status`, `/help`),
 * so a running turn is no reason to hold it back — `/stop` delivered one turn
 * later is worse than useless. The host owns these prefixes; this only has to
 * keep them out of the queue.
 */
function isHostCommand(text: string): boolean {
	return text.startsWith("/") || text.startsWith("#");
}

/**
 * The permission badge's colour, by the label `describeModeChoice` prints.
 *
 * Keyed by the label rather than by the mode pair because the label is all the
 * prompt is handed: the row holds the words for the mode, not the mode. A label
 * with no row — an unnamed pair from `settings.json`, which `describeModeChoice`
 * spells out rather than rounding to a neighbour — falls back to `textMuted`:
 * it is still a mode, and the badge should not shout about a combination the
 * picker never offered. The rows read by meaning: Ask is the resting mode and
 * stays as quiet as the row around it; Plan is where design happens and takes
 * the accent; Agent runs without asking, so it takes the one shade that asks to
 * be noticed; and `Agent (no sandbox)` is that same run with no confinement at all —
 * the one thing on this row worth the permission colour. `YOLO` takes the same
 * colour for the same reason: it is the widest posture the prompt can name,
 * and it is never in the table because it is an overlay, not a mode.
 */
export const MODE_BADGE_COLOR: Readonly<Record<string, "textMuted" | "accent" | "warning" | "permission">> = {
	Ask: "textMuted",
	Plan: "accent",
	Agent: "warning",
	"Agent (no sandbox)": "permission",
	YOLO: "permission",
};

/**
 * The colour one mode label's badge is drawn in. The fallback is a function of
 * this lookup rather than an inline default at the call site, because "unknown
 * labels are muted" is a decision and the mutedness itself is not something a
 * frame can show.
 */
export function modeBadgeColor(label: string, theme: Theme): string {
	return theme[MODE_BADGE_COLOR[label] ?? "textMuted"];
}

/**
 * Multiline prompt: Enter submits, shift+enter / alt+enter inserts a newline.
 * Up/down recall history when the caret is on a single-line buffer. Tab
 * completes the top slash-command suggestion. With `vim`, normal-mode keys
 * are consumed by the modal layer.
 */
export const PromptInput = memo(function PromptInput({
	onSubmit,
	disabled = false,
	placeholder,
	commandSuggestions = [],
	completeFiles,
	vim = false,
	emacs = false,
	modeLabel,
	statusText,
	onCycleMode,
	history = [],
	escapeRef,
	onToggleHelp,
	busy = false,
	canSteer = false,
	onQueue,
	onSteer,
	onInterruptSend,
	pad,
	padRef,
	hidden = false,
}: PromptInputProps) {
	const t = useT();
	const placeholderText = placeholder ?? t("tui.prompt.placeholder");
	const theme = useTheme();
	const terminal = useTerminalCapabilities();
	const { columns } = useTerminalSize();
	// What the two flags add up to, for the two things that have to describe the
	// editor rather than implement it: the badge and the hint. The engine still
	// takes `vim` alone, because the Emacs engine is not constructed from here.
	const editor = resolveEditingMode({ vimMode: vim, emacsMode: emacs });
	const {
		state,
		actions,
		historyUp,
		historyDown,
		pushHistory,
		getHistory,
		vimMode,
		vimSearch,
		emacsSearch,
		handleEditorKey,
		selection,
	} = useTextInput(history, editor.mode);
	const [suggestionIndex, setSuggestionIndex] = useState(0);
	/** Ctrl+R state; null when the search is closed. */
	const [search, setSearch] = useState<HistorySearchState | null>(null);
	const matches = search ? historyMatches(getHistory(), search.query) : [];
	const matched = search ? searchSelection(matches, search.index) : undefined;
	/**
	 * What was typed before the first Tab, or null when nothing has been completed
	 * yet. Filtering on the buffer alone collapses the list to a single entry the
	 * moment Tab writes a full command into it, which makes further cycling
	 * impossible — so the original prefix keeps driving the list.
	 */
	const [completionPrefix, setCompletionPrefix] = useState<string | null>(null);
	// Bracketed-paste payloads fold into placeholder tokens; this map holds the
	// originals until submit. It survives submits so a recalled history entry
	// containing tokens can still be re-expanded.
	const pasteMapRef = useRef(new Map<string, string>());
	const pasteSeqRef = useRef(0);
	/** The on-screen keyboard: closed, or where its cursor stands. */
	const [osk, setOsk] = useState(false);
	const [oskPageIndex, setOskPageIndex] = useState(0);
	const [oskCursor, setOskCursor] = useState<OskCursor>({ row: 0, col: 0 });
	const [oskShift, setOskShift] = useState(false);
	const page = oskPage(oskPageIndex);

	/**
	 * Send what is in the buffer. One implementation for two senders — the Enter
	 * key and the keyboard's ⏎ cell — because the two must not drift: a pad that
	 * queued where a key would have steered (or the reverse) silently reorders
	 * what the user said, and nothing on screen would say so.
	 *
	 * Placeholder tokens expand here, so the model and the transcript see the
	 * real payload. History keeps the compact token form — recall and resubmit
	 * expand through the still-live map. Vim mode treats a token as one
	 * character, so an edit cannot leave a half-token that no longer matches (see
	 * `pasteTokenAt`); outside vim mode a stray keystroke in the host's own
	 * editing can still, and such a token is then submitted literally.
	 */
	const submitText = useCallback(
		(raw: string) => {
			const text = expandPasteTokens(raw, pasteMapRef.current);
			if (!text.trim()) return;
			pushHistory(raw);
			actions.clear();
			setSuggestionIndex(0);
			setCompletionPrefix(null);
			// Mid-run there is nothing to submit to. Enter means "as soon as this turn
			// can take it" — into the turn when it can (tools are running, so another
			// model call is coming), otherwise queued behind it. The two are told apart
			// because a steer is delivered *before* the next model call and a queue
			// after the whole turn: picking the wrong one would silently reorder what
			// the user said.
			if (busy && onQueue && !isHostCommand(text)) {
				if (canSteer && onSteer) onSteer(text);
				else onQueue(text);
				return;
			}
			onSubmit(text);
		},
		[actions, pushHistory, busy, onQueue, canSteer, onSteer, onSubmit],
	);

	/** Send what is in the buffer now. */
	const submitCurrent = useCallback(() => submitText(state.text), [submitText, state.text]);

	/** Press the key under the keyboard's cursor. */
	const pressOskKey = useCallback(() => {
		const key = oskKeyAt(page, oskCursor);
		if (key.command === "submit") submitCurrent();
		else if (key.command === "shift") setOskShift((shift) => !shift);
		else if (key.command === "backspace") actions.backspace();
		else {
			const character = oskType(key, oskShift);
			if (character !== undefined) actions.insert(character);
		}
	}, [page, oskCursor, oskShift, submitCurrent, actions]);

	/**
	 * The editor's share of the pad.
	 *
	 * With the keyboard open it takes everything it can use and lets the rest
	 * through — the transcript, `/status`, the theme picker are all still worth
	 * having a button for while typing. With it closed it takes two things: the
	 * key that opens the keyboard, and ✕, which sends. ✕ is the one button that
	 * has to mean "send" *outside* the keyboard, because a person holding a
	 * controller who has just watched words appear and wants to send them will
	 * press the button that means yes. Inside the keyboard it presses the
	 * highlighted cell instead, which is why sending there is a cell of its own.
	 */
	const padAction = useCallback(
		(action: PadAction): boolean => {
			if (!osk) {
				if (action.kind === "osk" && action.phase !== "release") {
					setOsk(true);
					setOskCursor({ row: 0, col: 0 });
					return true;
				}
				if (action.kind === "confirm" && action.phase === "press") {
					submitCurrent();
					return true;
				}
				return false;
			}
			// A release says nothing here: every key this keyboard has is a thing
			// that happened when the button went down.
			if (action.phase === "release") return true;
			// The one place that judges by button rather than by kind. □ and △ mean
			// something different *while the keyboard is up* — a backspace and shift
			// — because "clear the screen" and "open the command wheel" are not
			// things anyone does mid-word.
			if (action.button === "square") {
				actions.backspace();
				return true;
			}
			if (action.button === "triangle") {
				setOskShift((shift) => !shift);
				return true;
			}
			switch (action.kind) {
				case "up":
				case "down":
				case "left":
				case "right":
					setOskCursor((cursor) => oskMove(page, cursor, action.kind as "up" | "down" | "left" | "right"));
					return true;
				case "page-next":
					setOskPageIndex((index) => oskTurn(index, 1));
					return true;
				case "page-prev":
					setOskPageIndex((index) => oskTurn(index, -1));
					return true;
				case "confirm":
					pressOskKey();
					return true;
				case "cancel":
				case "osk":
					setOsk(false);
					return true;
				default:
					return false;
			}
		},
		[osk, page, actions, submitCurrent, pressOskKey],
	);

	// The editor listens only when nobody is driving it. A window that holds the
	// handle below asks it before it acts — the hand-off Escape uses — and the
	// bridge hands every action to *every* subscriber, so an editor that both
	// listened and was asked answered each press twice: one ✕ in the on-screen
	// keyboard typed two letters, and one step of the d-pad moved the brackets two
	// cells, which is a whole row of the keyboard gone past. Being asked is the
	// more precise of the two arrangements, because the window is the only thing
	// that knows what is in front of what; a window that stops asking is a window
	// whose editor still works. A covered editor is asked by nobody at all, and
	// `isActive` is the one line of that: the subscription stays where it is, and
	// the presses stop there instead of being typed into a screen nobody is on.
	usePadAction(padRef ? undefined : pad, padAction, { isActive: !hidden });

	// A layout effect, for the reason `usePadAction` gives: the window asks
	// this ref before it acts, so a press arriving between a commit and a passive
	// effect would be answered by the editor of the render before — with the
	// keyboard closed that it had just opened, or the other way round. A covered
	// editor publishes nothing: the window is looking at a screen that does not
	// include this one, and the handle is how it would hand it a press.
	useLayoutEffect(() => {
		if (!padRef) return;
		if (!hidden) {
			padRef.current = {
				action: padAction,
				fill: (text: string) => actions.setBuffer(text, text.length),
			};
		}
		return () => {
			padRef.current = null;
		};
	}, [padRef, padAction, actions, hidden]);

	usePaste(
		(text) => {
			const clean = normalizePaste(text);
			setCompletionPrefix(null);
			setSuggestionIndex(0);
			if (!shouldPlaceholderize(clean)) {
				actions.insert(clean);
				return;
			}
			pasteSeqRef.current += 1;
			const token = makePasteToken(pasteSeqRef.current, clean.length);
			pasteMapRef.current.set(token, clean);
			actions.insert(token);
		},
		{ isActive: !disabled && !hidden && terminal.bracketedPaste },
	);

	const slashActive = state.text.startsWith("/") && !state.text.includes(" ");
	const query = completionPrefix ?? state.text;
	// Rank by name and description, then keep the caller's pair. The window is
	// applied at render time rather than here: Tab cycles the whole result, and
	// truncating before the highlight moves would make the last row unreachable.
	// The leading `/` is the menu's syntax, not part of the word the user is
	// searching for. Stripping it on both sides is what lets a description match
	// ("session" -> "/resume"): against the raw name, no description could ever
	// contain the slash the buffer opens with.
	const rankingQuery = query.startsWith("/") ? query.slice(1) : query;
	const localizedCommands: Array<[string, string]> = commandSuggestions.map(([name, description]) => [
		name,
		translateCommandDescription(name, description),
	]);
	const suggestionIndices = slashActive
		? rankItems(
				localizedCommands,
				rankingQuery,
				([name, description]) => [name.startsWith("/") ? name.slice(1) : name, description],
				{ subsequence: false },
			)
		: [];
	const suggestions: Array<[string, string]> = [];
	for (const index of suggestionIndices) {
		const suggestion = localizedCommands[index];
		if (suggestion) suggestions.push(suggestion);
	}

	// @-mention suggestions. The slash list and the at-word are exclusive by
	// construction: slash needs a buffer starting with "/" and no space, an
	// at-word is a single token that starts with "@".
	const [fileSuggestions, setFileSuggestions] = useState<string[]>([]);
	const [fileIndex, setFileIndex] = useState(0);
	// A listing that failed is a different fact from "no files match", and the
	// empty list alone renders as the second: the failure gets its own line.
	const [fileListingFailed, setFileListingFailed] = useState(false);
	const atQuery = currentAtWord(state.text, state.cursor);

	useEffect(() => {
		if (!completeFiles || atQuery === null) return;
		// Cleared with the timer: a listing already asked for still resolves, and
		// without this a slow answer for an earlier query overwrites the list for
		// the current one, or brings a list back after the caret left the at-word.
		let superseded = false;
		const timer = setTimeout(() => {
			completeFiles(atQuery)
				.then((files) => {
					if (superseded) return;
					setFileSuggestions(filterFiles(files, atQuery));
					setFileIndex(0);
					setFileListingFailed(false);
				})
				.catch(() => {
					if (superseded) return;
					setFileSuggestions([]);
					setFileListingFailed(true);
				});
		}, 120);
		return () => {
			superseded = true;
			clearTimeout(timer);
		};
	}, [atQuery, completeFiles]);

	// A stale list must not linger once the caret leaves the at-word.
	useEffect(() => {
		if (atQuery === null) {
			setFileSuggestions([]);
			setFileListingFailed(false);
		}
	}, [atQuery]);

	// Escape routing for an owner that took the key (REPL). A vim user needs Esc to
	// leave insert or drop a half-typed command without the same press also
	// aborting the turn the host aborts on.
	useEffect(() => {
		if (!escapeRef) return;
		// Covered: an Escape that closes this editor's search, drops its @-list or
		// sends its half-typed buffer belongs to a screen that is not on. The window
		// that covers it answers Escape itself — leaving the transcript, closing a
		// dialog — and this must not be a second answer to the same key.
		if (hidden) return;
		escapeRef.current = () => {
			// The search first: an Escape that closes it must not go on to interrupt
			// the turn behind it.
			if (search) {
				setSearch(null);
				return true;
			}
			if (fileSuggestions.length > 0) {
				setFileSuggestions([]);
				return true;
			}
			// True only when vim had something to cancel; an idle Esc is the host's.
			if (handleEditorKey("", { escape: true })) return true;
			// Escape during a run with something typed means "stop, and send this":
			// the alternative — throwing away the run *and* the text — reads as a
			// lost keystroke. An empty buffer still falls through, so a bare Escape
			// keeps meaning interrupt.
			//
			// Not in vim mode. There Escape is a mode key pressed by reflex dozens of
			// times an hour, and a reflex that fires the buffer as a prompt while
			// killing the run is not a feature — vim users keep the plain interrupt.
			const text = expandPasteTokens(state.text, pasteMapRef.current);
			if (busy && !vim && text.trim() && onInterruptSend) {
				pushHistory(state.text);
				actions.clear();
				onInterruptSend(text);
				return true;
			}
			return false;
		};
		return () => {
			escapeRef.current = null;
		};
	}, [
		escapeRef,
		fileSuggestions,
		handleEditorKey,
		search,
		busy,
		vim,
		onInterruptSend,
		state.text,
		actions,
		pushHistory,
		hidden,
	]);

	useInput(
		(input, key) => {
			inputTrace("prompt.input", {
				input: JSON.stringify(input),
				ctrl: key.ctrl === true,
				meta: key.meta === true,
				shift: key.shift === true,
				eventType: key.eventType ?? null,
				stateTextLength: state.text.length,
				editor: editor.mode,
				vimMode,
			});
			// Shift+Tab, first line, before the editor and before every other Tab
			// meaning below. The key arrives as `{tab: true, shift: true}` — ink's
			// parser maps the `ESC [ Z` sequence to the name `tab` and gets the
			// modifier from `isShiftKey`, so a plain Tab is `{tab: true, shift:
			// false}` and the two cannot be confused. (Verified rather than assumed:
			// an unclaimed `ESC [ Z` reports `input: ""`, so the only thing standing
			// between it and the three Tab branches below is this return.)
			//
			// First because it is the one key that has to mean the same thing
			// everywhere. A permission mode that changed behind a dialog but not at a
			// prompt is a mode nobody can reason about, and the branches below are all
			// context-sensitive: a suggestion list is open, a run is in flight, a
			// search is up. The key is claimed whether or not `onCycleMode` was
			// passed — a prompt that cannot cycle a mode must not answer Tab by
			// completing a file name.
			if (key.shift && key.tab) {
				onCycleMode?.();
				return;
			}
			// The owner calls back into the handler above; acting on it here as well
			// would run the cancel twice.
			if (key.escape && escapeRef) return;
			// While a search is open, Escape closes it. Not "leave insert", and not
			// an interrupt: this is the one thing the key can mean right now.
			if (search && key.escape) {
				setSearch(null);
				return;
			}
			// In vim's normal mode `/` opens the engine's search line, and on an
			// empty buffer that is a dead end for the one thing the placeholder says
			// "/" does: there is nothing to search, and every key typed after it goes
			// into a line the prompt does not draw. So on an empty buffer the key is
			// the command door: the buffer takes the slash and the editor is sent to
			// insert, after which the keys type and the list narrows exactly as when
			// the command was typed by hand from insert mode. Anything half-typed in
			// the engine (`d`, `2`, `"`) is cancelled first the way Escape cancels it,
			// so it cannot fire on the next key behind the list. The same goes for an
			// IME lookalike, which normal mode would otherwise swallow as an unmapped
			// key before the host sees it. A buffer that is not empty keeps the key:
			// there `/` is a search with something to search.
			if (
				vim &&
				vimMode !== "insert" &&
				(input === "/" || isImeSlash(input)) &&
				!key.ctrl &&
				!key.meta &&
				state.text === ""
			) {
				handleEditorKey("", { escape: true });
				actions.setBuffer("/", 1);
				handleEditorKey("a", {});
				setSuggestionIndex(0);
				return;
			}
			if (handleEditorKey(input, key)) return;
			if (search) {
				// Everything else is the query while a search is open. The vim engine
				// has already had its say above, which is what keeps Ctrl+R as redo in
				// normal and visual mode — the rule lives in the engine, not here.
				if (key.return) {
					if (matched) actions.recall(matched);
					setSearch(null);
					return;
				}
				if (key.upArrow || (key.ctrl && input === "r")) {
					setSearch((s) => (s ? { ...s, index: s.index + 1 } : s));
					return;
				}
				if (key.downArrow) {
					setSearch((s) => (s ? { ...s, index: s.index - 1 } : s));
					return;
				}
				if (key.backspace || key.delete) {
					setSearch((s) => (s ? { ...s, query: dropLastChar(s.query), index: 0 } : s));
					return;
				}
				if (input && !key.ctrl && !key.meta && input !== "\r") {
					setSearch((s) => (s ? { ...s, query: s.query + input, index: 0 } : s));
					return;
				}
				return;
			}
			if (key.ctrl && input === "r") {
				setSearch({ query: "", index: 0 });
				return;
			}
			// Tab writes the highlighted suggestion into the buffer. Cycling alone
			// left the user staring at a list they could not accept.
			if (key.tab && fileSuggestions.length > 0) {
				const path = fileSuggestions[fileIndex % fileSuggestions.length];
				const applied = applyFileCompletion(state.text, state.cursor, path);
				setCompletionPrefix(null);
				setFileSuggestions([]);
				actions.setBuffer(applied.text, applied.cursor);
				return;
			}
			if (key.tab && suggestions.length > 0) {
				if (completionPrefix === null) {
					setCompletionPrefix(state.text);
					actions.setText(suggestions[suggestionIndex % suggestions.length][0]);
					return;
				}
				// Already completed: Tab again accepts the next match.
				const next = (suggestionIndex + 1) % suggestions.length;
				setSuggestionIndex(next);
				actions.setText(suggestions[next][0]);
				return;
			}
			if (key.escape && fileSuggestions.length > 0) {
				setFileSuggestions([]);
				return;
			}
			// Tab is completion first: while a suggestion list is open it accepts
			// from it (above). Queueing is what is left over — during a run, with
			// nothing to complete, which is exactly when the buffer has nowhere
			// else to go.
			if (key.tab && busy && onQueue && state.text.trim() && !isHostCommand(state.text.trim())) {
				const text = expandPasteTokens(state.text, pasteMapRef.current);
				pushHistory(state.text);
				actions.clear();
				onQueue(text);
				return;
			}
			// Shift+Enter writes a line break instead of sending. It arrives with
			// `key.return` set and `shift` true only under the kitty keyboard
			// protocol (the app negotiates it in `render`); a terminal without it
			// sends plain `\r` and the key is indistinguishable from Enter, so this
			// branch simply never fires there. Above the submit branch because both
			// keys carry `return` and the same `\r` input — order is the only thing
			// that can tell them apart.
			if (key.return && key.shift) {
				actions.newline();
				return;
			}
			if (key.return && (input === "" || input === "\r")) {
				// The list's footer says "Enter run", and while an entry is
				// highlighted that entry is the thing to run: the prefix that opened
				// the list is not a command — `/th` under a highlighted `/theme`
				// answers "Unknown command: /th". A bare `/` is the exception: it asks
				// for the command list, and that is the one answer Enter must keep.
				if (suggestions.length > 0 && state.text !== "/") {
					submitText(suggestions[suggestionIndex % suggestions.length][0]);
					return;
				}
				submitCurrent();
				return;
			}
			// While a suggestion list is open the arrows move through it. Recalling
			// history here would replace the half-typed command with an old prompt,
			// which is the opposite of what someone browsing commands wants.
			if (key.upArrow) {
				if (fileSuggestions.length > 0) {
					setFileIndex((i) => (i - 1 + fileSuggestions.length) % fileSuggestions.length);
				} else if (suggestions.length > 0) {
					setSuggestionIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
				} else if (!state.text.includes("\n")) {
					historyUp();
				}
				return;
			}
			if (key.downArrow) {
				if (fileSuggestions.length > 0) {
					setFileIndex((i) => (i + 1) % fileSuggestions.length);
				} else if (suggestions.length > 0) {
					setSuggestionIndex((i) => (i + 1) % suggestions.length);
				} else if (!state.text.includes("\n")) {
					historyDown();
				}
				return;
			}
			if (key.leftArrow) {
				actions.moveLeft();
				return;
			}
			if (key.rightArrow) {
				actions.moveRight();
				return;
			}
			if (key.home || (key.ctrl && input === "a")) {
				actions.moveToLineStart();
				return;
			}
			if (key.end || (key.ctrl && input === "e")) {
				actions.moveToLineEnd();
				return;
			}
			// Readline word motions and word kills. The kill ring accumulates
			// consecutive kills, so Ctrl+W Ctrl+W yanks both words back.
			if (key.meta && input === "b") {
				actions.moveWordLeft();
				return;
			}
			if (key.meta && input === "f") {
				actions.moveWordRight();
				return;
			}
			if ((key.ctrl && input === "w") || (key.meta && key.backspace)) {
				setCompletionPrefix(null);
				actions.killWordBack();
				return;
			}
			if (key.meta && input === "d") {
				setCompletionPrefix(null);
				actions.killWordForward();
				return;
			}
			if (key.ctrl && input === "k") {
				actions.killToEnd();
				return;
			}
			if (key.ctrl && input === "u") {
				actions.killToStart();
				return;
			}
			if (key.ctrl && input === "y") {
				actions.yank();
				return;
			}
			// Ctrl+_ arrives as the raw 0x1f byte on most terminals — ink only
			// treats bytes up to 0x1A as ctrl+letter. The same byte is often sent
			// for Ctrl+/, which is an acceptable alias.
			if (input === "\x1f" || (key.ctrl && input === "_")) {
				actions.undo();
				return;
			}
			if (key.backspace || key.delete) {
				// Editing invalidates the remembered prefix: the list should follow
				// what is in the buffer again. Forward-delete finally reaches the
				// hook's own delete action instead of masquerading as backspace.
				setCompletionPrefix(null);
				if (key.delete) actions.delete();
				else actions.backspace();
				return;
			}
			if (input === "\n" || (key.meta && key.return)) {
				actions.newline();
				return;
			}
			// `?` asks for the key list — but only on an empty prompt. Anywhere else
			// it is a character someone typed on purpose, in a question or a glob.
			if (input === "?" && state.text.length === 0 && onToggleHelp) {
				onToggleHelp();
				return;
			}
			// A Chinese input method translates the `/` key before the terminal sees
			// it (see IME_SLASH_LOOKALIKES): the lookalike never matches the command
			// prefix, so `/` looks dead and no list opens. At the start of an empty
			// prompt the intent can only be the command door, so the half-width form
			// is what gets stored, including when the IME committed it in one chunk
			// with the following keys; mid-buffer the character is what was typed.
			const lookalike = slashLookalike(input);
			if (lookalike !== null && state.text.length === 0) {
				setCompletionPrefix(null);
				setSuggestionIndex(0);
				const rest = Array.from(input).slice(1).join("");
				actions.insert(`/${rest}`);
				return;
			}
			if (input && !key.ctrl && !key.meta && input !== "\r") {
				setCompletionPrefix(null);
				setSuggestionIndex(0);
				actions.insert(input);
			}
		},
		{ isActive: !disabled && !hidden },
	);

	const lines = state.text.split("\n");
	const cursorLine = state.text.slice(0, state.cursor).split("\n").length - 1;
	const selected = suggestions.length > 0 ? suggestions[suggestionIndex % suggestions.length] : null;
	// The window follows the highlight: a bare `/` lists every command, and the
	// list used to stop at five rows with no way to see or reach the rest.
	const suggestionPosition = suggestions.length > 0 ? suggestionIndex % suggestions.length : 0;
	const suggestionStart = Math.max(
		0,
		Math.min(suggestionPosition - (SUGGESTION_ROWS - 1), suggestions.length - SUGGESTION_ROWS),
	);
	const visibleSuggestions = suggestions.slice(suggestionStart, suggestionStart + SUGGESTION_ROWS);
	// The list is a table, not a paragraph: one command per row, its description
	// in a column of its own. Written as `name — description` a long description
	// wrapped over three rows and a list of eight commands filled most of the
	// screen; a reader scans a table down the left edge for the command and
	// across for what it does, and the descriptions stay where they were while
	// the highlight moves. Claude Code's picker is drawn this way, and this is
	// the same shape.
	//
	// The name column is measured over every match, not only the rows on screen,
	// so turning the window does not make the descriptions shift sideways. The
	// marker is `❯ ` or two spaces; one cell of margin is kept at the right edge.
	const suggestionNameWidth = Math.min(
		SUGGESTION_NAME_MAX,
		Math.max(0, ...suggestions.map(([name]) => displayWidth(name))),
	);
	// A description gets a dozen columns to say anything; under that the list is
	// names alone rather than a column of ellipses. The name column plus the
	// marker, a two-cell gap and one cell of right margin take the rest.
	const suggestionDescriptionWidth = Math.max(0, columns - suggestionNameWidth - 5);
	const showSuggestionDescriptions = suggestionDescriptionWidth >= 12;
	// Emacs keeps no mode, so `vimMode` reads "insert" and this gate used to hide
	// every emacs region — the highlight the plan promises, switched off by the one
	// editor that has no visual mode to be in. Vim's half is unchanged: outside
	// visual there is no selection to draw.
	const sel = editor.mode === "emacs" || vimMode.startsWith("visual") ? selection : null;

	const MODE_LABEL: Record<string, string> = {
		normal: "NORMAL",
		insert: "INSERT",
		visual: "VISUAL",
		"visual-line": "V-LINE",
	};

	/**
	 * The badge's own colour, by mode, so the one word that changes as the user
	 * moves through the modes is also the one word that reads at a glance.
	 * Normal is the resting state and stays as quiet as the rest of the row;
	 * insert is where typing happens and takes the accent, and visual wears the
	 * same `selection` token its on-screen selection is already drawn in.
	 * `visual-line` is `V`'s selection — the same editing mode one granularity
	 * up, where `d`/`y`/`c` act on whole lines — so it counts as editing-ish and
	 * takes the accent. An unknown mode would be labelled `[NORMAL]` by the
	 * lookup beside this one, so it gets normal's colour: badge and label are
	 * read off the same mode and cannot disagree.
	 */
	const BADGE_COLOR: Record<string, string> = {
		normal: theme.textMuted,
		insert: theme.accent,
		visual: theme.selection,
		"visual-line": theme.accent,
	};
	const vimBadge = editor.mode === "vim" ? `[${MODE_LABEL[vimMode] ?? "NORMAL"}] ` : "";
	const modeBadge = modeLabel ? `[${modeLabel}] ` : "";
	const hint = hintLine(columns, {
		editor: editor.mode,
		vimMode,
		busy,
		canSteer,
		hasDraft: state.text.trim().length > 0,
	});
	const footerLeftWidth = displayWidth(`${vimBadge}${modeBadge}${hint}`);
	// The right-hand status is a quiet extra: keep it only when the full legend
	// and the status fit on one row, so neither wraps nor crowds the other.
	const showStatus = statusText !== undefined && columns - 2 >= footerLeftWidth + 1 + displayWidth(statusText);

	return (
		<Box flexDirection="column">
			{search && (
				// readline's own rendering: the query, then the entry it currently
				// points at. The list underneath is what readline does not have — it
				// is what turns "keep pressing Ctrl+R" into a choice.
				<Box flexDirection="column">
					<Text {...resolveTextStyle("body", "accent", theme, terminal)}>
						(reverse-i-search)`{search.query}': {matched ?? ""}
					</Text>
					{matches.length > 1 &&
						matches.map((entry, i) => {
							const isSelected = i === searchSelectionIndex(matches, search.index);
							const matchKey = `${i}\u0000${entry}`;
							return (
								<Text
									key={matchKey}
									{...(isSelected
										? resolveFocusStyle(theme, terminal)
										: resolveTextStyle("body", "default", theme, terminal))}
								>
									{isSelected ? `${theme.marks.selected} ` : "  "}
									{entry}
								</Text>
							);
						})}
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
						{matches.length === 0 ? t("tui.prompt.noMatches") : t("tui.prompt.searchHint")}
					</Text>
				</Box>
			)}
			{(slashActive || fileSuggestions.length > 0 || fileListingFailed) && (
				<Box flexDirection="column" marginBottom={0}>
					{visibleSuggestions.map(([name, description], row) => {
						const isSelected = suggestionPosition === suggestionStart + row;
						// Long names overrun the column rather than being cut: the name is
						// what the user types, and a row that pushed its description right
						// is better than a command nobody can read. That row gets the
						// columns the overrun costs it, so it still ends inside the screen.
						const nameWidth = displayWidth(name);
						const gap = " ".repeat(Math.max(2, suggestionNameWidth - nameWidth + 2));
						const room = columns - 5 - Math.max(suggestionNameWidth, nameWidth);
						const canShowDescription = showSuggestionDescriptions && room >= 12;
						const descriptionStyle = resolveTextStyle("secondary", "default", theme, terminal);
						return (
							<Box key={name} flexDirection="row">
								<Text
									{...(isSelected
										? resolveFocusStyle(theme, terminal)
										: resolveTextStyle("body", "default", theme, terminal))}
								>
									{isSelected ? `${theme.marks.selected} ${name}` : `  ${name}`}
								</Text>
								{canShowDescription ? (
									<>
										<Text {...descriptionStyle}>{gap}</Text>
										{isSelected ? (
											<AutoScrollText key={description} text={description} width={room} {...descriptionStyle} />
										) : (
											<Text {...descriptionStyle}>{truncateToWidth(description, room)}</Text>
										)}
									</>
								) : null}
							</Box>
						);
					})}
					{suggestions.length > SUGGESTION_ROWS && (
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
							{suggestionStart + 1}-{Math.min(suggestionStart + SUGGESTION_ROWS, suggestions.length)} of{" "}
							{suggestions.length}
						</Text>
					)}
					{slashActive && suggestions.length === 0 && (
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{t("tui.prompt.noMatchingCommands")}</Text>
					)}
					{fileSuggestions.map((path, i) => {
						const isSelected = fileIndex % fileSuggestions.length === i;
						return (
							<Text
								key={path}
								{...(isSelected
									? resolveFocusStyle(theme, terminal)
									: resolveTextStyle("body", "default", theme, terminal))}
							>
								{isSelected ? `${theme.marks.selected} ` : "  "}@{path}
							</Text>
						);
					})}
					{fileSuggestions.length > 0 ? (
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{t("tui.prompt.fileFooter")}</Text>
					) : fileListingFailed ? (
						<Text {...resolveTextStyle("secondary", "default", theme, terminal)}>{t("tui.prompt.fileListFailed")}</Text>
					) : suggestions.length > 0 ? (
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{t("tui.prompt.suggestionFooter")}</Text>
					) : null}
				</Box>
			)}
			{selected && state.text !== selected[0] && <Text dimColor> </Text>}
			{/* Above the prompt, where the suggestion lists go: it is a thing to
			    read and press while typing, not a modal standing over the app. */}
			{osk && (
				<OnScreenKeyboard
					pageIndex={oskPageIndex}
					cursor={oskCursor}
					shift={oskShift}
					/* `pad` here is already the connected-only bridge: the REPL stops
					   handing one over the moment the controller disconnects. */
					padHints={pad !== undefined}
				/>
			)}
			{/* Rounded, and with the shell's `>` in the margin: the box is the one
			    element on screen that is always there, and a square corner with a
			    bare line of text reads as an output log rather than something
			    waiting for a keystroke. The glyph is the accent colour and the
			    buffer is not: the cursor has one job, and this is what frames it. */}
			<Box flexDirection="column" borderStyle={boxBorderStyle(terminal)} borderColor={theme.border} paddingX={1}>
				{state.text.length === 0 ? (
					// The cursor has to be drawn here too. Falling through to the
					// placeholder alone leaves an empty prompt with no caret, so the
					// terminal looks unfocused until the first keystroke.
					<Text>
						<Text {...resolveTextStyle("body", "accent", theme, terminal)}>{"> "}</Text>
						<Text inverse>{placeholderCaret(placeholderText).caret}</Text>
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
							{placeholderCaret(placeholderText).rest}
						</Text>
					</Text>
				) : (
					lines.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: lines are plain text renders with no per-item state to preserve
						<Text key={i} {...resolveTextStyle("body", "default", theme, terminal)}>
							{/* Only the first line wears the glyph; continuation lines
							    keep its width so a multi-line draft hangs under the
							    first character rather than under the margin. */}
							<Text {...resolveTextStyle("body", "accent", theme, terminal)}>{i === 0 ? "> " : "  "}</Text>
							{i === cursorLine || (sel && sel.start < lineEndOf(state.text, i))
								? renderLineWithCursorAndSelection(state, i, cursorColumn(state.text, state.cursor, i), sel)
								: line}
						</Text>
					))
				)}
				{vimSearch && (
					// vim's own line, at the bottom of the box the way vim draws it at the
					// bottom of the screen: the separator, the pattern so far, and a block
					// caret. While it is open Enter belongs to it — it runs the search
					// instead of submitting — so the hint says what the two keys do rather
					// than leaving the level of the border the only sign anything is on.
					<Text {...resolveTextStyle("body", "default", theme, terminal)}>
						{vimSearch.forward ? "/" : "?"}
						{vimSearch.text}
						<Text inverse> </Text>
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}> Enter search · Esc cancel</Text>
					</Text>
				)}
				{editor.mode === "emacs" && emacsSearch && (
					// GNU's echo-area message, at the same place and in the same shape as
					// vim's search line: `I-search` for a forward search, `I-search
					// backward` for the other direction, and `Failing ` in front when the
					// last search found nothing (`isearch-message` keys the label off
					// `isearch-forward` and the prefix off `isearch-success`, the same two
					// fields the engine's `isearch` getter projects). The empty query is a
					// real state — just after `C-s` — and draws with the caret right after
					// the colon. No `Wrapped` suffix and no hint: the frozen state carries
					// no wrap flag, and Enter, Escape and `C-g` already belong to the
					// engine while it runs.
					<Text {...resolveTextStyle("body", "default", theme, terminal)}>
						{emacsSearch.failed ? "Failing " : ""}
						I-search{emacsSearch.direction === "backward" ? " backward" : ""}: {emacsSearch.query}
						<Text inverse> </Text>
					</Text>
				)}
			</Box>
			{/* The badges and the key list sit under the box, not in it. Inside,
			    they shared a border with the sentence being typed and grew it into
			    a three-row panel; below, the box is the writing surface and this
			    is the legend for it — the same split Claude Code's prompt uses.
			    The right-hand status shares this one row when it fits, so the
			    footer reads as a left label and a right reading, not two rows. */}
			<Box paddingX={1} flexDirection="row" justifyContent="space-between">
				{/* A plain wrapper with styled children rather than a dim Text with a
				    nested badge: ink applies a Text's `dimColor` as a transform over
				    the whole squashed line, after nested children have been styled
				    (`node_modules/ink/build/output.js` runs `transformers` per line at
				    write time over the text `squash-text-nodes.js` already coloured),
				    so a nested `dimColor={false}` cannot cancel an outer dim — the
				    badge would render dim anyway. As siblings inside this undimmed
				    wrapper, the badge's colour is the only styling it gets. */}
				<Text>
					{/* The badge is vim's alone. Emacs has no mode to name, and a line
					    saying `[EMACS]` on a modeless prompt would be the one place the
					    screen lied about it. */}
					{editor.mode === "vim" ? (
						<Text color={BADGE_COLOR[vimMode] ?? theme.textMuted} bold={vimMode !== "normal"}>
							{vimBadge}
						</Text>
					) : null}
					{/* The permission mode is a different thing from an editor mode and
					    says what it is: every row of `MODE_CHOICES` is a mode a user can
					    be *in*, so the one they are in is the fact worth having on the
					    prompt. The mode the key changes is the mode that has to be
					    visible, which is why this sits under the editor rather than in
					    the status line that collapses when the turn is idle. A sibling
					    of the dim hint rather than a run inside it: ink applies a Text's
					    `dimColor` as a transform over the whole squashed line, so only
					    text outside that Text can carry a colour of its own. */}
					{modeLabel ? (
						<Text color={modeBadgeColor(modeLabel, theme)} bold={modeLabel !== "Ask"}>
							{modeBadge}
						</Text>
					) : null}
					<Text {...resolveTextStyle("hint", "default", theme, terminal)}>{hint}</Text>
				</Text>
				{showStatus ? <Text {...resolveTextStyle("hint", "default", theme, terminal)}>{statusText}</Text> : null}
			</Box>
		</Box>
	);
});

function cursorColumn(text: string, cursor: number, lineIndex: number): number {
	const lines = text.split("\n");
	let offset = 0;
	for (let i = 0; i < lineIndex; i++) offset += lines[i].length + 1;
	return cursor - offset;
}

/**
 * `text` cut to `width` columns, ending in an ellipsis when anything was cut.
 *
 * The suggestion list keeps every description on one row, so a description
 * longer than its column is cut rather than wrapped. Cut at a code-point
 * boundary — never inside a surrogate pair — and measured the way the split
 * panes measure, so a CJK or emoji description does not spill past the row it
 * was cut for.
 */
function truncateToWidth(text: string, width: number): string {
	if (displayWidth(text) <= width) return text;
	if (width <= 0) return "";
	if (width === 1) return "…";
	let used = 0;
	let end = 0;
	for (const char of text) {
		const next = used + displayWidth(char);
		if (next > width - 1) break;
		used = next;
		end += char.length;
	}
	return `${text.slice(0, end).trimEnd()}…`;
}

function lineEndOf(text: string, lineIndex: number): number {
	const lines = text.split("\n");
	let offset = 0;
	for (let i = 0; i <= lineIndex && i < lines.length; i++) offset += lines[i].length + (i < lines.length - 1 ? 1 : 0);
	return offset;
}

/**
 * Render one line with the vim selection range and cursor position highlighted.
 * Exported for its own test: the escape codes around the caret are invisible in a
 * non-TTY frame, and where they fall is the whole of what it has to get right.
 */
export function renderLineWithCursorAndSelection(
	state: { text: string; cursor: number },
	lineIndex: number,
	cursorCol: number,
	sel: { start: number; end: number } | null,
) {
	const lines = state.text.split("\n");
	const line = lines[lineIndex] ?? "";
	let offset = 0;
	for (let i = 0; i < lineIndex; i++) offset += lines[i].length + 1;
	const lineStartPos = offset;
	const lineEndPos = offset + line.length;

	const selStart = sel ? Math.max(sel.start, lineStartPos) : -1;
	const selEnd = sel ? Math.min(sel.end, lineEndPos) : -1;
	const hasSelection = sel !== null && selEnd > selStart;

	if (!hasSelection) {
		// Cursor-only rendering.
		if (state.cursor < lineStartPos || state.cursor > lineEndPos) return line;
		const col = cursorCol;
		// The whole character under the caret, not one code unit: an emoji is two
		// of them, and highlighting the first alone puts the escape codes between
		// the halves of the pair, which the terminal receives as two broken
		// characters. `nextChar` is the engine's own boundary (pair, mark cluster).
		const next = col < line.length ? Math.min(line.length, nextChar(line, col)) : col;
		return (
			<>
				{line.slice(0, col)}
				<Text inverse>{line.slice(col, next) || " "}</Text>
				{line.slice(next)}
			</>
		);
	}

	// Selection may span multiple lines — clip to this line.
	const pieces: React.ReactNode[] = [];
	const before = line.slice(0, Math.max(0, selStart - lineStartPos));
	const midStart = Math.max(0, selStart - lineStartPos);
	const midEnd = Math.min(line.length, selEnd - lineStartPos);
	const middle = line.slice(midStart, midEnd);
	const after = line.slice(midEnd);

	pieces.push(before);
	if (state.cursor >= lineStartPos && state.cursor <= lineEndPos && state.cursor >= selStart && state.cursor < selEnd) {
		const relCursor = state.cursor - lineStartPos - midStart;
		if (relCursor >= 0 && relCursor < middle.length) {
			const nextCursor = Math.min(middle.length, nextChar(middle, relCursor));
			pieces.push(
				<Text inverse key="c">
					{middle.slice(relCursor, nextCursor)}
				</Text>,
			);
			pieces.push(middle.slice(nextCursor));
		} else {
			pieces.push(middle);
		}
	} else {
		pieces.push(
			<Text inverse key="s">
				{middle}
			</Text>,
		);
	}
	pieces.push(after);
	return pieces;
}
