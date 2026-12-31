/**
 * Interactive REPL entry: builds the AgentSession wiring (including the
 * permission dialog bridge), renders the Ink app, and returns an exit code.
 */

import type { ActivityRange, AgentSession, ModeChoice, PermissionMode, SandboxMode } from "@labunbun/agent";
import { describeModeChoice } from "@labunbun/agent";
import type { ThinkingLevel } from "@labunbun/ai";
import type { PadBridge } from "@labunbun/gamepad";
import { render } from "ink";
import type { PickerPreview } from "./components/ListPickerDialog.tsx";
import { sealCount } from "./components/MessageList.tsx";
import {
	bindSession,
	clearScreenFor,
	clearScreenSequence,
	type PromptSubmitResult,
	type PromptSubmitVerdict,
	REPL,
} from "./components/REPL.tsx";
import { inputTrace } from "./input-trace.ts";
import { permissionDiff } from "./permission-diff.ts";
import type { PermissionReply } from "./permission-options.ts";
import { createPermissionQueue } from "./permission-queue.ts";
import { createPhraseConfirmSlot } from "./phrase-confirm-slot.ts";
import { createPlanReviewSlot } from "./plan-review-slot.ts";
import { createQuestionSlot } from "./question-slot.ts";
import { createStore, type Store, useStore } from "./store.ts";
import { TerminalCapabilitiesContext } from "./terminal-context.ts";
import { enterRawModeEarly, normalizeKeypadInput } from "./terminal-input.ts";
import { DEFAULT_TERMINAL_CAPABILITIES, type TerminalCapabilities } from "./terminal-profile.ts";
import { projectThemeForTerminal } from "./terminal-theme.ts";
import { createTextPromptSlot } from "./text-prompt-slot.ts";
import { DARK_THEME, DEFAULT_THEME, LIGHT_THEME, type Theme, ThemeContext } from "./theme.ts";
import {
	initialUiState,
	type PhraseConfirmRequest,
	type PlanReviewResult,
	type StatusCardData,
	type TextPromptRequest,
	toolFullView,
	toolPreview,
	type UiBackgroundShell,
	type UiState,
	type UiSwarmState,
} from "./ui-state.ts";

function sameSwarmState(a: UiSwarmState | null, b: UiSwarmState | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.running !== b.running ||
		a.total !== b.total ||
		a.queued !== b.queued ||
		a.costUSD !== b.costUSD ||
		a.turns !== b.turns ||
		a.seats.length !== b.seats.length
	) {
		return false;
	}
	return a.seats.every((seat, index) => {
		const other = b.seats[index];
		return (
			other !== undefined &&
			seat.tag === other.tag &&
			seat.role === other.role &&
			seat.colorIndex === other.colorIndex &&
			seat.model === other.model &&
			seat.effort === other.effort &&
			seat.turns === other.turns
		);
	});
}

/**
 * Whether Ink should run its interactive renderer for this pair of streams.
 *
 * Ink's own default also treats `CI` as non-interactive, even when the app is
 * attached to a real TTY. The TUI cares about the streams: a terminal can show
 * live frames under a CI runner or a nested terminal, while a pipe must still
 * get the plain final-frame path.
 */
export function inkInteractive(stdin: { isTTY?: boolean }, stdout: { isTTY?: boolean }): boolean {
	return stdin.isTTY === true && stdout.isTTY === true;
}

