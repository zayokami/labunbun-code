import type { AgentEvent, AgentSession, PermissionMode, SandboxMode } from "@labunbun/agent";
import { cycleModeChoice, describeModeChoice, type ModeChoice } from "@labunbun/agent";
import { type PadBridge, padPalette } from "@labunbun/gamepad";
import { Box, type DOMElement, measureElement, renderToString, Text, useInput, useStdout } from "ink";
import { type ComponentProps, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WHEEL_ROWS, wheelEntries, wheelMove } from "../command-wheel.ts";
import { isConPTYHost } from "../conpty.ts";
import { type EditorKind, resolveEditingMode } from "../editing-mode.ts";
import { advanceTimer, IDLE_TIMER, type TimerState } from "../elapsed.ts";
import { formatDoneLine } from "../flavor.ts";
import { footerStatusText } from "../footer-status.ts";
import { helpPanelData, helpText, suggestCommands, suggestionTable } from "../help-panel.ts";
import { useTurnTimer } from "../hooks/useTurnTimer.ts";
import { type LastNotification, type NotifyKind, notificationSequence, shouldNotify } from "../notify.ts";
import { type PadPromptHandle, type PadPromptRef, usePadAction, usePadStatus } from "../pad.ts";
import { shortcutGroups } from "../shortcuts.ts";
import type { Store } from "../store.ts";
import { useStore } from "../store.ts";
import { useTerminalCapabilities } from "../terminal-context.ts";
import { isLegacyTerminal, type TerminalCapabilities } from "../terminal-profile.ts";
import { useTerminalSize } from "../terminal-size.ts";
import { resolveTextStyle } from "../text-hierarchy.ts";
import { type Theme, ThemeContext, useTheme } from "../theme.ts";
import {
	entriesFromMessages,
	type QueuedMessage,
	reduceEvent,
	reduceStreamDeltas,
	type StreamDelta,
	type UiEntry,
	type UiState,
} from "../ui-state.ts";
import { ActivityPanel } from "./ActivityPanel.tsx";
import { CommandWheel } from "./CommandWheel.tsx";
import { ListPickerDialog } from "./ListPickerDialog.tsx";
import { EntryView, MessageList, StreamingPreview, sealCount, stripAnsi, VirtualMessageList } from "./MessageList.tsx";
import { NewYearEffect } from "./NewYearEffect.tsx";
import { PermissionDialog } from "./PermissionDialog.tsx";
import { PhraseConfirmDialog } from "./PhraseConfirmDialog.tsx";
import { PlanReviewDialog } from "./PlanReviewDialog.tsx";
import { PromptInput } from "./PromptInput.tsx";
import { QuestionDialog } from "./QuestionDialog.tsx";
import { QueuedMessages } from "./QueuedMessages.tsx";
import { ShortcutOverlay } from "./ShortcutOverlay.tsx";
import { Snowfall } from "./Snowfall.tsx";
import {
	buildConversation,
	displayWidth,
	SplitWorkspace,
	scrollWorkspace,
	splitBodySize,
	type WorkspaceScroll,
	workspaceFits,
	workspaceHeight,
} from "./SplitWorkspace.tsx";
import { StartupNotesLine, startupNotesSummary } from "./StartupNotes.tsx";
import { StatusCard } from "./StatusCard.tsx";
import { backgroundShellRow, estimateOutputTokens, StatusLine, toolSummary } from "./StatusLine.tsx";
import { SwarmStrip } from "./SwarmStrip.tsx";
import { TaskStrip } from "./TaskStrip.tsx";
import { TerminalTitle } from "./TerminalTitle.tsx";
import { TextPromptDialog } from "./TextPromptDialog.tsx";
import { jumpWatchSelection, nextWatchSelection, WatchPanel, type WatchSelection } from "./WatchPanel.tsx";
import { WelcomeBanner } from "./WelcomeBanner.tsx";

export { helpText, suggestionTable };

/**
 * Whether Ink's stdout is a terminal.
 *
 * Ink 8 types the render target as `NodeJS.WritableStream`, which does not
 * declare `isTTY` even though the real `process.stdout` carries it. The check is
 * on the stream Ink was given, not on `process.stdout`: a test or embedder can
 * render to a different one.
 */
function isTTYStream(stream: NodeJS.WritableStream): boolean {
	return (stream as { isTTY?: boolean }).isTTY === true;
}

/** Verdict from the app layer's prompt gate (UserPromptSubmit hooks). */
export interface PromptSubmitVerdict {
	block?: boolean;
	reason?: string;
	/**
	 * The gate consumed this input entirely (the "!" shell passthrough does) —
	 * it already wrote whatever belongs in the transcript, so the REPL must not
	 * push a user entry, queue the text, or prompt the model.
	 */
	handled?: true;
}

/**
 * Prompt gate result. `undefined` means "no opinion, let it through" — the
 * common case when no UserPromptSubmit hook is configured.
 */
export type PromptSubmitResult = PromptSubmitVerdict | undefined;

export interface ReplProps {
	/**
	 * Read the active session at call time. An in-app /resume swaps sessions
	 * without remounting, so holding the session in a prop would go stale.
	 */
	getSession: () => AgentSession;
	store: Store<UiState>;
	modelName: string;
	onExit: () => void;
	/**
	 * Forget Ink's recorded frame before a repaint clears the viewport directly.
	 * The mounted app supplies `instance.clear()`: together with a raw ED 0 at
	 * home it removes the old frame from Ink's log without reprinting it, so a
	 * full-height frame cannot scroll a copy of itself into history between the
	 * erase and the bounded reprint. Absent in tests, which keep the writer path.
	 */
	clearInkFrame?: () => void;
	/**
	 * App-level command handler (settings/cost/resume...). Return true when
	 * the command was consumed; false falls through to the built-ins.
	 */
	onCommand?: (text: string) => boolean;
	/**
	 * Called for every non-slash prompt the user submits, before it reaches the
	 * transcript or the model. Returning `{ block: true }` rejects the prompt.
	 */
	onSubmitText?: (text: string) => PromptSubmitResult | Promise<PromptSubmitResult>;
	/**
	 * First refusal for a line typed while a run is in flight. Return true when
	 * the app has taken the line (an @-mention routed to a band member): it is
	 * not queued behind the run, and no user entry is recorded here — the
	 * claiming path records it itself.
	 */
	onMidRunText?: (text: string) => boolean;
	/** "#" input prefix — append a memory note instead of prompting. */
	onMemoryShortcut?: (note: string) => void;
	/**
	 * Cancel the long-running command, when one is running (`/compact` is the
	 * case this exists for). Return true when the press was taken: the command
	 * runs with its own abort signal and the session is idle while it does, so
	 * neither the editor nor `session.abort()` has anything to stop.
	 */
	onCancelCommand?: () => boolean;
	/**
	 * Called after Shift+Tab moves the session's two axes, with the row it moved
	 * to. The app layer needs this to record the change: the session has no event
	 * for `setMode`, and everything `/mode` does about a change — the prompt's
	 * badge, the session file — this key has to do too.
	 */
	onModeChange?: (
		choice: ModeChoice,
		/** The pair the session was in before this key was applied. */
		previous: { mode: PermissionMode; sandbox: SandboxMode },
	) => void;
	/** Slash-command suggestions for autocomplete. */
	commandSuggestions?: Array<[string, string]>;
	/** Candidate file paths for @-mention completion in the prompt. */
	completeFiles?: (query: string) => Promise<string[]>;
	/** Context-window usage for the status line. */
	contextInfo?: { usedTokens: number; threshold: number };
	/** Prompts from earlier sessions, oldest first, for ↑ recall. */
	history?: string[];
	/** Basename of the session directory, for the terminal window title. */
	dirName?: string;
	/**
	 * The workspace root, for the welcome panel. The basename alone cannot say
	 * which checkout a greeting belongs to, and the panel has room to say it.
	 */
	cwd?: string;
	/** The build's version, for the welcome panel's title line. */
	version?: string;
	/**
	 * The controller, when there is one. Optional, and every pad-driven branch in
	 * this component is behind it: without a pad the tree renders exactly as it
	 * did before there was one.
	 */
	pad?: PadBridge;
}

/** Clear screen, clear scrollback, home cursor — the full terminal wipe. */
export const CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H";

/**
 * The wipe to send from where the app is actually running.
 *
 * A Windows console reads 3J literally: it clears the scrollback and snaps a
 * reader who had scrolled up back to the top, so one Ctrl+L costs them both
 * the history and their place. There the wipe stops at the screen; the
 * reprint that follows still replaces what is on it.
 */
export function clearScreenSequence(onWindowsConsole = isConPTYHost()): string {
	return onWindowsConsole ? CLEAR_SCREEN.replace("\x1b[3J", "") : CLEAR_SCREEN;
}

/**
 * The full-screen wipe for a resolved terminal profile. Legacy terminals do
 * not have the scrollback-erase sequence (`3J`), and some treat it literally;
 * they get the plain screen erase that VT100 already supports.
 */
export function clearScreenFor(capabilities: TerminalCapabilities, onWindowsConsole = isConPTYHost()): string {
	if (isLegacyTerminal(capabilities)) return "\x1b[2J\x1b[H";
	return clearScreenSequence(onWindowsConsole);
}

/**
 * Erase the screen where it stands: home the cursor, then erase downward.
 *
 * The wipe a resize needs. `CLEAR_SCREEN` is the wrong one there: its 2J makes
 * Windows Terminal push the viewport into the scrollback before clearing it,
 * and its 3J deletes the scrollback outright, so the reprint that follows
 * would either copy what it just saved or find nothing left above it. ED 0 from
 * home replaces the visible screen in place and leaves everything above the
 * viewport exactly where the terminal reflowed it.
 */
export const ERASE_VIEWPORT = "\x1b[1;1H\x1b[J";

/**
 * How long after the last width change the resize repaint runs.
 *
 * A drag is a stream of resize events, and each event reflows the terminal's
 * buffer under a frame ink no longer matches. Repainting on every one would
 * reprint a screenful per event; waiting for the size to settle repaints once,
 * on the layout the user stopped at.
 */
export const RESIZE_SETTLE_MS = 120;

export interface ResizeRepaintPlan {
	/** Index into `entries` the sealed reprint starts at (or `entries.length` for none). */
	from: number;
	/** The oldest reprinted entry is taller than its room and is clipped to the tail rows. */
	clip?: { rows: number; fullRows: number };
}

const entryRowCache = new WeakMap<UiEntry, { key: string; rows: number }>();

/**
 * Rows one sealed entry occupies when Ink prints it as a Static item at
 * `columns` wide. Measured with the same renderer the Static list uses, then
 * cached per immutable entry: a wrapped estimate was off by the frame's
 * height and by trailing gaps, and either error pushes the tail into history.
 */
export function entryStaticRows(entry: UiEntry, theme: Theme, columns: number, showThinking?: boolean): number {
	const key = `${columns}:${theme.name}:${showThinking === true ? 1 : 0}`;
	const cached = entryRowCache.get(entry);
	if (cached !== undefined && cached.key === key) return cached.rows;
	const output = renderToString(
		<ThemeContext.Provider value={theme}>
			<EntryView entry={entry} showThinking={showThinking} />
		</ThemeContext.Provider>,
		{ columns },
	);
	const rows = output.split("\n").length;
	entryRowCache.set(entry, { key, rows });
	return rows;
}