export interface ReplAppOptions {
	session: AgentSession;
	modelName: string;
	/** The thinking level in force at mount; `/think` republishes it on the handle. */
	thinkingLevel?: ThinkingLevel;
	/**
	 * Theme to start with. Resolved by the caller — the TUI has no filesystem
	 * access, so third-party themes are loaded and named upstream of here.
	 */
	theme?: Theme;
	/** Modal vim editing in the prompt. */
	vimMode?: boolean;
	/** Modeless emacs editing in the prompt. Exclusive with {@link vimMode}. */
	emacsMode?: boolean;
	/** Draw the animated holiday snow band above the prompt (`/snow`). */
	snow?: boolean;
	fireworks?: boolean;
	/** App-level slash-command handler; false falls through to built-ins. */
	onCommand?: (text: string) => boolean;
	/**
	 * Called for every non-slash prompt the user submits, before it reaches the
	 * transcript or the model. Returning `{ block: true }` rejects the prompt.
	 */
	onSubmitText?: (text: string) => PromptSubmitResult | Promise<PromptSubmitResult>;
	/**
	 * First refusal for a line typed while a run is in flight. Return true when
	 * the app has taken the line (an @-mention routed to a band member): it is
	 * not queued behind the run, and no user entry is recorded — the claiming
	 * path records it itself.
	 */
	onMidRunText?: (text: string) => boolean;
	/** "#" input prefix — append a memory note instead of prompting. */
	onMemoryShortcut?: (note: string) => void;
	/**
	 * Cancel the long-running command, when one is running. Escape asks this
	 * before it asks the session, because a manual `/compact` runs while the
	 * session is idle and only the command holds the work to stop.
	 */
	onCancelCommand?: () => boolean;
	/**
	 * Called after Shift+Tab moves the session's two axes, with the row it landed
	 * on. The app layer records the change — the session file is where a restart
	 * reads the mode from — and only this package sees the key.
	 */
	onModeChange?: (
		choice: ModeChoice,
		/**
		 * The pair the session was in before the key was applied. Passed along
		 * because the app layer is where a plan entry is recorded, and by the time
		 * the callback runs the session has already moved.
		 */
		previous: { mode: PermissionMode; sandbox: SandboxMode },
	) => void;
	/**
	 * Consulted when the user asks to leave — `/exit`, `/quit`, or the idle
	 * double Ctrl+C — before anything unmounts. Return true to leave; false
	 * keeps the session up, with the screen still here for whatever the hook
	 * has to ask or say.
	 *
	 * The question "what is still running" is the app layer's to answer: its
	 * registries hold the truth, and this package has no business knowing
	 * about subagents or background shells. A hook that throws is treated as
	 * true — a guard that cannot answer must not become an app nobody can
	 * exit.
	 */
	onExitRequest?: () => boolean | Promise<boolean>;
	/** Slash-command suggestions for autocomplete. */
	commandSuggestions?: Array<[string, string]>;
	/** Candidate file paths for @-mention completion in the prompt. */
	completeFiles?: (query: string) => Promise<string[]>;
	/** Basename of the session directory, for the terminal window title. */
	dirName?: string;
	/** The session's user-chosen title, when it has one. Outranks `dirName` in the window title. */
	sessionTitle?: string;
	/** Prompts from earlier sessions, oldest first, for ↑ recall in the prompt. */
	history?: string[];
	/** Workspace root — what a "don't ask again" rule for a file tool is scoped to. */
	cwd?: string;
	/** The build's version, for the welcome panel's title line. */
	version?: string;
	/**
	 * Called with "allow" decisions so the app can record don't-ask-again rules.
	 * The input comes along because the scope of the rule is derived from what
	 * the user was looking at when they answered.
	 */
	onAlwaysAllow?: (toolName: string, input: unknown) => void;
	/**
	 * Called with "ask me every time" decisions so the app can record a session
	 * rule that keeps the same scope coming back to the dialog. The mirror of
	 * `onAlwaysAllow`, scope derived from the same input.
	 */
	onAlwaysAsk?: (toolName: string, input: unknown) => void;
	/**
	 * Whether a call the queue matched against a fresh grant may be answered
	 * without asking. Supplied by the app layer because the rules and the mode
	 * are its to know; the TUI can only match, never decide.
	 */
	canAutoResolve?: (toolName: string, input: unknown) => boolean;
	/**
	 * The controller, when the app layer built one. The TUI never builds one: it
	 * is handed the bridge, which is what keeps node-hid and everything else a
	 * device needs on the other side of a package boundary.
	 */
	pad?: PadBridge;
	/** Resolved terminal emulation profile. Defaults to the modern `auto` profile. */
	terminal?: TerminalCapabilities;
}

export interface ReplAppHandle {
	store: Store<UiState>;
	waitUntilExit: () => Promise<void>;
	/**
	 * Ask for permission; resolves true when allowed.
	 *
	 * `source` names who raised the ask when that is not this session — an ask
	 * forwarded from a subagent's funnel, shown on the dialog so the user knows
	 * which worker is blocked on the answer. `signal` withdraws the ask: on
	 * abort it leaves the queue and resolves false, so a stopped subagent
	 * cannot leave its question on the screen. The session's own calls pass
	 * neither.
	 *
	 * The reply is a `PermissionReply`: a boolean for every answer that only
	 * decides, and the object form for a denial that carries the sentence the
	 * user typed into the fourth option. A caller that only needs the decision
	 * reads it through `replyAllowed`.
	 */
	requestPermission: (
		toolName: string,
		input: unknown,
		source?: string,
		signal?: AbortSignal,
	) => Promise<PermissionReply>;
	/** Show a structured question dialog; resolves with answers or null on cancel. */
	askUser: (
		questions: Array<{
			question: string;
			header: string;
			options: Array<{ label: string; description?: string }>;
			multiSelect?: boolean;
		}>,
	) => Promise<string[] | null>;
	/**
	 * Ask for a typed confirmation; resolves true only when the exact phrase was
	 * typed, and false on Esc, abort or replacement.
	 *
	 * Its own surface rather than `askUser` because the answer is not a choice:
	 * the dialog validates the sentence and keeps itself open on a mismatch.
	 * What it shows is supplied by the caller — the request owns the wording, so
	 * the safety argument stays beside the feature that needs it.
	 */
	confirmPhrase: (request: PhraseConfirmRequest) => Promise<boolean>;
	/**
	 * Ask for one line of text; resolves with the trimmed value, "" when an
	 * optional field was left empty, or null on Esc or replacement.
	 *
	 * Its own surface rather than `askUser` because the answer is a value, not
	 * a choice: `mask` keeps a pasted key out of the scrollback, and
	 * `validate` lets the caller keep the dialog open on a bad URL or an empty
	 * required field.
	 */
	promptText: (request: TextPromptRequest) => Promise<string | null>;
	/**
	 * Show a scrollable pick-one list; resolves with the chosen index or null on
	 * cancel. The in-app /resume and /model pickers both run on this.
	 *
	 * `onHighlight` fires as the highlight moves so the caller can preview the
	 * choice (the theme picker does); `onCancel` fires before the null resolution
	 * so that preview can be undone.
	 */
	pickFromList: (
		title: string,
		items: Array<{ label: string; description?: string }>,
		options?: {
			initialIndex?: number;
			onHighlight?: (index: number) => void;
			onCancel?: () => void;
			/** Loads the Space-opened preview panel for the highlighted row. */
			preview?: (index: number) => Promise<PickerPreview | null>;
		},
	) => Promise<number | null>;
	/**
	 * Deny every pending permission request and dismiss the dialog. For a run
	 * being aborted: the answers no longer matter, but their callers are still
	 * awaiting them, so they must be settled rather than dropped.
	 */
	clearPermissionRequest: () => void;
	/**
	 * Show the plan review dialog; resolves with the answer, or null when the
	 * review is canceled — by Esc, by an abort, or by a newer plan replacing it.
	 * The signal is the run's own, so an abort takes the dialog down and settles
	 * the call instead of leaving a turn waiting on a reviewer.
	 */
	requestPlanReview: (plan: string, signal?: AbortSignal) => Promise<PlanReviewResult | null>;
	/**
	 * Dismiss the question dialog as canceled, if one is up. The same caller-side
	 * need as `clearPermissionRequest` above and for the same reason: an aborted
	 * run's question will never be answered, and its caller is still awaiting it.
	 */
	clearQuestionRequest: () => void;
	/**
	 * Dismiss an open phrase confirmation as not confirmed, if one is up. The
	 * same caller-side need as the two above: its caller is awaiting a boolean
	 * and a dialog left behind by an abort would never settle it.
	 */
	clearPhraseConfirmRequest: () => void;
	/**
	 * Dismiss an open text prompt as canceled, if one is up. The third caller-side
	 * need of the same kind: a caller is awaiting the promise, and a surface left
	 * behind by an abort or a replacement would never settle it.
	 */
	clearTextPromptRequest: () => void;
	/**
	 * Dismiss an open plan review as canceled, if one is up. The third dialog with
	 * the same caller-side need: its caller is a tool call awaiting an answer.
	 */
	clearPlanReviewRequest: () => void;
	/**
	 * Dismiss an open picker as canceled, if one is up. The same caller-side
	 * need again: something else is about to take the screen — a confirmation
	 * asked while a list is still up — and a list left up would move and
	 * confirm with the same keys as the dialog under it, so one Enter would
	 * answer both. Cancelling lands as the null Esc would have given it, any
	 * preview undone.
	 */
	clearPickerRequest: () => void;
	setContextInfo(info: { usedTokens: number; threshold: number }): void;
	/** Publish this session's spend in USD for the prompt footer. */
	setCostUsd(costUsd: number): void;
	/** Show the `/status` card over the prompt; null dismisses it. */
	setStatusCard(card: StatusCardData | null): void;
	/**
	 * Open the activity heatmap over the prompt (`/activity`). It is handed the
	 * home directory and a range rather than a finished report, because the panel
	 * re-collects when `r` changes the range and a report frozen here would make
	 * every wider window cost a walk of the whole session tree.
	 */
	showActivity(home: string | undefined, range?: ActivityRange): void;
	/** Put the heatmap away — what Esc does, and what reopening never has to ask. */
	clearActivity(): void;
	/**
	 * Long-running shells for the status row. Called on a poll, so an unchanged
	 * list must keep the same array identity — otherwise every tick rerenders the
	 * whole tree to say what it already said.
	 */
	setBackgroundShells(shells: UiBackgroundShell[]): void;
	/**
	 * The watch panel's subagent stop, on the same poll. Lines the app layer
	 * formatted, compared element-wise before publishing — every tick between
	 * subagent spawns rebuilds the same list, and a rebuild is not a change.
	 */
	setWatchSubagents(lines: string[]): void;
	/** The watch panel's facts stop, with the same poll and the same compare. */
	setWatchStatus(lines: string[]): void;
	setTasks(
		tasks: Array<{ id: string; subject: string; status: "pending" | "in_progress" | "completed"; activeForm?: string }>,
	): void;
	/** Publish the live swarm summary; null hides the strip once the swarm stops. */
	setSwarmState(state: UiSwarmState | null): void;
	/** Swap the active theme; takes effect on the next render. */
	setTheme(theme: Theme): void;
	/**
	 * Show a theme without committing it: the live rows recolor, the sealed
	 * transcript keeps the palette it was printed with, and nothing is wiped
	 * or reprinted. What the picker calls as the highlight moves; see
	 * `applyTheme` for what making the choice costs.
	 */
	previewTheme(theme: Theme): void;
	/** Turn modal vim editing in the prompt on or off (`/vim`). */
	setVimMode(on: boolean): void;
	/** Turn modeless emacs editing in the prompt on or off (`/emacs`). */
	setEmacsMode(on: boolean): void;
	/** Turn the holiday snow effect on or off (`/snow`). */
	setSnow(on: boolean): void;
	setFireworks(on: boolean): void;
	/**
	 * Republish the permission mode the prompt shows.
	 *
	 * Here for the same reason `setVimMode` is: `/mode` runs in the app layer and
	 * sets the mode on the session, and the session has no event for it, so the
	 * prompt's label would keep naming the mode the user just left. The label is
	 * `describeModeChoice`'s — the caller names the pair, this does not interpret
	 * it, because "what does `agent` + `danger-full-access` call itself" is the
	 * one answer in the codebase and it belongs beside the table.
	 */
	setModeLabel(label: string): void;
	/**
	 * Hot-swap the running REPL onto a different AgentSession (in-app /resume):
	 * rebinds event subscription, clears transient transcript state, and keeps
	 * dialogs/theme/model name.
	 */
	setSession(next: AgentSession): void;
	/**
	 * Retitle the session (`/rename`, and every session swap, which reads the
	 * incoming session's sidecar). Undefined clears it, returning the terminal
	 * title to the directory name.
	 */
	setSessionTitle(title?: string): void;
	/** Rename the model shown in the status line (/model switch). */
	setModelName(name: string): void;
	/**
	 * Republish the thinking level the status line badges (`/think`). Undefined
	 * clears it, which is the unset state the idle row collapses on.
	 */
	setThinkingLevel(level: ThinkingLevel | undefined): void;
}