/**
 * Which tail of the sealed transcript a resize repaint prints back and whether
 * the oldest entry has to be clipped.
 *
 * The reprint may only use the rows the live frame leaves free. From newest to
 * oldest, whole entries are taken while they fit; the first entry that does not
 * fit is clipped to the remaining rows and shows its tail (its own bottom
 * lines), which is the part a screenful ending at the frame would show. Any
 * more than that would scroll the top of the reprint into the terminal's
 * scrollback — where the same rows already are — and every resize would leave
 * another copy. The two reserved rows cover the frame's trailing newline and
 * the Static separator so the fit is conservative.
 */
export function planResizeRepaint(
	entries: UiEntry[],
	theme: Theme,
	columns: number,
	rows: number,
	frameHeight: number,
	showThinking?: boolean,
): ResizeRepaintPlan {
	const sealed = sealCount(entries);
	const available = Math.max(0, Math.floor(rows) - Math.max(0, Math.ceil(frameHeight)) - 2);
	if (available <= 0 || sealed === 0) return { from: entries.length };
	let remaining = available;
	let from = sealed;
	let clip: { rows: number; fullRows: number } | undefined;
	for (let index = sealed - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry === undefined) break;
		const cost = entryStaticRows(entry, theme, columns, showThinking);
		if (cost <= remaining) {
			remaining -= cost;
			from = index;
			continue;
		}
		if (remaining > 0) {
			from = index;
			clip = { rows: remaining, fullRows: cost };
		}
		break;
	}
	return clip === undefined ? { from } : { from, clip };
}

/** Double-press window for the idle Ctrl+C exit confirmation. */
export const CTRL_C_EXIT_WINDOW_MS = 2000;

/**
 * True when a second Ctrl+C inside the window should exit. Pure so the
 * two-press rule is testable without rendering the REPL.
 */
export function ctrlCShouldExit(lastAt: number, now: number, windowMs = CTRL_C_EXIT_WINDOW_MS): boolean {
	return lastAt > 0 && now - lastAt <= windowMs;
}

/** The width a transcript row is measured at, kept above the point where a
 * line wraps once per word and every row estimate becomes a dozen. */
const TRANSCRIPT_MEASURE_FLOOR = 20;

/** Rows of plain text at a given width, counting explicit newlines. */
function textRowCount(text: string, columns: number): number {
	const width = Math.max(TRANSCRIPT_MEASURE_FLOOR, columns - 2);
	let rows = 0;
	for (const line of stripAnsi(text).split("\n")) {
		rows += Math.max(1, Math.ceil(displayWidth(line) / width));
	}
	return rows;
}

/**
 * Rows one entry is expected to occupy on the transcript screen.
 *
 * An estimate, not a measurement: the cost here is layout, and the answer is
 * whether the screen can afford another entry, so being a row over is safe and
 * being a row under only lets one extra entry through. Markdown can add a row
 * to a block, which is why every entry also pays one for its gap.
 */
export function transcriptEntryRows(entry: UiEntry, columns: number): number {
	if (entry.kind === "toolUse") {
		// The call line, its result (one row while the tool is still running),
		// and the gap under the entry.
		return 1 + (entry.resultText === undefined ? 1 : textRowCount(entry.resultText, columns)) + 1;
	}
	return textRowCount(entry.text, columns) + 1;
}

/**
 * The entries the transcript screen can afford to draw.
 *
 * The screen used to take the last `maxEntries` entries and hand each of them
 * to Ink with `full`; an answer or a tool result can be hundreds of rows, so
 * twenty-five entries could mean thousands of rows of layout for a window that
 * fits twenty. This walks back from `end` until the row budget is spent. The
 * newest entry is always kept, however tall it is — it is what the reader
 * opened the screen for — and the frame cap clips the part that does not fit.
 */
export function transcriptWindowEntries(
	entries: UiEntry[],
	end: number,
	maxEntries: number,
	rowBudget: number | undefined,
	columns: number,
): UiEntry[] {
	const floor = Math.max(0, end - maxEntries);
	if (rowBudget === undefined) return entries.slice(floor, end);
	let rows = 0;
	let from = end;
	for (let i = end - 1; i >= floor; i--) {
		const cost = transcriptEntryRows(entries[i], columns);
		if (from < end && rows + cost > rowBudget) break;
		rows += cost;
		from = i;
	}
	return entries.slice(from, end);
}

/**
 * The live answer, subscribed to where it is drawn.
 *
 * The REPL used to select `streamingText` itself, so every delta re-rendered
 * the whole screen — prompt, dialogs, watch panel — to append a token to one
 * preview, and Ink laid the whole tree out again for it. The text is read here
 * instead: a delta repaints this box and the status estimate, not their
 * siblings. The REPL keeps only the boolean that decides whether the greeting
 * still belongs on screen.
 */
const LiveStreamingPreview = memo(function LiveStreamingPreview({ store }: { store: Store<UiState> }) {
	const text = useStore(store, (s) => s.streamingText);
	return <StreamingPreview text={text} />;
});

/** The transcript follows live tool output itself, so a fast command does not rerender the REPL. */
const LiveVirtualMessageList = memo(function LiveVirtualMessageList({
	store,
	...props
}: Omit<ComponentProps<typeof VirtualMessageList>, "liveOutputs"> & { store: Store<UiState> }) {
	const liveOutputs = useStore(store, (s) => s.liveOutputs);
	return <VirtualMessageList {...props} liveOutputs={liveOutputs} />;
});

/** The split pane reads the same streaming fields at its own boundary. */
const LiveSplitWorkspace = memo(function LiveSplitWorkspace({
	store,
	...props
}: Omit<ComponentProps<typeof SplitWorkspace>, "streamingText" | "thinkingText" | "liveOutputs"> & {
	store: Store<UiState>;
}) {
	const streamingText = useStore(store, (s) => s.streamingText);
	const thinkingActive = useStore(store, (s) => s.thinkingText !== "");
	const liveOutputs = useStore(store, (s) => s.liveOutputs);
	const terminal = useTerminalCapabilities();
	return (
		<SplitWorkspace
			{...props}
			streamingText={streamingText}
			thinkingText={thinkingActive ? (terminal.unicodeGlyphs ? "▸" : ">") : ""}
			liveOutputs={liveOutputs}
		/>
	);
});

/**
 * The status row's estimate and elapsed clock follow the stream without
 * re-rendering the REPL. The clock used to live in the REPL and woke the whole
 * screen every 500 ms during a turn; here its ticks repaint only this row.
 */
const LiveStatusLine = memo(function LiveStatusLine({
	store,
	frozen,
	...props
}: Omit<ComponentProps<typeof StatusLine>, "outputEstimate" | "elapsedMs"> & {
	store: Store<UiState>;
	frozen: boolean;
}) {
	const outputLength = useStore(store, (s) => s.streamingText.length);
	const elapsedMs = useTurnTimer({ busy: props.phase !== "idle", frozen });
	return <StatusLine {...props} elapsedMs={elapsedMs} outputEstimate={estimateOutputTokens(outputLength)} />;
});