/**
 * Whether two shell lists would render identically.
 *
 * The app layer polls the shell manager, so this runs every couple of seconds
 * forever: it decides between "nothing to say" and a full tree render.
 *
 * The tail is compared line by line, which is the difference between a watch
 * panel that updates and one that only ever shows what the shell printed before
 * it was first polled. A field that reaches the store without reaching this
 * function is a field the store silently refuses to hear about — the publisher
 * keeps the old array, so nothing downstream can tell the new value existed.
 * The comparison is cheap in the case that matters: the first line that differs
 * answers `false`, and an unchanged tail is one pass over lines that were just
 * built by slicing a string.
 */
export function sameShells(a: UiBackgroundShell[], b: UiBackgroundShell[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	return a.every(
		(shell, i) =>
			shell.id === b[i].id &&
			shell.status === b[i].status &&
			shell.command === b[i].command &&
			sameLines(shell.tail, b[i].tail),
	);
}

/**
 * Element-wise, and length first: two line lists are the same window or they
 * are not. Shared by the shell tails and by the watch panel's two published
 * stops, which are republished on the same poll and guarded by the same rule —
 * an unchanged list must keep its identity or every tick costs a render.
 */
export function sameLines(a: string[], b: string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	return a.every((line, i) => line === b[i]);
}

/**
 * Commit a theme: the palette in the store, and the screen underneath it.
 *
 * Ink appends `<Static>` output and never erases it, so a row that has been
 * printed belongs to the terminal's scrollback with the colors it was born
 * with. The transcript remounts on a new committed theme and ink prints every
 * sealed row again (see `transcriptPaintKey`) — which is a repaint only if the
 * screen is empty first, or the transcript would simply appear twice, the old
 * palette above the new. Taking the screen back takes the scrollback with it
 * on the terminals that can; Windows consoles keep it (see
 * `clearScreenSequence`). So the wipe is spent only when there is both
 * something to reprint and something to change.
 *
 * Committing is the expensive half, and it is for choices that are being
 * kept — Enter in the picker, `/theme <name>`. Browsing the list previews
 * through `previewTheme` instead, which is why this may find `theme` already
 * equal and still have work to do: a previewed theme has not been stamped
 * into the transcript yet, and stamping is exactly the wipe-and-reprint.
 */
export function applyTheme(
	store: Store<UiState>,
	theme: Theme,
	stream: { isTTY?: boolean; write: (data: string) => void } = process.stdout,
	capabilities?: TerminalCapabilities,
): void {
	if (store.get().theme === theme && store.get().themeCommit === theme) return;
	if (stream.isTTY && sealCount(store.get().entries) > 0) {
		stream.write(capabilities ? clearScreenFor(capabilities) : clearScreenSequence());
	}
	// The wipe takes the whole screen, so the reprint the remount does is the
	// whole transcript — including any rows a resize repaint had bounded away.
	store.set((s) => ({ ...s, theme, themeCommit: theme, paintFrom: 0, paintClip: undefined }));
}

/**
 * Show a theme without stamping it into the transcript.
 *
 * The picker previews a theme on every highlight move, and a move is not a
 * choice. Committing each one — the old behavior — wiped the screen and
 * reprinted the whole transcript on every arrow press, scrollback included
 * wherever the wipe reaches it: the screen the user is reading gets redrawn
 * per keystroke. A preview changes `theme` and stops: the live rows recolor
 * because they re-render — the palette reaches them through the provider —
 * while the sealed rows keep the colors they were printed with, because the
 * list's remount key reads `themeCommit` and it has not moved. Undoing a
 * preview costs the same one store write (`/theme`'s cancel does exactly
 * that). Whatever preview is kept commits through `applyTheme`.
 */
export function previewTheme(store: Store<UiState>, theme: Theme): void {
	if (store.get().theme === theme) return;
	store.set((s) => ({ ...s, theme }));
}

/**
 * Reads the theme from the store so a `setTheme` call rerenders the tree.
 * Without this the provider value would be captured once at `render()` time,
 * outside any component, and a store change would never reach it.
 */
function ThemedTree({
	store,
	terminal,
	children,
}: {
	store: Store<UiState>;
	terminal: TerminalCapabilities;
	children: React.ReactNode;
}) {
	const theme = useStore(store, (state) => state.theme);
	const projected = projectThemeForTerminal(theme, terminal);
	return (
		<TerminalCapabilitiesContext.Provider value={terminal}>
			<ThemeContext.Provider value={projected}>{children}</ThemeContext.Provider>
		</TerminalCapabilitiesContext.Provider>
	);
}

/**
 * Cancel whatever picker is on screen, if one is up, landing as the null Esc
 * would have given it.
 *
 * The two calls are, in order, the ones `ListPickerDialog` makes for its own
 * escape: a preview the caller asked to be able to undo is undone, then the
 * list resolves as canceled. Nothing here needs a mounted tree — the picker is
 * whatever the store holds — which is what lets `clearPickerRequest` be the
 * same two lines rather than a second implementation of them.
 */
export function cancelOpenPicker(store: Store<UiState>): void {
	const picker = store.get().picker;
	if (!picker) return;
	try {
		picker.onCancel?.();
	} catch (error) {
		console.error(`Warning: picker cancel hook failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		picker.resolve(null);
	}
}

/**
 * Route the REPL's exit request through the app's guard.
 *
 * The REPL reports the request and forgets it — its `onExit` returns nothing —
 * so the guard's answer is awaited here and the unmount happens only on
 * "leave". The decision table is a function of its own rather than a closure
 * inside `mountRepl` so it can be tested without mounting: this is the TUI's
 * whole share of the exit guard.
 */
export function createExitHandler(
	request: (() => boolean | Promise<boolean>) | undefined,
	unmount: () => void,
): () => void {
	return () => {
		if (!request) {
			unmount();
			return;
		}
		void (async () => {
			let proceed: boolean;
			try {
				proceed = await request();
			} catch {
				// Fail open, per the option's own doc: a guard that cannot
				// answer must not become an app nobody can leave.
				proceed = true;
			}
			if (proceed) unmount();
		})();
	};
}

/**
 * Mount the REPL. The returned handle exposes the permission bridge the
 * app layer wires into `deps.canUseTool`.
 */
export function mountRepl(options: ReplAppOptions): ReplAppHandle {
	const store = createStore<UiState>({
		// Seeded from the session rather than defaulted: a run started with
		// `--permission-mode agent` is in `Agent` on its first frame, and a prompt
		// that says `Ask` until something changes it is a prompt that lied for as
		// long as it took to notice.
		...initialUiState(
			options.vimMode ?? false,
			options.emacsMode ?? false,
			describeModeChoice(options.session.permissionMode, options.session.sandbox),
			options.snow ?? false,
			options.fireworks ?? false,
		),
		theme: options.theme ?? DEFAULT_THEME,
		// What is on screen at startup was never printed before, so the stamp
		// starts on the same palette — nothing to reprint until a choice moves it.
		themeCommit: options.theme ?? DEFAULT_THEME,
		modelName: options.modelName,
		thinkingLevel: options.thinkingLevel,
		sessionTitle: options.sessionTitle,
	});

	/**
	 * The session lives behind a holder so an in-app /resume can hot-swap it
	 * without remounting: every REPL read goes through getSession() at call
	 * time, so no closure ever holds a stale session.
	 */
	const sessionHolder = { current: options.session };
	// Both subscriptions and the opening transcript come from `bindSession`: a
	// session resumed at startup carries its history in `messages`, and the
	// connect is what turns it into rows. (The footer is the second listener on
	// the same session — subscribed after the reducer, so its line lands after
	// whatever `agent_end` committed to the transcript.)
	let { unsubscribeSession, unsubscribeFooter } = bindSession(store, sessionHolder.current);

	// exitOnCtrlC: false hands Ctrl+C to the REPL's own handler, which aborts a
	// running turn first and requires a second press when idle. Ink's default
	// (true) unmounts the whole app on the first \x03 before any handler runs,
	// discarding in-flight work with no chance to interrupt cleanly.
	//
	// kittyKeyboard is what makes Shift+Enter tellable from Enter at all. A
	// terminal in its legacy mode reports both as `\r`, so the footer's promise
	// would be a key nobody can press. Ink negotiates the protocol with the
	// terminal (`CSI ? u`) and only enables it when the answer comes back; a
	// terminal without support keeps the old bytes, where the promise cannot be
	// kept. Ink re-enables the protocol after a child process has held the
	// terminal and pops it on unmount, so the shell is left as it was found.
	//
	// The query goes out from Ink's constructor, before raw mode is on. A terminal
	// that answers at once (iTerm2) would have the answer echoed as `^[[?0u`.
	const terminal = options.terminal ?? DEFAULT_TERMINAL_CAPABILITIES;
	const wasRaw = (process.stdin as { isRaw?: boolean }).isRaw === true;
	enterRawModeEarly(process.stdin);
	const keypadInput = normalizeKeypadInput(process.stdin, terminal);
	// Filled in right after render() returns; a resize repaint asks it to forget
	// Ink's recorded frame before writing ED 0 directly (see `clearInkFrame`).
	const inkClear: { clear?: () => void } = {};
	let instance: ReturnType<typeof render>;
	try {
		instance = render(
			<ThemedTree store={store} terminal={terminal}>
				<REPL
					getSession={() => sessionHolder.current}
					store={store}
					modelName={options.modelName}
					onExit={createExitHandler(options.onExitRequest, () => instance.unmount())}
					clearInkFrame={() => inkClear.clear?.()}
					onCommand={options.onCommand}
					onSubmitText={options.onSubmitText}
					onMidRunText={options.onMidRunText}
					onMemoryShortcut={options.onMemoryShortcut}
					onCancelCommand={options.onCancelCommand}
					onModeChange={options.onModeChange}
					commandSuggestions={options.commandSuggestions}
					completeFiles={options.completeFiles}
					dirName={options.dirName}
					cwd={options.cwd}
					version={options.version}
					history={options.history}
					pad={options.pad}
				/>
			</ThemedTree>,
			{
				stdin: keypadInput,
				interactive: inkInteractive(process.stdin, process.stdout),
				exitOnCtrlC: false,
				kittyKeyboard: terminal.kittyKeyboard ? { mode: "auto" } : { mode: "disabled" },
				// Only the lines that changed are rewritten, instead of erasing the
				// frame and printing it again. Ink has implemented this per line since
				// 7.1, but leaves it off by default; with a live answer streaming into
				// the last rows it is the difference between a repaint and a flicker.
				incrementalRendering: true,
			},
		);
	} catch (error) {
		// render() did not take over stdin, so Ink will not restore raw mode.
		if (!wasRaw) {
			try {
				(process.stdin as { setRawMode?: (on: boolean) => void }).setRawMode?.(false);
			} catch {}
		}
		throw error;
	}
	inkClear.clear = () => instance.clear();

	const permissionQueue = createPermissionQueue({
		show: (dialog) => store.set((state) => ({ ...state, dialog })),
		preview: toolPreview,
		fullPreview: toolFullView,
		diffPreview: permissionDiff,
		cwd: options.cwd,
		onAlwaysAllow: options.onAlwaysAllow,
		onAlwaysAsk: options.onAlwaysAsk,
		canAutoResolve: options.canAutoResolve,
	});

	const questionSlot = createQuestionSlot({
		show: (question) => store.set((state) => ({ ...state, question })),
	});

	const planReviewSlot = createPlanReviewSlot({
		show: (planReview) => store.set((state) => ({ ...state, planReview })),
	});

	const phraseConfirmSlot = createPhraseConfirmSlot({
		show: (phraseConfirm) => store.set((state) => ({ ...state, phraseConfirm })),
	});

	const textPromptSlot = createTextPromptSlot({
		show: (textPrompt) => store.set((state) => ({ ...state, textPrompt })),
	});

	return {
		store,
		waitUntilExit: async () => {
			await instance.waitUntilExit();
			unsubscribeSession();
			unsubscribeFooter();
		},
		requestPermission: permissionQueue.request,
		setContextInfo: (info) => {
			store.set((s) => ({ ...s, contextInfo: info }));
		},
		setCostUsd: (costUsd) => {
			store.set((s) => (s.costUsd === costUsd ? s : { ...s, costUsd }));
		},
		setStatusCard: (card) => {
			store.set((s) => ({ ...s, statusCard: card }));
		},
		showActivity: (home, range) => {
			store.set((s) => ({ ...s, activity: { home, range: range ?? "30d" } }));
		},
		clearActivity: () => {
			store.set((s) => (s.activity ? { ...s, activity: null } : s));
		},
		setBackgroundShells: (shells) => {
			store.set((s) => (sameShells(s.backgroundShells, shells) ? s : { ...s, backgroundShells: shells }));
		},
		setWatchSubagents: (lines) => {
			store.set((s) => (sameLines(s.watchSubagentLines, lines) ? s : { ...s, watchSubagentLines: lines }));
		},
		setWatchStatus: (lines) => {
			store.set((s) => (sameLines(s.watchStatusLines, lines) ? s : { ...s, watchStatusLines: lines }));
		},
		setVimMode: (on) => {
			// Turning one on clears the other here rather than in the command, so
			// that every route into the store — `/vim`, a settings reload, a test
			// calling the handle directly — gets the same answer. A prompt that is
			// both modal and modeless is a prompt whose `C-f` depends on which
			// engine was constructed last.
			store.set((s) => (on ? { ...s, vim: true, emacs: false } : { ...s, vim: false }));
		},
		setEmacsMode: (on) => {
			store.set((s) => (on ? { ...s, emacs: true, vim: false } : { ...s, emacs: false }));
		},
		setSnow: (on) => {
			// Identity guard like the other publishers: a repeated `/snow on` must
			// not rerender the tree just to change nothing.
			store.set((s) => (s.snow === on ? s : { ...s, snow: on }));
		},
		setFireworks: (on) => {
			store.set((s) => (s.fireworks === on ? s : { ...s, fireworks: on }));
		},
		setModeLabel: (label) => {
			store.set((s) => (s.modeLabel === label ? s : { ...s, modeLabel: label }));
		},
		setTasks: (tasks) => {
			store.set((s) => ({ ...s, tasks }));
		},
		setSwarmState: (state) => {
			store.set((s) => (sameSwarmState(s.swarm, state) ? s : { ...s, swarm: state }));
		},
		pickFromList: (title, items, options) => {
			const previous = store.get().picker;
			if (previous) {
				try {
					previous.onCancel?.();
				} catch (error) {
					console.error(
						`Warning: picker cancel hook failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				} finally {
					previous.resolve(null);
				}
			}
			return new Promise<number | null>((resolve) => {
				store.set((s) => ({
					...s,
					picker: {
						title,
						items,
						initialIndex: options?.initialIndex,
						onHighlight: options?.onHighlight,
						onCancel: options?.onCancel,
						preview: options?.preview,
						resolve: (index) => {
							store.set((st) => ({ ...st, picker: null }));
							resolve(index);
						},
					},
				}));
			});
		},
		setTheme: (theme) => {
			inputTrace("ui.setTheme", theme.name);
			applyTheme(store, theme, undefined, terminal);
		},
		previewTheme: (theme) => {
			inputTrace("ui.previewTheme", theme.name);
			previewTheme(store, theme);
		},
		setSession: (next) => {
			sessionHolder.current = next;
			// Detach the outgoing session first, so a last event from it cannot land
			// after the swap; `bindSession` then owns the clear-then-seed order and
			// re-reads the mode label the incoming session is actually in.
			unsubscribeSession();
			unsubscribeFooter();
			({ unsubscribeSession, unsubscribeFooter } = bindSession(store, next));
		},
		setSessionTitle: (title) => {
			// Identity guard: the app layer reads the sidecar on every session swap,
			// and a title that did not change must not rerender the tree.
			store.set((s) => (s.sessionTitle === title ? s : { ...s, sessionTitle: title }));
		},
		setModelName: (name) => {
			store.set((s) => ({ ...s, modelName: name }));
		},
		setThinkingLevel: (level) => {
			// Identity guard: `/think` publishes on every call, and the same level
			// must not rerender a transcript. Undefined is a real value here — it
			// clears the badge — so the comparison is `===`, not truthiness.
			store.set((s) => (s.thinkingLevel === level ? s : { ...s, thinkingLevel: level }));
		},
		askUser: questionSlot.ask,
		confirmPhrase: phraseConfirmSlot.confirm,
		promptText: textPromptSlot.prompt,
		requestPlanReview: planReviewSlot.request,
		clearPermissionRequest: permissionQueue.clear,
		clearQuestionRequest: questionSlot.clear,
		clearPhraseConfirmRequest: phraseConfirmSlot.clear,
		clearTextPromptRequest: textPromptSlot.clear,
		clearPlanReviewRequest: planReviewSlot.clear,
		clearPickerRequest: () => cancelOpenPicker(store),
	};
}

export type { PermissionMode, PromptSubmitResult, PromptSubmitVerdict, Theme };
export { DARK_THEME, DEFAULT_THEME, LIGHT_THEME, ThemeContext };