export function REPL({
	getSession,
	store,
	modelName: modelNameProp,
	onExit,
	clearInkFrame,
	onCommand,
	onSubmitText,
	onMidRunText,
	onMemoryShortcut,
	onCancelCommand,
	onModeChange,
	commandSuggestions,
	completeFiles,
	history,
	dirName = "",
	cwd,
	version,
	pad,
}: ReplProps) {
	const terminal = useTerminalCapabilities();
	const entries = useStore(store, (s) => s.entries);
	const startupNotes = useStore(store, (s) => s.startupNotes);
	// Only whether a stream is in flight is read at this level. The text
	// itself is subscribed to by the components that draw it (see `Live*`
	// above), so a delta does not reconcile the prompt and the overlays.
	const streaming = useStore(store, (s) => s.streamingText !== "");
	const statusPhase = useStore(store, (s) => s.statusPhase);
	const dialog = useStore(store, (s) => s.dialog);
	const question = useStore(store, (s) => s.question);
	const planReview = useStore(store, (s) => s.planReview);
	const picker = useStore(store, (s) => s.picker);
	const phraseConfirm = useStore(store, (s) => s.phraseConfirm);
	const textPrompt = useStore(store, (s) => s.textPrompt);
	const contextInfo = useStore(store, (s) => s.contextInfo);
	const costUsd = useStore(store, (s) => s.costUsd);
	const contextActivity = useStore(store, (s) => s.contextActivity);
	const contextActivitySince = useStore(store, (s) => s.contextActivitySince);
	const contextActivityCancellable = useStore(store, (s) => s.contextActivityCancellable);
	const retry = useStore(store, (s) => s.retry);
	const statusCard = useStore(store, (s) => s.statusCard);
	// The card prints the model and the context reading in full. The idle row
	// directly above it printed the same two facts in abbreviated form, so an
	// open card turned one report into two rows that could even disagree — the
	// row in percent free, the card in percent used. While the turn is idle and
	// no compaction is running, the card is the whole report. A running turn
	// keeps its row: that one carries the clock and the spinner, which the card
	// does not.
	const cardOwnsTheRow = statusCard !== null && statusPhase === "idle" && !contextActivity;
	const activity = useStore(store, (s) => s.activity);
	const backgroundShells = useStore(store, (s) => s.backgroundShells);
	// The watch panel's other two stops, published by the app layer on the same
	// poll as the shells — the REPL is a routing layer for them, the same way it
	// is for `backgroundShells`.
	const watchSubagentLines = useStore(store, (s) => s.watchSubagentLines);
	const watchStatusLines = useStore(store, (s) => s.watchStatusLines);
	const shellRow = backgroundShellRow(backgroundShells);
	const tasks = useStore(store, (s) => s.tasks);
	const swarm = useStore(store, (s) => s.swarm);
	const pendingTools = useStore(store, (s) => s.pendingTools);
	const queued = useStore(store, (s) => s.queued);
	// From the store, not a prop: `/vim` flips it while the app is running, and
	// the editor, `/help` and the key-list overlay all have to agree.
	// Selected as primitives and combined here, not selected as the combined
	// answer: `useStore` compares by identity, and `resolveEditingMode` returns a
	// fresh object, so a selector returning it would re-render on every write to
	// the store rather than only on a change of editor.
	const vim = useStore(store, (s) => s.vim);
	const emacs = useStore(store, (s) => s.emacs);
	const snowOn = useStore(store, (s) => s.snow);
	const fireworksOn = useStore(store, (s) => s.fireworks);
	const editor = resolveEditingMode({ vimMode: vim, emacsMode: emacs });
	// Ctrl+L wipes the screen the sealed transcript was printed onto; this is the
	// stamp that says so, and it rides along in the list's key.
	const paint = useStore(store, (s) => s.paint);
	// Where that repaint starts. Zero for a deliberate wipe; a resize writes the
	// first entry a screenful would show, so the reprint stops there.
	const paintFrom = useStore(store, (s) => s.paintFrom);
	const paintClip = useStore(store, (s) => s.paintClip);
	// The palette the sealed rows were printed with. Equal to the context theme
	// except while the picker is previewing, when the transcript above still
	// carries this one — and that is what the list's key reads, so reviewing
	// themes cannot reprint the transcript on every arrow press.
	const themeCommit = useStore(store, (s) => s.themeCommit);
	// The permission mode, read from the store for the same reason `vim` is: the
	// app layer's `/mode` writes it, and there is no event to subscribe to.
	const modeLabel = useStore(store, (s) => s.modeLabel);
	// Read from the live session: a mode change always writes `modeLabel`
	// first, so this render is the one where the sandbox axis is current too.
	const footerStatus = footerStatusText({ sandbox: getSession().sandbox, context: contextInfo, costUsd });
	const thinkingExpanded = useStore(store, (s) => s.thinkingExpanded);
	/**
	 * Shift+Tab: one step up the escalation, and the label follows.
	 *
	 * The mode is read off the session and the label written back to the store
	 * **in the same handler**, because the store is a copy: leaving them to two
	 * places is how a prompt ends up naming `Ask` while the session runs `Agent`,
	 * and that is the exact lie this whole path exists to stop telling. `/mode`
	 * writes the pair through the app handle for the same reason.
	 */
	const cycleMode = useCallback(() => {
		const session = getSession();
		// YOLO's brake. The first Shift+Tab while it is on only exits YOLO: the
		// key must not both disarm the widest posture and move to the next row,
		// or the user would have to predict where they land to know whether they
		// stopped. No mode changed, so the label goes back to the underlying
		// pair's own name and nothing is recorded.
		if (session.yolo) {
			session.disableYolo();
			store.set((s) => ({
				...s,
				modeLabel: describeModeChoice(session.permissionMode, session.sandbox),
			}));
			return;
		}
		const previous = { mode: session.permissionMode, sandbox: session.sandbox };
		const next = cycleModeChoice(previous);
		session.setMode(next.mode, next.sandbox);
		store.set((s) => ({ ...s, modeLabel: next.label }));
		// Told as well as shown. `/mode` records the change on the way to the same
		// place; this key is the other way both axes move, and a session file that
		// only knew about the typed route would forget the keyed one. The pair the
		// session left goes with it: by the time the app layer hears about the
		// press the session is already on the new row, and a plan entered here has
		// to remember what it replaced.
		onModeChange?.(next, previous);
	}, [getSession, store, onModeChange]);
	const modelName = useStore(store, (s) => s.modelName) || modelNameProp;
	const thinkingLevel = useStore(store, (s) => s.thinkingLevel);
	const sessionTitle = useStore(store, (s) => s.sessionTitle);
	// Ink's own writer, not `process.stdout`: it knows where the frame it drew is,
	// so it can take it down and put it back around whatever we write.
	const { stdout, write: writeStdout } = useStdout();
	// A repaint starts from a blank viewport. With Ink's clear hook available,
	// forget the frame and write the ED 0 sequence directly — the writer's
	// restore step would reprint the old frame at the top of the erased screen,
	// and a frame at the cap (rows - 1) scrolls a duplicate line into history on
	// its trailing newline before the bounded reprint lands.
	const clearViewportForRepaint = useCallback(
		(sequence: string): void => {
			if (clearInkFrame !== undefined) {
				clearInkFrame();
				stdout.write(sequence);
			} else {
				writeStdout(sequence);
			}
		},
		[clearInkFrame, stdout, writeStdout],
	);
	// One row short of the viewport, and not one row more.
	//
	// Ink treats a frame that reaches the bottom of the terminal as fullscreen:
	// it clears the screen and prints every sealed row again, because it cannot
	// know which of those rows the clear took off the visible screen. On a
	// ConPTY host that clear also has its scrollback erase removed (see
	// `conpty.ts`), so each reprint of the sealed rows lands *above* the last
	// one — the transcript is copied into the scrollback once per frame while
	// the frame stays tall. Capping the frame keeps ink on its incremental
	// erase-and-redraw path, where sealed rows are written exactly once.
	//
	// `flex-end` keeps the newest rows when the content is taller than the cap:
	// the oldest live rows are the ones clipped, never the prompt or a dialog's
	// buttons. The non-TTY fallback leaves tests and pipes uncapped.
	const { rows: windowRows, columns: windowColumns } = useTerminalSize();
	const frameCap = isTTYStream(stdout) && windowRows > 1 ? windowRows - 1 : undefined;
	// A dialog is the user deciding, not the model working. The clock stops while
	// one is open, so a turn that spent two minutes waiting on an approval does
	// not go on to report those two minutes as its own work.
	// All three overlays mean the same thing: the run is stopped until the user
	// answers. The clock, the title and the notification all read it from here so
	// a new overlay cannot be added to one and forgotten in another.
	const awaitingUser =
		dialog !== null ||
		question !== null ||
		planReview !== null ||
		picker !== null ||
		phraseConfirm !== null ||
		textPrompt !== null;
	/** A key pressed now would land mid-turn, so the prompt's keys change meaning. */
	const busy = statusPhase !== "idle";
	/**
	 * Whether the running turn will call the model again — tools are executing,
	 * so a steered message has somewhere to land. Without this Enter would queue
	 * while promising to steer.
	 */
	const canSteer = pendingTools.length > 0;
	/** Keys for the queued-message previews; text alone can repeat. */
	const queuedIdRef = useRef(0);
	// Idle Ctrl+C confirmation state: the timestamp of the first press and the
	// hint line shown until the window lapses.
	const lastCtrlCAtRef = useRef(0);
	const ctrlCTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [ctrlCHint, setCtrlCHint] = useState(false);
	// The watch panel's open state, and only that: what it draws comes from the
	// store's `backgroundShells`, so there is no second copy of the shells to keep
	// in step. It is kept — not remounted — across a visit to the transcript, so a
	// panel left open is a panel still open when the screen closes. Declared here,
	// above the submit handlers, because sending a message is also an instruction
	// to return the split to the tail.
	const [watchOpen, setWatchOpen] = useState(false);
	// Which stop of the ring the panel is on; `null` is the automatic shell the
	// panel picks by itself until the first Ctrl+V. Kept across a close and a
	// reopen, like the open state itself.
	const [watchSelection, setWatchSelection] = useState<WatchSelection | null>(null);
	// The split view's scroll position. `null` follows the newest entry; a value
	// pins the pane to an entry index so output arriving below cannot slide the
	// page out from under a reader. See `scrollWorkspace`.
	const [workspaceScroll, setWorkspaceScroll] = useState<WorkspaceScroll | null>(null);
	/** Escape routing into the prompt editor — see the Esc branch below. */
	const escapeRef = useRef<(() => boolean) | null>(null);
	/** The same hand-off for the pad: the editor claims what it can use. */
	const padRef: PadPromptRef = useRef<PadPromptHandle | null>(null);
	const padStatus = usePadStatus(pad);
	/**
	 * The bridge as the screen should hear it, which is only while a controller
	 * is actually connected.
	 *
	 * The bridge itself exists for the whole run — `/gamepad on` has to reach a
	 * mounted tree — and the gamepad is off by default, so "a bridge is here" is
	 * not the same claim as "a controller is in hand". Every surface that draws
	 * a button hint takes this one instead: a dialog offering ✕/○ over a machine
	 * with no pad names keys that do nothing, and it says so on the first screen
	 * a user ever sees. A pad that connects mid-session gains its hints, and one
	 * that goes away loses them, off the same status subscription.
	 */
	const connectedPad = padStatus?.phase === "connected" ? pad : undefined;
	/** The command wheel: the app's commands and the user's phrases, one press away. */
	const [wheelOpen, setWheelOpen] = useState(false);
	const [wheelIndex, setWheelIndex] = useState(0);
	// One table for the prompt's completion, the `?` overlay, the pad wheel and
	// `/help`. Before this, only `/help` merged the REPL's own commands, so
	// `/he` completed to `/help-uganda` and the wheel had no `/exit`.
	const suggestions = useMemo(() => suggestionTable(commandSuggestions), [commandSuggestions]);
	const wheel = useMemo(() => wheelEntries(suggestions, pad?.phrases ?? []), [suggestions, pad]);

	useEffect(
		() => () => {
			if (ctrlCTimerRef.current) clearTimeout(ctrlCTimerRef.current);
		},
		[],
	);

	/**
	 * A terminal reflow is not a repaint ink can do.
	 *
	 * Windows Terminal re-wraps its whole buffer when the width changes, so the
	 * rows ink drew at the old width are not the rows it thinks it is looking
	 * at. Its next erase counts the logical lines it last drew and stops above
	 * them, leaving the head of the old frame — the greeting, the key list — on
	 * screen while it prints the new frame underneath; on a restored window
	 * every drag event can leave another copy. Ink only handles the direction it
	 * can see (a width decrease, with an erase measured in the old lines), and
	 * neither count survives a reflow.
	 *
	 * So take the screen back once the size settles: erase the viewport in place
	 * and repaint the tail of the transcript, which is the part the erase takes
	 * off the screen. Everything above the frame was reflowed by the terminal
	 * and is still in its scrollback; printing it again would copy the transcript
	 * into the history. A height change is not a reflow — ink's frame is
	 * re-laid out and erased by a count that still matches — so it is not ours.
	 */
	const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// The live frame's measured height: the resize reprint may fill the viewport
	// only up to the rows the frame itself leaves free, or the terminal scrolls
	// the excess into history and the transcript tail appears twice.
	const rootRef = useRef<DOMElement | null>(null);
	const lastColumnsRef = useRef(windowColumns);
	const windowColumnsRef = useRef(windowColumns);
	const windowRowsRef = useRef(windowRows);
	windowColumnsRef.current = windowColumns;
	windowRowsRef.current = windowRows;
	// What the transcript list is fed, and whether the split owns the screen.
	// Both are written later in the render pass (see `liveListEntries`), but the
	// settle timer runs after it, so it reads the values of the frame it belongs
	// to. The list can be a frozen snapshot while the split is up, and a repaint
	// has to slice that array, not the live one.
	const listEntriesRef = useRef<UiEntry[]>(entries);
	const splitActiveRef = useRef(false);
	useEffect(() => {
		const previous = lastColumnsRef.current;
		lastColumnsRef.current = windowColumns;
		if (previous === windowColumns || !isTTYStream(stdout)) return;
		if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
		resizeTimerRef.current = setTimeout(() => {
			resizeTimerRef.current = null;
			if (!isTTYStream(stdout)) return;
			// Forget Ink's frame and erase the viewport in place; the store
			// update below reprints a bounded screenful and the live frame from
			// the top. No old frame is restored in between, so a full-height
			// frame cannot push a line into history.
			clearViewportForRepaint(ERASE_VIEWPORT);
			const state = store.get();
			const columns = windowColumnsRef.current;
			const rows = windowRowsRef.current;
			const list = listEntriesRef.current;
			// A split owns the screen: the panes are part of the frame, which the
			// store update redraws, and the transcript behind them is a frozen
			// snapshot whose screenful is not what was erased. Reprinting it would
			// push history between the scrollback and the panes.
			const frameHeight = rootRef.current === null ? 0 : Math.max(0, Math.ceil(measureElement(rootRef.current).height));
			const plan: ResizeRepaintPlan =
				splitActiveRef.current || columns === undefined || rows === undefined
					? { from: list.length }
					: planResizeRepaint(list, state.theme, columns, rows, frameHeight, state.thinkingExpanded);
			store.set((s) => {
				const nextPaint = s.paint + 1;
				return {
					...s,
					paint: nextPaint,
					paintFrom: plan.from,
					paintClip: plan.clip === undefined ? undefined : { paint: nextPaint, ...plan.clip },
				};
			});
		}, RESIZE_SETTLE_MS);
		return () => {
			if (resizeTimerRef.current) {
				clearTimeout(resizeTimerRef.current);
				resizeTimerRef.current = null;
			}
		};
	}, [windowColumns, stdout, store, clearViewportForRepaint]);

	// Desktop notifications, on the two edges where the user is likely to be
	// looking at another window: a run ending, and a dialog opening. Coalescing
	// keeps a completion from burying the approval request that preceded it.
	const wasBusyRef = useRef(false);
	const wasBlockedRef = useRef(false);
	const lastNotifyRef = useRef<LastNotification | null>(null);
	useEffect(() => {
		const notify = (kind: NotifyKind, message: string): void => {
			// Ink 7 reports nothing about terminal focus — no `Key` field, no hook,
			// no kitty flag — so there is no way to tell whether anyone is looking.
			// Guessing would either ring during focused work or stay silent while
			// the user waits; notifying and coalescing is the honest default.
			if (!process.stdout.isTTY) return;
			const now = Date.now();
			if (!shouldNotify(kind, lastNotifyRef.current, now)) return;
			lastNotifyRef.current = { kind, at: now };
			const sequence = notificationSequence(message, process.env, terminal);
			if (sequence) process.stdout.write(sequence);
		};

		const busy = statusPhase !== "idle";
		if (busy) {
			wasBusyRef.current = true;
		} else if (wasBusyRef.current) {
			wasBusyRef.current = false;
			notify("complete", "labunbun: turn complete");
		}

		// Only the opening edge: a second dialog replacing the first is the same
		// interruption, and the terminal already rang for it.
		if (dialog !== null && !wasBlockedRef.current) notify("action", `labunbun: approval needed for ${dialog.toolName}`);
		wasBlockedRef.current = dialog !== null;
	}, [statusPhase, dialog, terminal]);

	/**
	 * What the app is doing, in the user's hands: the lightbar's colour and the
	 * buzz that follows it.
	 *
	 * Only the app's own two facts travel this way. The battery is the pad's to
	 * know — the service reads it off the reports and puts it back into the same
	 * signal — so a screen cannot tell the lightbar about a battery it has only
	 * heard about second-hand.
	 */
	useEffect(() => {
		pad?.setFeedback({ phase: busy ? "busy" : "idle", awaiting: awaitingUser });
	}, [pad, busy, awaitingUser]);

	/**
	 * The same news for the lightbar's colours.
	 *
	 * A theme change repaints the screen, and the bar in the user's hand is part
	 * of the screen: `/theme` from the couch would otherwise leave it glowing in
	 * the palette they just left. The theme object is the dependency, so this
	 * fires when the theme really changed and not on every render.
	 */
	const theme = useTheme();
	useEffect(() => {
		pad?.setPalette(padPalette({ accent: theme.accent, alert: theme.permission }));
	}, [pad, theme]);

	/**
	 * Queue or steer a message into the running turn.
	 *
	 * The transcript entry goes in now rather than at delivery: it is what the
	 * user did, and waiting for the turn boundary would leave the screen silent
	 * about a keystroke they just made. `queued` is what carries the part they
	 * cannot see — that it has not been sent yet.
	 */
	const enqueue = useCallback(
		(text: string, mode: QueuedMessage["mode"]) => {
			// Sending is also "show me the tail": a split left scrolled back would
			// hide the message just written and the answer to it.
			setWorkspaceScroll(null);
			const session = getSession();
			queuedIdRef.current += 1;
			store.set((s) => ({ ...s, queued: [...s.queued, { id: `q${queuedIdRef.current}`, text, mode }] }));
			if (mode === "steer") session.steer(text);
			else session.followUp(text);
		},
		[getSession, store],
	);

	const sendMidRun = useCallback(
		(text: string, mode: QueuedMessage["mode"]) => {
			// Same rule as an ordinary submit: sending something dismisses the
			// status card, which is a snapshot the new work has invalidated.
			store.set((s) => (s.statusCard ? { ...s, statusCard: null } : s));
			// A line the app claims mid-run (an @-mention for a band) is not a
			// message for this session: nothing is queued or recorded here — the
			// claiming path records it itself, and a half-recorded copy would be a
			// second source of truth for the same keystroke.
			if (onMidRunText?.(text)) return;
			store.set((s) => ({
				...s,
				entries: [...s.entries, { kind: "user" as const, text, steered: mode === "steer" }],
			}));
			enqueue(text, mode);
		},
		[enqueue, onMidRunText, store],
	);

	/**
	 * Escape during a run, with something typed: stop the run, then send it.
	 *
	 * `abort()` only asks the run to stop — the session stays "running" until the
	 * loop unwinds, and `prompt()` throws while it does. So the send waits for
	 * this run's own `agent_end`, which is the event that means the session is
	 * free again. If it was already free (an abort a moment earlier), there is
	 * nothing to wait for.
	 *
	 * One pending send per session, and the second Esc joins it. Two listeners on
	 * the same `agent_end` would both fire: the first `prompt()` starts a run, the
	 * second one throws "already running" — at a fire-and-forget call site with no
	 * process-wide handler, that rejection takes the app down with work still
	 * running.
	 */
	const pendingInterruptSendRef = useRef<{ text: string } | null>(null);
	const queueMidRun = useCallback((text: string) => sendMidRun(text, "queue"), [sendMidRun]);
	const steerMidRun = useCallback((text: string) => sendMidRun(text, "steer"), [sendMidRun]);

	const interruptAndSend = useCallback(
		(text: string) => {
			const session = getSession();
			store.set((s) => ({ ...s, entries: [...s.entries, { kind: "user" as const, text, steered: true }] }));
			const reportFailedSend = (error: unknown): void => {
				store.set((s) => ({
					...s,
					entries: [
						...s.entries,
						{
							kind: "info" as const,
							text: `Could not send that message: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
				}));
			};
			const pending = pendingInterruptSendRef.current;
			if (pending) {
				// Both lines were typed before the run let go; they were separate
				// submissions, and one prompt carrying both is still both of them.
				pending.text = `${pending.text}\n${text}`;
				return;
			}
			session.abort();
			if (!session.isRunning) {
				void session.prompt(text).catch(reportFailedSend);
				return;
			}
			const send = { text };
			pendingInterruptSendRef.current = send;
			const unsubscribe = session.on((event) => {
				if (event.type !== "agent_end") return;
				unsubscribe();
				pendingInterruptSendRef.current = null;
				// Another path may have started a run while this abort unwound. The
				// message still belongs after that run, not inside it.
				if (session.isRunning) session.followUp(send.text);
				else void session.prompt(send.text).catch(reportFailedSend);
			});
		},
		[getSession, store],
	);

	const handleSubmit = useCallback(
		(text: string) => {
			const trimmed = text.trim();
			// Sending returns a scrolled split to the tail for the same reason a
			// mid-run send does: the reply belongs where the reader is looking.
			setWorkspaceScroll(null);
			// Anything the user sends dismisses the status card: it is a snapshot of
			// the moment it was asked for, and the work they are about to start
			// invalidates it. Clearing before dispatch is also what lets `/status`
			// replace an open card rather than stack one behind it.
			store.set((s) => (s.statusCard ? { ...s, statusCard: null } : s));
			if (trimmed.startsWith("/")) {
				if (onCommand?.(trimmed)) return;
				handleCommand(trimmed, { store, modelName, onExit, commandSuggestions: suggestions, editor: editor.mode });
				return;
			}
			if (trimmed.startsWith("#")) {
				onMemoryShortcut?.(trimmed.slice(1).trim());
				return;
			}
			// The submit gate may be async (UserPromptSubmit hooks shell out), so
			// the prompt is held until it reports back. A blocked prompt never
			// reaches the transcript or the model.
			const reportFailedSend = (error: unknown): void => {
				store.set((s) => ({
					...s,
					entries: [
						...s.entries,
						{
							kind: "info" as const,
							text: `Could not send that message: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
				}));
			};
			void (async () => {
				let verdict: PromptSubmitResult;
				try {
					verdict = await onSubmitText?.(text);
				} catch (error) {
					// A failing gate must not silently swallow the prompt, but the
					// failure has to be visible rather than disappearing.
					store.set((s) => ({
						...s,
						entries: [
							...s.entries,
							{
								kind: "info" as const,
								text: `Prompt check failed: ${error instanceof Error ? error.message : String(error)}`,
							},
						],
					}));
					verdict = undefined;
				}
				if (verdict?.block) {
					store.set((s) => ({
						...s,
						entries: [
							...s.entries,
							{ kind: "user", text: trimmed },
							{ kind: "error", text: verdict?.reason ?? "Prompt blocked by UserPromptSubmit hook" },
						],
					}));
					return;
				}
				if (verdict?.handled) return;
				const session = getSession();
				store.set((s) => ({ ...s, entries: [...s.entries, { kind: "user", text: trimmed }] }));
				if (session.isRunning) {
					// The key handler in PromptInput owns this during a run; landing
					// here means the session went busy before the store heard about
					// it. The entry is already in; only the queueing is left.
					enqueue(text, "queue");
					return;
				}
				void session.prompt(text).catch(reportFailedSend);
			})();
		},
		[
			getSession,
			store,
			modelName,
			onExit,
			onCommand,
			onSubmitText,
			onMemoryShortcut,
			suggestions,
			editor.mode,
			enqueue,
		],
	);

	const [shortcutsOpen, setShortcutsOpen] = useState(false);
	const openShortcuts = useCallback(() => setShortcutsOpen(true), []);
	const [transcriptMode, setTranscriptMode] = useState(false);
	const [transcriptOffset, setTranscriptOffset] = useState(0);
	// The wheel can be closed from the keyboard, and closes itself when its
	// opener goes away or the transcript takes the screen.
	useEffect(() => {
		if (transcriptMode) setWheelOpen(false);
	}, [transcriptMode]); // Entries on the transcript screen, and entries a page key moves by. On a TTY
	// the frame is capped (see `frameCap`), so the window is what fits under the
	// cap — measured in rows, because one tool result can be taller than the
	// screen — and a page moves ten entries, never past what is on screen: a
	// step bigger than the window would skip entries that were never shown.
	const transcriptWindow = frameCap === undefined ? 25 : Math.max(1, Math.min(25, Math.floor((frameCap - 1) / 2)));
	// The entry window is a ceiling on how many rows each entry may take, not
	// how many entries the screen draws: a tool result can be hundreds of rows,
	// and twenty-five of them were being laid out for a window that fits twenty.
	// One row of the cap belongs to the footer line.
	const transcriptRowBudget = frameCap === undefined ? undefined : Math.max(1, frameCap - 1);
	const windowSize = Math.min(entries.length, transcriptWindow);
	const end = Math.max(windowSize, entries.length - transcriptOffset);
	const windowEntries = transcriptWindowEntries(
		entries,
		end,
		transcriptWindow,
		transcriptRowBudget,
		windowColumns ?? 80,
	);
	const start = end - windowEntries.length;
	// A page is ten entries, or everything the row budget put on screen when
	// that is fewer: a step past the window would skip entries never shown.
	const transcriptPage = Math.max(1, Math.min(10, windowEntries.length));
	// The split view's scroll position as the pane sees it. A pinned `end` is an
	// index into `entries`, not a distance from the newest: entries appended
	// below must not slide the page out from under a reader. `total` at pin time
	// is the baseline for the "N new" badge. `Ctrl+T` opens the view; on a wide
	// enough terminal that view is the two columns, paged with PgUp/PgDn.
	const workspaceTotal = entries.length;
	const workspaceAnchor = workspaceScroll !== null && workspaceScroll.end <= workspaceTotal ? workspaceScroll : null;
	const workspaceOffset = workspaceAnchor === null ? 0 : Math.max(0, workspaceTotal - workspaceAnchor.end);
	const workspaceNewBelow = workspaceAnchor === null ? 0 : Math.max(0, workspaceTotal - workspaceAnchor.total);
	// An anchor from before a `/clear` names an entry that is no longer there.
	// Treated as "follow" for the frame above, and cleared here so it cannot
	// come back to life when the conversation grows past the old index.
	useEffect(() => {
		if (workspaceScroll !== null && workspaceScroll.end > entries.length) setWorkspaceScroll(null);
	}, [entries.length, workspaceScroll]);
	// What the terminal can hold. `windowRows` is undefined under the test
	// harness and on some hosts, so 24 is the same fallback the transcript
	// screen uses; the split appears only where both panes stay readable.
	const workspaceColumns = windowColumns ?? 80;
	const workspaceRowCount = windowRows ?? 24;
	// The rows the split must not spend: the queued-message previews (a hint, up
	// to three rows, and a `+N more`) and the Ctrl+C confirmation. They live below
	// the panes in the same frame, so the panes shrink by exactly what they cost —
	// and if the panes would fall below a readable height, the split gives way to
	// the ordinary layout for as long as the queue is there.
	const queuedRows = queued.length === 0 ? 0 : 1 + Math.min(queued.length, 3) + (queued.length > 3 ? 1 : 0);
	const splitReserve = queuedRows + (ctrlCHint ? 1 : 0);
	const splitHeight = Math.max(0, workspaceHeight(workspaceRowCount) - splitReserve);
	const splitActive = watchOpen && workspaceFits(workspaceColumns, workspaceRowCount - splitReserve);
	// A dialog, a question, a picker or a card takes the frame. The split's rows
	// would push that overlay past the frame cap, where ink's clipping garbles the
	// screen (the measurement in `docs/dev/split-pane-design.md`); so the panes
	// step out of the layout while one is up and return unchanged when it closes.
	// The live list stays at zero height regardless, so nothing is sealed behind
	// the hidden pane.
	const overlayOpen =
		dialog !== null ||
		question !== null ||
		planReview !== null ||
		picker !== null ||
		phraseConfirm !== null ||
		textPrompt !== null ||
		statusCard !== null ||
		activity !== null ||
		wheelOpen ||
		shortcutsOpen;
	// The holiday snowfall band: a live band above the status row, sized to the
	// window, hidden when an overlay, the transcript or the split view owns the
	// screen and in non-TTY output where an animation would only dirty a pipe.
	const snowHeight = Math.max(3, Math.min(10, Math.floor((windowRows ?? 24) / 4)));
	const snowVisible =
		snowOn && !transcriptMode && !splitActive && !overlayOpen && isTTYStream(stdout) && (windowRows ?? 24) >= 12;
	const fireworksHeight = Math.max(3, Math.min(8, Math.floor((windowRows ?? 24) / 5)));
	const fireworksVisible =
		fireworksOn && !transcriptMode && !splitActive && !overlayOpen && isTTYStream(stdout) && (windowRows ?? 24) >= 12;

	// While the split is open, the live list keeps its place in the tree (its
	// `<Static>` index is what stops sealed rows printing twice) but is handed
	// a frozen snapshot: the rows it would seal are on screen in the pane
	// already, and printing them behind it would be a second copy. On close the
	// live array returns and Static prints only the entries it has not shown —
	// once, in order. The snapshot is an array reference, so its entries are
	// the objects of the moment the view opened; a tool result that lands while
	// the pane is up is seen through `entries` in the pane and printed on close.
	const liveEntriesRef = useRef(entries);
	if (!splitActive) liveEntriesRef.current = entries;
	const liveListEntries = splitActive ? liveEntriesRef.current : entries;
	listEntriesRef.current = liveListEntries;
	splitActiveRef.current = splitActive;

	useInput((input, key) => {
		// The key list is dismissed by either key, and while it is up the prompt is
		// disabled — so this branch owns `?` for as long as it is open, and the
		// overlay cannot be closed onto a running turn by the Esc beneath it.
		if (shortcutsOpen && (key.escape || input === "?")) {
			setShortcutsOpen(false);
			return;
		}
		// The status card answers to the same rule as the key list: what is on
		// screen takes the key before the key means something behind it. It is not
		// modal — the prompt still works, and typing over it dismisses it.
		if (statusCard && key.escape) {
			store.set((s) => ({ ...s, statusCard: null }));
			return;
		}
		if (wheelOpen) {
			if (key.escape || input === "q") {
				setWheelOpen(false);
				return;
			}
			if (key.upArrow || input === "k") {
				setWheelIndex((index) => wheelMove(wheel.length, index, -1));
				return;
			}
			if (key.downArrow || input === "j") {
				setWheelIndex((index) => wheelMove(wheel.length, index, 1));
				return;
			}
			if (key.pageUp) {
				setWheelIndex((index) => wheelMove(wheel.length, index, -WHEEL_ROWS));
				return;
			}
			if (key.pageDown) {
				setWheelIndex((index) => wheelMove(wheel.length, index, WHEEL_ROWS));
				return;
			}
			if (key.return) {
				const entry = wheel[wheelIndex];
				setWheelOpen(false);
				if (entry) {
					if (entry.kind === "command") handleSubmit(entry.text);
					else padRef.current?.fill(entry.text);
				}
				return;
			}
			// While the wheel is modal it owns the keyboard; an unhandled key must
			// not fall through to an abort of the turn behind it.
			return;
		}
		// The heatmap takes Esc for itself even though it is not asking anything.
		// Left to the branch below it would fall through to `session.abort()` on a
		// running turn, so dismissing a picture of the last month would kill the
		// work in progress — the one thing a glance at your own history must not
		// do. The panel also answers Esc itself, so either subscription reaching
		// the key closes it and the two cannot disagree about what it means.
		//
		// Named, not fixed: `Ctrl+O` still switches to the transcript while the
		// panel is up, and the panel is rendered in the *non*-transcript branch, so
		// that switch leaves the prompt disabled (`disabled` reads `activity`, which
		// is still set) with nothing on screen to explain it. One Esc clears it,
		// because this branch is above the transcript branch and takes the key
		// first — so it is a confusing state, not a lock. The `?` overlay has the
		// identical interaction and shipped with it, so refusing the key here would
		// be half of one rule; the rule that wants writing is "a modal screen owns
		// the view-switch key", and it belongs in both places at once. Left alone
		// because there is no REPL-level input harness to falsify a change with
		// (the panel's own tests mount the panel, not the REPL), and an untested
		// change to shipped key handling is a worse trade than a recorded one.
		if (activity && key.escape) {
			store.set((s) => (s.activity ? { ...s, activity: null } : s));
			return;
		}
		// The watch panel's Escape, and its place in this order is the rule: below
		// the activity panel's block above, so with both open one Escape closes the
		// heatmap and the next one closes the panel — neither can swallow a key the
		// user aimed at the other. Not while the transcript is up, though: the panel
		// is off the screen then, and a panel nobody can see answering Escape would
		// be a change of visible state that happened while it was invisible, on a
		// key that belongs to the screen that *is* on screen. The panel stays open
		// behind the transcript, exactly as it was.
		if (watchOpen && !transcriptMode && key.escape) {
			setWatchOpen(false);
			setWorkspaceScroll(null);
			return;
		}
		if (key.ctrl && input === "o") {
			setTranscriptMode((v) => !v);
			setTranscriptOffset(0);
			return;
		}
		// Ctrl+E shows or hides the full text of completed thinking blocks. Under
		// emacs C-e is end-of-line and belongs to the editor, so the host stands
		// down there rather than moving the caret and toggling a row at once.
		if (key.ctrl && input === "e") {
			if (emacs) return;
			if (dialog || question || planReview || picker || phraseConfirm || textPrompt) return;
			const next = !store.get().thinkingExpanded;
			const state = store.get();
			const hasThinking = state.entries.some((entry) => entry.kind === "thinking");
			if (hasThinking && !transcriptMode && !splitActive) {
				// Sealed rows live in ink's Static scrollback, which does not redraw.
				// Take the viewport back and reprint its screenful, the same bounded
				// repaint a resize settles with and for the same reason.
				const columns = windowColumnsRef.current;
				const rows = windowRowsRef.current;
				if (isTTYStream(stdout)) clearViewportForRepaint(ERASE_VIEWPORT);
				const frameHeight =
					rootRef.current === null ? 0 : Math.max(0, Math.ceil(measureElement(rootRef.current).height));
				const plan =
					columns === undefined || rows === undefined || state.entries.length === 0
						? ({ from: 0 } as ResizeRepaintPlan)
						: planResizeRepaint(state.entries, state.theme, columns, rows, frameHeight, next);
				store.set((s) => {
					const nextPaint = s.paint + 1;
					return {
						...s,
						thinkingExpanded: next,
						paint: nextPaint,
						paintFrom: plan.from,
						paintClip: plan.clip === undefined ? undefined : { paint: nextPaint, ...plan.clip },
					};
				});
			} else {
				store.set((s) => ({ ...s, thinkingExpanded: next }));
			}
			return;
		}
		// Ctrl+T opens the watch panel. Both refusals are written out rather than
		// inherited from where this branch sits, because each is a rule of its own:
		// a dialog owns the keyboard while one is open, and the transcript is a
		// screen that owns the view-switch keys — the rule the `Ctrl+O` branch above
		// is the recorded exception to. A refused key does nothing rather than
		// explaining itself: the panel is not a command, and nothing on screen would
		// be improved by a sentence about a key that just said no.
		if (key.ctrl && input === "t") {
			if (dialog || question || planReview || picker || phraseConfirm || textPrompt) return;
			if (transcriptMode) return;
			setWatchOpen((v) => !v);
			// A view that opens on the tail and remembers a scroll from last time
			// would open somewhere the user did not leave it; the panel has no
			// scroll, so the anchor only exists for this one layout.
			setWorkspaceScroll(null);
			return;
		}
		// Ctrl+V walks the watch panel's source ring: each shell's tail in the
		// manager's order, then the subagent listing, then the session facts,
		// wrapping around. Ctrl+T's refusals apply here for the same reasons —
		// a dialog owns the keyboard, the transcript owns the view-switch keys —
		// plus one of its own: with the panel closed this key does nothing,
		// because a cycle key that sometimes opens the thing it cycles would
		// make the first press ambiguous between "show me" and "move on".
		// The key itself is free: vim hands every ctrl combo but C-r to the
		// host, and the emacs engine binds no C-v at all — the terminal is the
		// one place it can be swallowed (recorded in docs/dev/split-pane-design.md).
		if (key.ctrl && input === "v") {
			if (dialog || question || planReview || picker || phraseConfirm || textPrompt) return;
			if (transcriptMode) return;
			if (!watchOpen) return;
			setWatchSelection((current) => nextWatchSelection(backgroundShells, current));
			return;
		}
		// Alt+1..9 jumps straight to that shell — the number its header carries in
		// the gutter, so the key's map is the panel itself. Ctrl+V's refusals apply
		// for its reasons: a dialog owns the keyboard, the transcript owns the
		// view-switch keys, and with the panel closed the jump would be a key that
		// sometimes opens the thing it moves.
		//
		// Emacs is the one engine that reads this key itself: `M-1`..`M-9` are
		// `digit-argument` there (`emacs.ts:1292-1296`). Ink hands every key to
		// every active `useInput` (`node_modules/ink/build/hooks/use-input.js:115-123`),
		// so without this gate one press would both arm a count in the prompt and
		// move the panel. The engine has the older claim, so the jump stands down
		// under emacs and does nothing: the user sees one action, not two.
		if (key.meta && /^[1-9]$/.test(input)) {
			if (dialog || question || planReview || picker || phraseConfirm || textPrompt) return;
			if (transcriptMode) return;
			if (!watchOpen) return;
			if (emacs) return;
			const jumpTo = Number.parseInt(input, 10);
			setWatchSelection((current) => jumpWatchSelection(backgroundShells, jumpTo) ?? current);
			return;
		}
		// The split view's transcript pane pages with the keys a screen reader
		// of history expects. The prompt keeps every other key: this is the one
		// place the pane needs input, and it needs exactly two keys. The page
		// is the pane's own body height, so a press never skips an entry that
		// was never on screen (the transcript screen's rule).
		if (splitActive && (key.pageUp || key.pageDown)) {
			if (dialog || question || planReview || picker || phraseConfirm || textPrompt) return;
			// The page is the entries the pane is showing right now, measured by
			// the same line model that draws them: a press moves roughly one
			// screenful, never a fixed number of entries that could leap over a
			// wrapped message the reader never saw.
			const body = splitBodySize(workspaceColumns, splitHeight);
			const view = buildConversation({
				entries,
				theme,
				width: body.bodyWidth,
				rows: body.bodyRows,
				offset: workspaceOffset,
				// Read at key time rather than captured: the pane subscribes to
				// the stream itself, and the REPL no longer re-renders per delta.
				streamingText: store.get().streamingText,
				thinkingText: store.get().thinkingText,
				liveOutputs: store.get().liveOutputs,
			});
			const page = Math.max(1, view.lastEntry - view.firstEntry);
			setWorkspaceScroll((current) => scrollWorkspace(current, entries.length, page, key.pageUp ? "up" : "down"));
			return;
		}
		if (transcriptMode) {
			if (key.upArrow || input === "k") {
				setTranscriptOffset((o) => Math.min(o + transcriptPage, entries.length));
			} else if (key.downArrow || input === "j") {
				setTranscriptOffset((o) => Math.max(0, o - transcriptPage));
			} else if (key.escape || input === "q") {
				setTranscriptMode(false);
				setTranscriptOffset(0);
			}
			return;
		}
		if (key.ctrl && input === "l") {
			// Wipe the terminal, not the conversation: the sealed rows are about to
			// be printed again onto the blank screen, so nothing is lost but the
			// scrollback the user asked to be rid of.
			//
			// Through ink's writer, which takes its own frame down and puts it back
			// around the clear. Writing to `process.stdout` directly leaves ink
			// holding a frame it believes is on screen, and the frame that follows
			// is byte-identical to the last one — so it skips the write and the
			// clear is all the user sees.
			if (isTTYStream(stdout)) writeStdout(clearScreenFor(terminal));
			// The reprint that follows happens under the palette in effect —
			// normally the committed one, but the picker can be previewing one —
			// so the stamp of what the sealed rows were printed with moves with
			// the paint. At rest it is already this value and the write is a no-op.
			// The wipe emptied the screen, so the reprint under that key is the whole
			// transcript — a resize's bounded start no longer applies.
			store.set((s) => ({
				...s,
				paint: s.paint + 1,
				paintFrom: 0,
				paintClip: undefined,
				themeCommit: s.theme,
			}));
			return;
		}
		// A dialog owns Esc while one is open: there it means "deny this request"
		// (the dialog handles the key itself), not "abort the turn". Aborting here
		// too would kill the very tool call the user is deciding about, and the
		// decision they just made would land on a run that no longer exists.
		if (key.escape) {
			if (dialog || question || planReview || picker || phraseConfirm || textPrompt) return;
			// The editor gets the first look — it may have something of its own to
			// cancel (an @-list, insert mode, a half-typed vim command) that is not
			// an interrupt. Only what it declines to use reaches the session.
			if (escapeRef.current?.()) return;
			// A command can be the thing that is running while the session is not:
			// a manual `/compact` owns its own abort signal. Asked before the
			// session so the press stops the work that is actually in flight.
			if (onCancelCommand?.()) return;
			if (getSession().isRunning) {
				getSession().abort();
				return;
			}
		}
		if (key.ctrl && input === "c") {
			if (getSession().isRunning) {
				getSession().abort();
				return;
			}
			// The same command that Esc cancels can hold the work while the
			// session is idle. Without this press reaching it, Ctrl+C had only
			// two readings -- abort a turn that is not there, or start the exit
			// countdown while a compaction or a sign-in was still going.
			if (onCancelCommand?.()) return;
			// Idle exit asks for a second press: one stray Ctrl+C must not throw
			// away a half-typed prompt or the session view.
			const now = Date.now();
			if (ctrlCShouldExit(lastCtrlCAtRef.current, now)) {
				onExit();
				return;
			}
			lastCtrlCAtRef.current = now;
			setCtrlCHint(true);
			if (ctrlCTimerRef.current) clearTimeout(ctrlCTimerRef.current);
			ctrlCTimerRef.current = setTimeout(() => {
				setCtrlCHint(false);
				lastCtrlCAtRef.current = 0;
			}, CTRL_C_EXIT_WINDOW_MS);
		}
	});

	/**
	 * The window's share of the controller.
	 *
	 * Written as the key handler's twin, in the same order, because the two have
	 * to agree about what is in front of what: the key list takes any button, a
	 * dialog takes the pad itself (each listens on its own), the transcript takes
	 * the movement keys, the wheel takes everything while it is up — and only what
	 * is left over means what `/gamepad` says it means. The editor is asked before
	 * any of it, the same hand-off Escape uses, so the on-screen keyboard and the
	 * buffer keep their claim on the buttons they have a use for.
	 */
	usePadAction(pad, (action) => {
		// The mapper reports a release for every press it recorded, and a release
		// says one thing: the button came up. Whatever a button means here, it means
		// it on the way down — acting on the release as well ran a press twice, so
		// one tap of R3 ran `/mode` twice and one tap of the touchpad answered
		// `/status` twice. The dialogs hear their own releases and decline them the
		// same way; this is the same sentence, said once for everything below.
		if (action.phase === "release") return true;
		// Any button answers the key list, exactly as any key does.
		if (shortcutsOpen) {
			setShortcutsOpen(false);
			return true;
		}
		// A dialog is the user deciding, and its own subscription already has this
		// action. An ○ here must not abort the very turn the dialog is asking
		// about — the same rule the Esc branch states above.
		if (dialog || question || planReview || picker || phraseConfirm || textPrompt) return true;
		if (transcriptMode) {
			// The button that opened the transcript is the button that closes it, the
			// way ctrl+o toggles both ways. ○ leaves as well, but a person who used
			// Options to get here should not have to find a *different* button to get
			// back — a screen you cannot leave the way you entered reads as one that
			// interrupted you rather than one you asked for.
			if (action.kind === "cancel" || action.kind === "transcript") {
				setTranscriptMode(false);
				setTranscriptOffset(0);
			} else if (action.kind === "up" || action.kind === "page-next") {
				setTranscriptOffset((offset) => Math.min(offset + transcriptPage, entries.length));
			} else if (action.kind === "down" || action.kind === "page-prev") {
				setTranscriptOffset((offset) => Math.max(0, offset - transcriptPage));
			} else if (action.kind === "scroll" && action.value !== undefined) {
				// A positive value means "toward the end of the transcript" in the
				// mapper's terms, which is a smaller offset here: the sign was flipped
				// once already, where the axis was read.
				const value = action.value;
				setTranscriptOffset((offset) =>
					Math.max(0, Math.min(entries.length, Math.round(offset - value * transcriptPage))),
				);
			}
			return true;
		}
		if (wheelOpen) {
			switch (action.kind) {
				case "cancel":
					setWheelOpen(false);
					return true;
				case "wheel":
					// Only a press can arrive here, so the tap that opened it closes it.
					// (Releases are turned away at the top of this handler.)
					setWheelOpen(false);
					return true;
				case "up":
				case "left":
					setWheelIndex((index) => wheelMove(wheel.length, index, -1));
					return true;
				case "down":
				case "right":
					setWheelIndex((index) => wheelMove(wheel.length, index, 1));
					return true;
				case "page-prev":
					setWheelIndex((index) => wheelMove(wheel.length, index, -WHEEL_ROWS));
					return true;
				case "page-next":
					setWheelIndex((index) => wheelMove(wheel.length, index, WHEEL_ROWS));
					return true;
				case "confirm": {
					const entry = wheel[wheelIndex];
					setWheelOpen(false);
					if (entry) {
						// A command runs; a phrase is put in the prompt. That difference is
						// the whole reason phrases exist: "do this now" against "this is
						// what I want to say", and the user gets to edit the second one.
						if (entry.kind === "command") handleSubmit(entry.text);
						else padRef.current?.fill(entry.text);
					}
					return true;
				}
				default:
					// The wheel is in front of everything else on screen, so it takes
					// the buttons the same way the key list does.
					return true;
			}
		}
		if (padRef.current?.action(action)) return true;
		switch (action.kind) {
			case "clear":
				// □ is Ctrl+L, character for character — including the reason it goes
				// through ink's writer rather than `process.stdout`.
				if (isTTYStream(stdout)) writeStdout(clearScreenFor(terminal));
				store.set((s) => ({ ...s, paint: s.paint + 1, paintFrom: 0, paintClip: undefined }));
				return true;
			case "cancel":
			case "interrupt":
				// Idle, ○ has nothing to cancel: the screen is already the answer.
				if (getSession().isRunning) {
					// The user's own stop, and it gets its own shape: the phase change
					// that follows would send `done`, which is the one thing it is not.
					// The service records that this buzz happened, which is what keeps
					// that `done` from landing on top of it as a stutter.
					pad?.buzz("stopped");
					getSession().abort();
				}
				return true;
			case "transcript":
				setTranscriptMode((open) => !open);
				setTranscriptOffset(0);
				return true;
			case "wheel":
				// Opened where the user left off, clamped: the ring's length can change
				// between two openings, since the phrases come from settings.
				setWheelIndex((index) => (wheel.length === 0 ? 0 : Math.min(index, wheel.length - 1)));
				setWheelOpen(true);
				return true;
			// Everything below is a command, and goes through the same door a typed
			// one does: the app layer's registry answers both, and nothing here has
			// to know what /status or /mode actually do.
			case "status":
				handleSubmit("/status");
				return true;
			case "model":
				handleSubmit("/model");
				return true;
			case "mode":
				handleSubmit("/mode");
				return true;
			case "theme-next":
			case "theme-prev":
				// The picker, not a step: a theme list lives upstream of this package,
				// and the picker previews as it moves, so choosing by looking at the
				// result stays possible from a couch.
				handleSubmit("/theme");
				return true;
			case "command":
				if (action.command !== undefined) handleSubmit(action.command);
				return true;
			default:
				// Movement, scroll and paging with nothing open to move in: the honest
				// answer is that the button means nothing here.
				return false;
		}
	});

	// Reading back is a screen of its own, but it is not a separate tree. The
	// transcript used to be an early return, so opening it unmounted everything
	// below — the half-typed draft, its undo stack, the pasted originals, the
	// history search — and closing it handed back an empty prompt. Both screens
	// are built on every render now, and the one that is not showing is taken out
	// of the layout rather than out of the tree. That includes the live screen's
	// <Static>, whose index is what stops it printing the sealed rows again; a
	// remount would empty the index, and the rows would come back as a second
	// copy in the terminal's scrollback every time the transcript was closed.

	// The greeting is for the screen before the first message. A resumed session
	// starts with rows, and a run in flight has a user row even before the first
	// answer, so both land on the transcript instead of a welcome they have
	// already moved past. An overlay gives way to it as well: the wheel, the key
	// list and a dialog need the rows, and the welcome is the one thing on
	// screen that is not doing anything. Read here, after every piece of state
	// it asks about has been declared.
	//
	// Info rows are not the conversation. A session can open with a few of them
	// — a missing credential, an unreadable memory file, withheld definitions —
	// and counting those as "already talking" hid the panel on nearly every real
	// machine. They stay on screen under it; only a row somebody authored or
	// received, or a failure, ends the greeting. The ambient notices — no
	// controller, a skill that failed validation, a catalog refresh — are not
	// rows at all; they are the folded summary drawn below the panel.
	const conversationStarted = entries.some((entry) => entry.kind !== "info" || entry.help !== undefined);
	const showWelcome =
		!conversationStarted &&
		!streaming &&
		statusPhase === "idle" &&
		!dialog &&
		!question &&
		!planReview &&
		!picker &&
		!phraseConfirm &&
		!textPrompt &&
		!wheelOpen &&
		!shortcutsOpen &&
		!activity &&
		!watchOpen &&
		!transcriptMode &&
		!statusCard;
	// What the notices under the panel cost the terminal. Only info rows can be
	// here while the greeting shows, each one line plus the run's trailing gap,
	// and a long notice wraps at the frame width. The folded startup notes cost
	// one summary line — however many notices it speaks for — plus its own gap.
	// Handed to the banner so its size threshold sees the room that is left.
	const startupSummary = startupNotesSummary(startupNotes);
	const startupNotesRows =
		startupSummary.length === 0
			? 0
			: Math.max(1, Math.ceil(startupSummary.length / Math.max(1, windowColumns ?? 80))) + 1;
	const welcomeNoticeRows = !showWelcome
		? 0
		: entries.reduce(
				(sum, entry) =>
					sum +
					Math.max(1, Math.ceil((entry.kind === "info" ? entry.text.length : 0) / Math.max(1, windowColumns ?? 80))),
				0,
			) +
			(entries.length > 0 ? 1 : 0) +
			startupNotesRows;

	return (
		<Box
			ref={rootRef}
			flexDirection="column"
			width={windowColumns}
			maxHeight={frameCap}
			overflow={frameCap === undefined ? undefined : "hidden"}
			justifyContent={frameCap === undefined ? undefined : "flex-end"}
		>
			{/* The live screen stays in the tree while the transcript is open.
			    Unmounting it would remount its <Static> on the way back, and a
			    fresh Static prints every sealed row again — one more copy of
			    the transcript in the scrollback for each look at Ctrl+O. A
			    zero-height box keeps the tree (and that index) alive without
			    letting a single row of it into the frame. */}
			{/* `flexShrink={0}`: a screen taller than the cap must be clipped,
			    not squeezed. Yoga's default shrink is 1, so the frame was cut
			    to the cap by compressing every child — and a squeezed text
			    node still draws all of its lines, one row per line from its
			    reduced offset. The banner's rows and a dialog's rows then
			    landed on top of each other (`Tips` lost its `T`, `Deny rules`
			    grew an `s`), and the prompt box was pressed into a single
			    row. At its natural height the screen
			    overflows the cap and the bottom-anchored outer box clips
			    whole rows off the top, which is the intended trade: the
			    oldest rows go, the ones that stay are intact. */}
			<Box
				flexDirection="column"
				flexShrink={0}
				height={transcriptMode ? 0 : undefined}
				overflow={transcriptMode ? "hidden" : undefined}
			>
				<TerminalTitle
					phase={statusPhase}
					dirName={dirName}
					sessionTitle={sessionTitle}
					actionRequired={awaitingUser}
				/>
				{showWelcome ? (
					<>
						<WelcomeBanner
							columns={windowColumns}
							rows={windowRows}
							noticeRows={welcomeNoticeRows}
							version={version}
							cwd={cwd}
							modelName={modelName}
						/>
						{/* One dim line in place of the notices themselves. It goes
						    with the greeting: past the first screen the same facts are
						    `/doctor`'s, not the transcript's. */}
						<StartupNotesLine notes={startupNotes} />
					</>
				) : null}
				{/* The split view replaces the live transcript with the panes. The
				    list itself stays mounted at zero height so its Static index
				    survives, but it is fed the frozen snapshot — see
				    `liveListEntries` — so nothing is sealed behind the pane. */}
				<Box flexDirection="column" height={splitActive ? 0 : undefined} overflow={splitActive ? "hidden" : undefined}>
					<LiveVirtualMessageList
						store={store}
						entries={liveListEntries}
						paint={paint}
						paintFrom={paintFrom}
						paintClip={paintClip}
						paintedTheme={themeCommit}
						showThinking={thinkingExpanded}
					/>
					{splitActive ? null : <LiveStreamingPreview store={store} />}
					{!splitActive && swarm ? <SwarmStrip swarm={swarm} /> : null}
					{!splitActive && tasks && tasks.length > 0 && <TaskStrip tasks={tasks} />}
				</Box>
				{splitActive && !overlayOpen && (
					<LiveSplitWorkspace
						store={store}
						entries={entries}
						shells={backgroundShells}
						selection={watchSelection}
						subagentLines={watchSubagentLines}
						statusLines={watchStatusLines}
						tasks={tasks}
						swarm={swarm}
						columns={workspaceColumns}
						height={splitHeight}
						offset={workspaceOffset}
						newBelow={workspaceNewBelow}
						showThinking={thinkingExpanded}
					/>
				)}
				{snowVisible ? <Snowfall columns={Math.max(1, windowColumns ?? 80)} height={snowHeight} /> : null}
				{fireworksVisible ? (
					<NewYearEffect columns={Math.max(1, windowColumns ?? 80)} height={fireworksHeight} />
				) : null}
				<Box marginBottom={1} flexDirection="column">
					{cardOwnsTheRow ? null : (
						<LiveStatusLine
							store={store}
							phase={statusPhase}
							modelName={modelName}
							thinkingLevel={thinkingLevel}
							frozen={awaitingUser}
							contextInfo={contextInfo}
							activity={contextActivity}
							activitySince={contextActivitySince}
							activityCancellable={contextActivityCancellable}
							retry={retry}
							pad={padStatus}
						/>
					)}
					{/* "Running tools…" for twenty seconds says nothing about what is
						    running; the row underneath is what makes the wait legible. */}
					{pendingTools.length > 0 && (
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
							{"  └ "}
							{toolSummary(pendingTools)}
						</Text>
					)}
					{/* Not part of the turn: a background shell outlives it, which is
						    precisely why it has to stay on screen after the turn ends. */}
					{shellRow && <Text {...resolveTextStyle("hint", "default", theme, terminal)}>{`  └ ${shellRow}`}</Text>}
				</Box>
				<Box flexDirection="column" flexShrink={0} width={windowColumns}>
					{/* Above the dialogs: it reports, it does not ask, and a dialog that
					    appears while it is open is the more urgent of the two. */}
					{statusCard ? <StatusCard data={statusCard} /> : null}
					{/* Every overlay that reads keys unmounts with the live screen, the
				    way it did when the transcript was an early return. The zero-height
				    box keeps the tree mounted, not the input: a permission dialog left
				    under the transcript would still answer `y` — an approval for a
				    screen nobody can see. The <Static> above is the only part that
				    must survive the switch, because its index is what keeps the
				    sealed rows from being printed again. */}
					{dialog && !transcriptMode ? (
						<PermissionDialog
							// Keyed on the request, not the slot: the next queued ask is a new
							// dialog, and one that inherited this one's highlight, open feedback
							// field or typed sentence would answer for the wrong call.
							key={dialog.callId}
							toolName={dialog.toolName}
							inputPreview={dialog.inputPreview}
							inputFull={dialog.inputFull}
							diff={dialog.diff}
							options={dialog.options}
							queueLength={dialog.queueLength}
							source={dialog.source}
							onResolve={(allow, alwaysAllow, alwaysAsk, message) =>
								dialog.resolve(allow, alwaysAllow, alwaysAsk, message)
							}
							pad={connectedPad}
						/>
					) : null}
					{question && !transcriptMode ? (
						<QuestionDialog questions={question.questions} resolve={question.resolve} pad={connectedPad} />
					) : null}
					{planReview && !transcriptMode ? (
						<PlanReviewDialog plan={planReview.plan} resolve={planReview.resolve} pad={connectedPad} />
					) : null}
					{phraseConfirm && !transcriptMode ? (
						<PhraseConfirmDialog
							title={phraseConfirm.title}
							phrase={phraseConfirm.phrase}
							off={phraseConfirm.off}
							on={phraseConfirm.on}
							sandbox={phraseConfirm.sandbox}
							note={phraseConfirm.note}
							resolve={phraseConfirm.resolve}
							pad={connectedPad}
						/>
					) : null}
					{textPrompt && !transcriptMode ? (
						<TextPromptDialog
							title={textPrompt.title}
							hint={textPrompt.hint}
							initial={textPrompt.initial}
							mask={textPrompt.mask}
							optional={textPrompt.optional}
							validate={textPrompt.validate}
							resolve={textPrompt.resolve}
							pad={connectedPad}
						/>
					) : null}
					{picker && !transcriptMode ? (
						<ListPickerDialog
							title={picker.title}
							items={picker.items}
							// The row the list opens on, carried through from what the
							// caller asked for: `/theme` opens on the active theme and
							// `/model` on the active model, and a picker that always
							// opens at the top makes the active row findable only by
							// reading every label.
							initialIndex={picker.initialIndex}
							resolve={picker.resolve}
							onHighlight={picker.onHighlight}
							onCancel={picker.onCancel}
							preview={picker.preview}
							pad={connectedPad}
						/>
					) : null}
					{wheelOpen && <CommandWheel entries={wheel} index={wheelIndex} padHints={connectedPad !== undefined} />}
					{shortcutsOpen && <ShortcutOverlay groups={shortcutGroups({ editor: editor.mode, commands: suggestions })} />}
					{activity && !transcriptMode && (
						<ActivityPanel
							home={activity.home}
							range={activity.range}
							onRange={(range) => store.set((s) => (s.activity ? { ...s, activity: { ...s.activity, range } } : s))}
							onClose={() => store.set((s) => (s.activity ? { ...s, activity: null } : s))}
						/>
					)}
					{/* The watch panel, below the heatmap: the heatmap is an overlay on a
					    question the user asked, while this is a band that belongs to the
					    prompt, and the band is the one still there after Escape has closed
					    the overlay. `!transcriptMode` is spelled out even though this slot
					    is inside the non-transcript branch — the branch is the reason the
					    panel is *not* drawn there, and the condition is the reason the
					    state it comes back to is the state it left. */}
					{watchOpen && !transcriptMode && !splitActive && (
						<WatchPanel
							shells={backgroundShells}
							selection={watchSelection}
							subagentLines={watchSubagentLines}
							statusLines={watchStatusLines}
						/>
					)}
					{ctrlCHint && (
						<Text {...resolveTextStyle("body", "warning", theme, terminal)}>Press Ctrl+C again to exit</Text>
					)}
					<QueuedMessages queued={queued} canSteer={canSteer} vim={vim} />
				</Box>
			</Box>
			{/* The transcript screen. Its own box rather than a branch that
			    replaces the live one: the live screen has to stay mounted (see
			    above), and three children in the same order on both screens keep
			    React matching the prompt by position. */}
			{/* `flexShrink={0}`: under the frame cap a shrinkable box is squeezed to
			    the cap and then squeezes every entry in it, so each answer is cut to
			    a handful of its lines. Kept at its natural height, the box overflows
			    the cap instead and the bottom-anchored outer box clips whole rows off
			    the top — the oldest lines go, the ones that stay are intact. */}
			<Box display={transcriptMode ? "flex" : "none"} flexDirection="column" flexShrink={0} width={windowColumns}>
				{transcriptMode ? (
					<>
						{/* full output here — reading back is exactly when truncation hurts */}
						<MessageList entries={windowEntries} full showThinking={thinkingExpanded} />
						<Text {...resolveTextStyle("hint", "default", theme, terminal)}>
							Transcript {start + 1}-{end} of {entries.length} · ↑/↓ page · Ctrl+O/Esc back
						</Text>
					</>
				) : null}
			</Box>
			{/* The third child of this box on either screen, which is the whole
			    trick: React matches children by position, so an editor that moved to
			    another branch would be a new component with an empty buffer. Out of
			    the layout while the transcript is up — and through `hidden` out of
			    the conversation as well, since an editor under a full screen would
			    otherwise type into a buffer nobody can see, answer Escape for a
			    window that is not its own, and publish a `padRef` that would steal
			    the paging buttons from the screen that is actually showing. */}
			{/* `flexShrink={0}`, for the reason the live screen gives above: a
			    squeezed prompt box draws its three rows on one (`╰─> / ───╯`),
			    and the placeholder and the input row disappear into the
			    border. The prompt is the one thing on screen that must never
			    be the row the cap takes. */}
			<Box display={transcriptMode ? "none" : "flex"} flexDirection="column" flexShrink={0} width={windowColumns}>
				<PromptInput
					onSubmit={handleSubmit}
					disabled={
						dialog !== null ||
						question !== null ||
						planReview !== null ||
						picker !== null ||
						phraseConfirm !== null ||
						textPrompt !== null ||
						shortcutsOpen ||
						activity !== null ||
						wheelOpen
					}
					onToggleHelp={openShortcuts}
					commandSuggestions={suggestions}
					completeFiles={completeFiles}
					// The prompt is the only thing that constructs an editor engine, so this
					// prop is the whole of what `/emacs on` does to typing — and it was the one
					// prop the REPL did not pass. `/emacs` wrote the settings file, and `/help`
					// and the `?` overlay went on saying "Emacs" from `resolveEditingMode`,
					// while every key on the list they print (`C-a`, `C-k`, `M-f`, …) did
					// nothing at all in the buffer: an engine that was never built cannot
					// claim them. A key list describing an engine that does not exist is the
					// failure `shortcuts.ts` is written to prevent, one layer up.
					vim={vim}
					emacs={emacs}
					modeLabel={modeLabel}
					statusText={footerStatus}
					onCycleMode={cycleMode}
					history={history}
					escapeRef={escapeRef}
					busy={busy}
					canSteer={canSteer}
					onQueue={queueMidRun}
					onSteer={steerMidRun}
					onInterruptSend={interruptAndSend}
					pad={connectedPad}
					padRef={padRef}
					hidden={transcriptMode}
				/>
				<Text dimColor> </Text>
			</Box>
		</Box>
	);
}

/** Exported for its own test: the component renders, this decides. */
export function handleCommand(
	text: string,
	context: {
		store: Store<UiState>;
		modelName: string;
		onExit: () => void;
		commandSuggestions?: Array<[string, string]>;
		/**
		 * Which editor the prompt is in, so the key list says what Escape does there.
		 * The kind rather than a flag: a boolean cannot say "modeless", and the
		 * answer would then be whichever flag happened to be on.
		 */
		editor?: EditorKind;
	},
): void {
	const { store, onExit, commandSuggestions } = context;
	const [command, ...args] = text.trim().split(/\s+/);

	switch (command) {
		// A bare slash asks the question /help answers: someone who typed it was
		// reaching for the command list, and "Unknown command: /" is a refusal to a
		// request they did not make.
		case "/":
		case "/help": {
			const query = args.join(" ").trim();
			const panel = helpPanelData(commandSuggestions, context.editor, query);
			if (query && panel.total === 0) {
				pushInfo(store, helpText(commandSuggestions, context.editor, query));
				break;
			}
			pushInfo(store, helpText(commandSuggestions, context.editor, query), panel);
			break;
		}
		case "/clear":
			// Display-only: the persisted session and the model context survive.
			// So does everything that is not the transcript — the theme, the model
			// name, the editing mode, the shells that are still running — along with
			// the dialog, picker and question, which hold the closures a running
			// turn is waiting on. Rebuilding from a fresh initial state dropped all
			// of it, and the theme came back as the default.
			store.set((s) => ({
				...s,
				entries: [],
				streamingText: "",
				thinkingText: "",
				pendingTools: [],
				liveOutputs: {},
			}));
			break;
		case "/exit":
		case "/quit":
			onExit();
			break;
		default: {
			const suggestions = suggestCommands(command, commandSuggestions);
			const message =
				suggestions.length > 0
					? `Unknown command: ${command} — did you mean ${suggestions.join(" or ")}? · /help lists all`
					: `Unknown command: ${command} — try /help`;
			pushInfo(store, message);
		}
	}
}

function pushInfo(store: Store<UiState>, text: string, help?: ReturnType<typeof helpPanelData>): void {
	store.set((s) => ({ ...s, entries: [...s.entries, help ? { kind: "info", text, help } : { kind: "info", text }] }));
}

/**
 * How long streaming deltas are gathered before one store write.
 *
 * A provider sends a token per delta, and every delta used to commit React and
 * run Yoga on the whole screen — then Ink throttled the *drawing* to 30 frames
 * a second, so most of that work never reached the terminal. One flush per
 * frame's interval keeps the state and the screen at the same rate.
 */
const STREAM_FLUSH_MS = 33;

/**
 * Reduce a streaming event to the minimal delta the store needs, or undefined
 * when the event must flush and apply on its own. The full partial snapshot in
 * the event is dropped here instead of being retained until the frame timer.
 */
function toStreamDelta(event: AgentEvent): StreamDelta | undefined {
	if (event.type === "tool_execution_update") {
		return { kind: "tool", callId: event.callId, partial: event.partial };
	}
	if (event.type !== "message_update") return undefined;
	const ae = event.assistantMessageEvent;
	if (ae.type === "text_delta") return { kind: "text", delta: ae.delta };
	if (ae.type === "thinking_delta") return { kind: "thinking", delta: ae.delta };
	return undefined;
}

/**
 * Subscribe a store to an AgentSession's events. Returns unsubscribe.
 *
 * A session that already has history — one just resumed — emits no events for
 * it, so the resumed conversation is seeded here, before the subscription
 * starts and could miss anything. An empty session seeds nothing.
 *
 * Text and thinking deltas are coalesced for `STREAM_FLUSH_MS` and applied in
 * one `store.set`; every other event flushes the buffer first and then applies
 * on its own, so a reset (`text_start`, `turn_start`), a tool event or the end
 * of a turn can never be reordered behind a delta it was meant to follow.
 */
export function connectSessionToStore(session: AgentSession, store: Store<UiState>): () => void {
	const history = entriesFromMessages(session.messages);
	if (history.length > 0) {
		store.set((state) => ({ ...state, entries: [...state.entries, ...history] }));
	}
	let pending: StreamDelta[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	const flush = (): void => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (pending.length === 0) return;
		const deltas = pending;
		pending = [];
		store.set((state) => reduceStreamDeltas(state, deltas));
	};
	const unsubscribe = session.on((event: AgentEvent) => {
		const delta = toStreamDelta(event);
		if (delta !== undefined) {
			pending.push(delta);
			if (timer === undefined) {
				timer = setTimeout(() => {
					timer = undefined;
					flush();
				}, STREAM_FLUSH_MS);
			}
			return;
		}
		flush();
		store.set((state) => reduceEvent(state, event));
	});
	return () => {
		// Flush what the session already said, then stop listening. Dropping the
		// tail would lose the last tokens of a turn whose `turn_end` never came.
		flush();
		unsubscribe();
	};
}

/**
 * Give every run that finished a footer line, and no other run anything.
 *
 * `Done in 12s`, with the duration taken from the status row's own clock — a
 * second instance of it, sampled on every store write, so a run that spent a
 * minute frozen on a dialog reports the time the model actually worked, the
 * same number the row was just showing. Only `completed` earns the line: a
 * run the user stopped, one that errored, or one out of turns has its own line
 * in the transcript already.
 *
 * Wired where `connectSessionToStore` is wired, and rebound wherever that one
 * is: an in-app /resume swaps the session, and the footer must follow the new
 * one or a swapped-out session's last breath would write the first event of
 * the new transcript.
 */
export function connectTurnFooter(
	session: AgentSession,
	store: Store<UiState>,
	options: { now?: () => number } = {},
): () => void {
	const now = options.now ?? Date.now;
	let clock: TimerState = IDLE_TIMER;
	let workingMs = 0;
	const sample = (): void => {
		const state = store.get();
		const busy = state.statusPhase !== "idle";
		const frozen =
			state.dialog !== null ||
			state.question !== null ||
			state.planReview !== null ||
			state.picker !== null ||
			state.phraseConfirm !== null ||
			state.textPrompt !== null;
		clock = advanceTimer(clock, now(), { busy, frozen });
		if (busy) workingMs = clock.elapsedMs;
	};
	const unsubscribeStore = store.subscribe(sample);
	const unsubscribeSession = session.on((event) => {
		if (event.type !== "agent_end" || event.reason !== "completed") return;
		// `workingMs`, not this event's own moment: the reducer's agent_end has
		// already reset the phase to idle by the time another session listener
		// runs, and the clock's last busy sample is the run's real length.
		store.set((state) => ({
			...state,
			entries: [...state.entries, { kind: "info", text: formatDoneLine(workingMs) }],
		}));
	});
	return () => {
		unsubscribeSession();
		unsubscribeStore();
	};
}

/**
 * Point the store at a session: drop the outgoing transcript, seed the
 * incoming session's own history, then follow it live.
 *
 * The clear and the seed are one step on purpose. They are the two halves of
 * opening a session — clearing without seeding opens a resumed conversation
 * on a blank screen, and seeding without clearing interleaves two
 * conversations — and the order between them is the whole of what makes
 * `/resume` look like a swap rather than a wipe. Transient transcript state
 * belongs to the outgoing session and is cleared with it; dialogs and the
 * theme belong to the app and survive. The mode label is re-read rather than
 * kept, because the incoming session was built from a different settings
 * file, and a label carried over would name a mode it is not in.
 *
 * The caller detaches the outgoing subscriptions before calling this: both
 * subscriptions are rebound here, and an event from the session being left
 * must not land after its replacement's transcript is on screen.
 */
export function bindSession(
	store: Store<UiState>,
	next: AgentSession,
): { unsubscribeSession: () => void; unsubscribeFooter: () => void } {
	store.set((s) => ({
		...s,
		entries: [],
		streamingText: "",
		thinkingText: "",
		pendingTools: [],
		statusPhase: "idle",
		contextInfo: undefined,
		tasks: [],
		modeLabel: describeModeChoice(next.permissionMode, next.sandbox),
	}));
	return {
		unsubscribeSession: connectSessionToStore(next, store),
		unsubscribeFooter: connectTurnFooter(next, store),
	};
}
