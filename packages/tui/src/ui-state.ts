/**
 * UI state model: AgentSession events reduce into a flat transcript of
 * renderable entries plus transient streaming/status slices.
 */
import {
	type ActivityRange,
	type AgentEvent,
	COMPACTION_BOUNDARY_LEAD,
	isCompactionBoundary,
	LENGTH_RECOVERY_MESSAGE,
	stripTaskScale,
} from "@labunbun/agent";
import type { AgentMessage, ImageContent, TextContent, ThinkingLevel, Usage } from "@labunbun/ai";
import type { ListPickerState } from "./components/ListPickerDialog.tsx";
import type { HelpPanelData } from "./help-panel.ts";
import { type PermissionDiff, permissionDiff } from "./permission-diff.ts";
import type { PermissionOption } from "./permission-options.ts";
import { DEFAULT_THEME } from "./themes/index.ts";
import type { Theme } from "./themes/tokens.ts";

/**
 * What one request's prompt was made of, as the provider billed it.
 *
 * The three channels sum to the prompt under the `Usage` contract — a cached
 * token is never counted twice — so `read / prompt` is the turn's cache share
 * and is comparable with the conversation-wide rate in `/cache`.
 */
export interface CacheChannels {
	read: number;
	write: number;
	prompt: number;
}

export type UiEntry =
	/** `steered` marks a message sent into a running turn rather than as a new one. */
	| { kind: "user"; text: string; steered?: boolean }
	/**
	 * `incomplete` says the turn ended mid-answer — a stream failure or an abort
	 * kept the partial text, so the row must not read as the model's full reply.
	 * `cache` is the request behind the row, when the provider used its cache.
	 */
	| { kind: "assistant"; text: string; incomplete?: true; cache?: CacheChannels }
	/**
	 * A completed thinking block. Collapsed by default; the transcript shows how
	 * long it took and reveals `text` only while thinking is expanded.
	 */
	| { kind: "thinking"; text: string; durationMs?: number }
	| {
			kind: "toolUse";
			callId: string;
			toolName: string;
			inputPreview: string;
			/** The change an Edit/Write call makes, rendered inline in the timeline. */
			diff?: PermissionDiff;
			resultText?: string;
			isError?: boolean;
			/**
			 * The result was cut off by the abort path, not produced: the call
			 * did not finish its work, so the row is a cancellation, not a failure.
			 */
			interrupted?: true;
			/** Result length before the display cap, so a cut can be sized. */
			resultTotalChars?: number;
			/** True when `resultText` was cut at `RESULT_TEXT_CAP`. */
			resultTruncated?: boolean;
	  }
	| { kind: "error"; text: string }
	/**
	 * A notice line, or the structured `/help` panel when `help` is present.
	 * `text` stays the plain-text fallback (the split pane and transcript-height
	 * estimates read it), while `help` carries the grouped rows the main view
	 * draws as a card.
	 */
	| {
			kind: "info";
			text: string;
			help?: HelpPanelData;
			/** Swarm seat tag to draw in front of the line in its palette color. */
			tag?: { label: string; colorIndex: number };
	  };

/**
 * A startup fact the first screen folds into one line.
 *
 * `label` is the fragment the welcome's summary draws (`gamepad idle`); `text`
 * is the sentence itself, which `/doctor` prints. Two fields rather than one
 * because the summary has to stay short and a detail the user goes looking for
 * has to stay exact.
 */
export interface UiStartupNote {
	label: string;
	text: string;
}

export interface PendingTool {
	callId: string;
	toolName: string;
}

export type StatusPhase = "idle" | "thinking" | "responding" | "tools";

export interface UiTask {
	id: string;
	subject: string;
	status: "pending" | "in_progress" | "completed";
	activeForm?: string;
	owner?: string;
}

/** One live swarm seat as the strip displays it; stopped and idle seats stay in `/swarm status`. */
export interface UiSwarmSeat {
	tag: string;
	role: string;
	colorIndex: number;
	model: string;
	effort?: string;
	turns: number;
}

/** Live swarm summary shown above the task strip while a cluster is active. */
export interface UiSwarmState {
	running: number;
	total: number;
	queued: number;
	costUSD: number;
	turns: number;
	seats: UiSwarmSeat[];
}

/**
 * A message typed while a turn was running. `queue` waits for the turn to end;
 * `steer` goes in at the next tool boundary, before the model is called again.
 * Both are promises about a run, so both die with it — see the reducer.
 */
export interface QueuedMessage {
	/** Stable key for the preview list; the text alone can repeat. */
	id: string;
	text: string;
	mode: "queue" | "steer";
}

/**
 * A background shell, as far as the UI is concerned: what it is and whether it
 * is still going. The manager's own record carries a temp output path and a
 * child process — neither belongs in a rendering layer.
 */
export interface UiBackgroundShell {
	id: string;
	command: string;
	status: "running" | "completed" | "killed";
	/**
	 * The end of the shell's output so far, newest last, already trimmed to the
	 * window a reader wants (`liveOutputLines`). Pushed with the same poll that
	 * carries the row, because the manager keeps its output on disk and reading
	 * it is the app layer's job — the panel that draws this takes no file of its
	 * own and no clock.
	 *
	 * Part of the value, not beside it: the store only changes when the publisher
	 * says this list is *different*, and a tail that is not compared would be a
	 * dev server that visibly never prints again. See `sameShells`.
	 */
	tail: string[];
}

/**
 * What `/status` shows, as data rather than as an info line.
 *
 * A card is read as a whole — model, directory, permission mode, session id,
 * how full the context is — and the transcript is the wrong place for it: a
 * dozen info lines scroll away exactly when the answer is needed again. The
 * values are already formatted by the caller, which is the layer that knows what
 * the numbers mean.
 */
export interface StatusCardData {
	/**
	 * Card heading. `/status` is one of two cards now — `/context` draws its
	 * breakdown the same way — so the subject belongs to the caller.
	 */
	title?: string;
	/** The rows about *where* this session is. Absent on a card that is not about it. */
	model?: string;
	directory?: string;
	permissions?: string;
	session?: string;
	/** Context usage, drawn as a bar; absent until the first turn is measured. */
	context?: { usedTokens: number; threshold: number };
	/** Anything else worth a row, in display order: cost, theme, MCP, … */
	details: Array<[label: string, value: string]>;
}

/**
 * What `/activity` opens.
 *
 * The panel is a view over the session files on disk, so it is told where they
 * are and how wide a window it wants — not given a finished report. `range`
 * starts at a week because a month is the first range that shows a streak, and
 * a year is one nobody waits for.
 */
export interface ActivityView {
	home: string | undefined;
	range: ActivityRange;
}

/** A backoff the ladder is waiting out, as the status row needs it. */
export interface UiRetry {
	attempt: number;
	untilMs: number;
	message: string;
}

export interface UiState {
	entries: UiEntry[];
	/**
	 * Startup facts that are not rows of their own.
	 *
	 * The first screen is a greeting and a prompt. Three diagnostics between them
	 * — a controller that is not attached, a skill folder that failed its
	 * validation, a catalog refresh — read as a start that went wrong rather
	 * than as a report, and they pushed the greeting up. Folded here instead: the
	 * welcome draws one dim summary and `/doctor` prints the lines.
	 *
	 * Not transcript entries on purpose. A folded notice should not reappear in
	 * the scrollback the moment the conversation starts, which is what hiding an
	 * entry in the transcript would do. The slice survives `/clear`, the same way
	 * the environment it describes does.
	 */
	startupNotes: UiStartupNote[];
	streamingText: string;
	thinkingText: string;
	/** When the current thinking block started, in epoch milliseconds. */
	thinkingStartedAt?: number;
	/** Whether completed thinking blocks show their full text. Collapsed by default. */
	thinkingExpanded: boolean;
	pendingTools: PendingTool[];
	/**
	 * Output streamed by a tool that is still running, by callId. Separate from
	 * `pendingTools` because it changes on a different cadence — a command can
	 * print thousands of lines while the list of running tools stays put — and
	 * dropped as soon as the tool's result lands, since the result supersedes it.
	 */
	liveOutputs: Record<string, string>;
	statusPhase: StatusPhase;
	/**
	 * A retry the ladder is waiting out, stamped with the wall clock at which the
	 * next attempt is due.
	 *
	 * The clock is in the value rather than derived from a tick because the
	 * status row must be able to count down between renders: `untilMs - now` is
	 * the only thing that changes while a long backoff runs, and the reducer is
	 * not called again until the attempt resumes. Cleared by the first sign of
	 * the stream coming back (any message update, a turn boundary, the run's
	 * end), so a finished wait cannot leave the line claiming it is still going.
	 */
	retry?: UiRetry;
	dialog: PermissionDialogState | null;
	question: QuestionDialogState | null;
	/**
	 * The plan review dialog: a plan going up for approve / keep planning /
	 * feedback. Its own surface rather than the permission dialog because the
	 * answer is richer than allow/deny — a rejection can carry the sentence the
	 * planner should act on.
	 */
	planReview: PlanReviewDialogState | null;
	/** Pick-one dialog (resume, model switch). Like `question`, carries a resolve closure. */
	picker: ListPickerState | null;
	/**
	 * The YOLO phrase confirmation, when `/yolo` is asking for one. Its own
	 * surface rather than the question dialog: the answer only counts when it is
	 * typed exactly, and a mismatch has to keep the dialog up rather than resolve
	 * whatever was typed.
	 */
	phraseConfirm: PhraseConfirmState | null;
	/**
	 * The single-line text prompt, when a caller is asking for a value rather
	 * than a choice: an API key, a base URL, an endpoint id.
	 *
	 * Its own surface because the question dialog's free-text row resolves one
	 * answer among options and the phrase dialog matches a known sentence;
	 * neither can collect an unknown value, and neither can hide one — a key
	 * typed into the prompt stays in the scrollback.
	 */
	textPrompt: TextPromptState | null;
	contextInfo?: { usedTokens: number; threshold: number };
	/**
	 * This session's spend in USD, shown in the prompt footer. Published by the
	 * app layer whenever the cost ledger books usage; absent until then.
	 */
	costUsd?: number;
	/**
	 * What the app is doing to the context while it does it — a summarization in
	 * flight, which can take as long as a whole turn. Shown on the status row in
	 * place of the turn's own phase, and set by the app layer rather than derived
	 * from session events: a compaction is the loop working on its own history
	 * and emits nothing while it runs.
	 */
	contextActivity?: string;
	/**
	 * When the activity above began, in epoch milliseconds, for the seconds the
	 * status row shows beside it — a summary can run for half a minute, and a
	 * word alone cannot tell a slow call from a stuck one. Stamped once, when an
	 * activity first appears, and cleared with it, so the clock spans the whole
	 * compaction rather than restarting at every phase it moves through.
	 */
	contextActivitySince?: number;
	/**
	 * Whether Escape stops the activity above. A manual `/compact` runs behind a
	 * command-level abort signal; a summarization the loop started on its own
	 * does not, and offering the key for it would promise a cancellation that
	 * does not exist. Absent means not cancellable.
	 */
	contextActivityCancellable?: boolean;
	/**
	 * The `/status` card, shown over the prompt until Esc or the next submit.
	 * Not modal: it reports on the run, it does not block it.
	 */
	statusCard: StatusCardData | null;
	/**
	 * The activity heatmap, open over the prompt. It carries the home directory
	 * rather than a report because the panel re-collects whenever `r` changes the
	 * range, and handing it the path is what lets that happen without the app layer
	 * re-walking the session tree for every range it cycles through.
	 */
	activity: ActivityView | null;
	/**
	 * Long-running shells started by the Bash tool. In the store because the app
	 * layer only learns about them by polling the manager, and a dev server that
	 * is still up after the turn ended is exactly what the user needs told.
	 */
	backgroundShells: UiBackgroundShell[];
	/**
	 * The watch panel's subagent stop: the counts line, then one row per
	 * subagent, preformatted by the app layer because the registry and the
	 * ageing vocabulary live there. Lines rather than structured rows for the
	 * same reason the shell tail is lines — the panel draws what it was handed,
	 * and what a row says belongs to the layer that knows the fleet.
	 */
	watchSubagentLines: string[];
	/**
	 * The watch panel's facts stop: model, cost, context and cache, phrased
	 * where the readings are and drawn verbatim. The panel exists partly so
	 * these stop costing a `/status`, and a card and a band that describe the
	 * same session in the same words are the point of that.
	 */
	watchStatusLines: string[];
	/**
	 * Messages typed during a run, waiting to be delivered. Reported above the
	 * prompt because the transcript already holds them: what the user cannot see
	 * without this is that they have not been sent *yet*.
	 */
	queued: QueuedMessage[];
	tasks?: UiTask[];
	swarm: UiSwarmState | null;
	/**
	 * Active theme. Lives in the store so `/theme` can take effect immediately:
	 * the provider reads it from here, so a change rerenders the tree.
	 */
	theme: Theme;
	/**
	 * The palette the sealed rows were printed with — the half of the theme
	 * `<Static>` froze into the scrollback. Moves only when the transcript is
	 * actually reprinted under a new palette (`applyTheme`, and Ctrl+L's
	 * repaint); a picker preview recolors the live rows through the provider
	 * and leaves the printed ones alone, so it must not move this. The list
	 * keys its remount on this rather than on `theme` (`transcriptPaintKey`),
	 * which is what keeps arrow presses in the theme picker from wiping the
	 * screen and reprinting the whole transcript per keystroke. Equal to
	 * `theme` at rest.
	 */
	themeCommit: Theme;
	/** Display name of the active model. In the store so /model switching updates the status line live. */
	modelName: string;
	/**
	 * The level `/think` put in force, or absent when each model's own default
	 * runs. In the store because the command runs in the app layer and the session
	 * has no event for the change, and because the status row must follow it
	 * without a remount. Absent is also what keeps an idle row collapsed: a badge
	 * for a level nobody chose would cost a line of transcript per screen.
	 */
	thinkingLevel?: ThinkingLevel;
	/**
	 * The user's name for this session, when `/rename` gave it one. In the store
	 * because the terminal title reads it every frame after the app layer writes
	 * the sidecar; there is no session event for a rename, so the handle setter is
	 * the only way the new name can reach the screen.
	 */
	sessionTitle?: string;
	/**
	 * The permission mode, named by `describeModeChoice` — the label, not the id,
	 * because the id of the widest row (`agentNoSandbox`) is not a thing to put
	 * on a prompt.
	 *
	 * In the store rather than read from the session because the session cannot
	 * announce a change: `setMode` is a setter, and there is no event for it, so a
	 * label read straight off the session would go stale the moment `/mode` ran.
	 * That is the same reason `/vim` and `/emacs` are flags here rather than
	 * props, and the same reason `setModeLabel` sits on the app handle — the app
	 * layer is the only place that can tell the store what it just did.
	 */
	modeLabel: string;
	/**
	 * Modal vim editing in the prompt. In the store rather than a prop because
	 * `/vim` turns it on and off while the app is running — and because `/help`
	 * and the key-list overlay have to describe the editor that is actually up.
	 */
	vim: boolean;
	/**
	 * Modeless emacs editing in the prompt, and the second of an exclusive pair
	 * with {@link vim}. Stored beside it rather than as one three-valued field so
	 * that every existing reader of `vim` keeps meaning what it meant; the one
	 * place that has to have a single answer is `resolveEditingMode`, and the
	 * commands are what keep the two from both being on.
	 */
	emacs: boolean;
	/**
	 * Whether the holiday snowfall band is drawn above the prompt. In the store
	 * because `/snow` toggles it while the app is running and the settings file
	 * seeds it at mount; the animation itself lives inside `Snowfall`.
	 */
	snow: boolean;
	fireworks: boolean;
	/**
	 * Asked-for repaints of the transcript. `<Static>` prints its children once
	 * and only prints them again when the list remounts, so anything that wipes
	 * the terminal underneath a sealed transcript (Ctrl+L) has to ask for one.
	 * Only the identity of the value matters, which is why nothing resets it.
	 */
	paint: number;
	/**
	 * Where the repaint `paint` asked for starts, as an index into `entries`.
	 *
	 * Zero is the deliberate wipe — Ctrl+L, a theme commit — which empties the
	 * screen and so reprints the whole transcript. A resize repaint is a
	 * different shape: the terminal has reflowed the scrollback above the
	 * frame, and only the screenful the pane was showing has to come back.
	 * Printing past that would copy the transcript into the history a second
	 * time. Every writer of `paint` writes this in the same store update, so
	 * the two can never describe different repaints.
	 */
	paintFrom: number;
	/**
	 * When the oldest entry a bounded repaint prints is taller than the room it
	 * has (a long answer or tool result on screen when the window is resized),
	 * the rows it is clipped to and its full height, tagged with the `paint` it
	 * belongs to. The reprint shows the entry's tail within the viewport instead
	 * of printing the whole entry and scrolling the excess into history, where
	 * the same lines already sit.
	 */
	paintClip?: { paint: number; rows: number; fullRows: number };
}

export interface PermissionDialogState {
	callId: string;
	toolName: string;
	inputPreview: string;
	/**
	 * The same input in full, several lines, for the Ctrl+A view. The one-line
	 * preview is short on purpose; this is what makes the dialog answerable when
	 * a command is long enough that its tail is where the danger is.
	 */
	inputFull?: string;
	/**
	 * The change this input will make, for the tools whose input is a change
	 * (`Edit`, `Write`). Absent for every other tool and for an input the diff
	 * builder does not understand, in which case the dialog shows the preview.
	 */
	diff?: PermissionDiff;
	/**
	 * The answers to offer, named for what each one grants (permission-options).
	 * Absent when the host had no input to scope a rule to, in which case the
	 * dialog falls back to the widest truthful wording — the bare tool.
	 */
	options?: PermissionOption[];
	/**
	 * Requests still waiting behind this one, including it. Requests arrive
	 * concurrently (a turn runs several tools at once) and are answered in
	 * order, so the dialog says how many answers are queued rather than
	 * appearing to repeat itself.
	 */
	queueLength?: number;
	/**
	 * Who raised the request when that is not this session: an ask forwarded
	 * from a subagent ("subagent \"…\" (sidechain-…)"), so the answer does not
	 * have to guess which worker is waiting on it. Absent for the session's own
	 * calls, which are the only kind this dialog used to show.
	 */
	source?: string;
	/**
	 * The answer, with the two standing extras. `alwaysAllow` records a session
	 * grant for the scope the user was looking at; `alwaysAsk` records a session
	 * ask rule instead — they are opposite answers and never both true
	 * (permission-options). `message` is what the fourth answer collected: the
	 * sentence the model should act on instead. Optional so a caller that
	 * predates the fourth answer still resolves the plain ones.
	 */
	resolve: (allow: boolean, alwaysAllow: boolean, alwaysAsk?: boolean, message?: string) => void;
}

export interface UiQuestion {
	question: string;
	header: string;
	options: Array<{ label: string; description?: string }>;
	multiSelect?: boolean;
}

export interface QuestionDialogState {
	questions: UiQuestion[];
	/** Resolves with per-question selected labels; null = user cancelled. */
	resolve: (answers: string[] | null) => void;
}

/**
 * What a phrase confirmation asks for, and what it says while asking.
 *
 * The command supplies the two lists — they are the feature's own description,
 * not the dialog's copy — so the surface stays generic and the safety argument
 * lives beside the thing it describes. `sandbox` is the active sandbox's name,
 * shown because it is the confinement that remains.
 */
export interface PhraseConfirmRequest {
	/** The heading, e.g. "YOLO mode". */
	title: string;
	/** The exact phrase the user has to type, case included. */
	phrase: string;
	/** What stops running once the phrase is accepted. */
	off: string[];
	/** What still applies. */
	on: string[];
	/** The active sandbox, named. */
	sandbox: string;
	/** One line about who else is affected — workers already running, for YOLO. */
	note?: string;
}

export interface PhraseConfirmState extends PhraseConfirmRequest {
	/** Resolves true only for the exact phrase; false on Esc, abort or replacement. */
	resolve: (confirmed: boolean) => void;
}

/**
 * One line of text, asked for on purpose.
 *
 * Everything but `resolve` is the caller's: the surface draws the field and
 * decides nothing about the value — an empty answer, a validator's complaint,
 * and a cancellation are the three endings it knows.
 */
export interface TextPromptRequest {
	/** The heading, e.g. a variable name or "Base URL". */
	title: string;
	/** One line about what the answer is for, under the heading. */
	hint?: string;
	/** The field opens with this text, editable. */
	initial?: string;
	/** Draw the value as dots — for a secret. */
	mask?: boolean;
	/** Accept an empty answer (which resolves as "") instead of requiring one. */
	optional?: boolean;
	/**
	 * Judge the trimmed value; return the reason to keep the dialog open, or
	 * undefined to accept it. The rule lives beside the thing being asked for,
	 * not in this surface.
	 */
	validate?: (value: string) => string | undefined;
}

export interface TextPromptState extends TextPromptRequest {
	/** Resolves with the trimmed value, "" when an optional field was left empty, or null on cancel. */
	resolve: (value: string | null) => void;
}

/**
 * What the reviewer said about a plan.
 *
 * `approved: false` with no feedback is "keep planning, no note"; with feedback
 * it is the instruction the planner reads on rejection. `null`, one level up,
 * means the dialog was canceled rather than answered.
 */
export interface PlanReviewResult {
	approved: boolean;
	feedback?: string;
}

export interface PlanReviewDialogState {
	/** The plan text, as the model submitted it. */
	plan: string;
	/** Resolves with the answer; null = canceled (Esc, abort, replacement). */
	resolve: (result: PlanReviewResult | null) => void;
}

/**
 * Tool output kept per entry. Generous on purpose — transcript mode (Ctrl+O)
 * renders up to this much so real command output stays readable — while the
 * live view still truncates for layout.
 */
export const RESULT_TEXT_CAP = 16_000;

export function initialUiState(vim = false, emacs = false, modeLabel = "", snow = false, fireworks = false): UiState {
	return {
		entries: [],
		startupNotes: [],
		streamingText: "",
		thinkingText: "",
		thinkingExpanded: false,
		pendingTools: [],
		liveOutputs: {},
		statusPhase: "idle",
		dialog: null,
		question: null,
		planReview: null,
		picker: null,
		phraseConfirm: null,
		textPrompt: null,
		statusCard: null,
		activity: null,
		backgroundShells: [],
		watchSubagentLines: [],
		watchStatusLines: [],
		queued: [],
		swarm: null,
		theme: DEFAULT_THEME,
		themeCommit: DEFAULT_THEME,
		modelName: "",
		modeLabel,
		vim,
		emacs,
		snow,
		fireworks,
		paint: 0,
		paintFrom: 0,
	};
}

function previewInput(input: unknown): string {
	if (input === null || input === undefined) return "";
	const text = typeof input === "string" ? input : JSON.stringify(input);
	return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * The text an update contributes to the running tool's window, whatever shape it
 * wrapped it in.
 *
 * `partial` is `unknown` by design — every tool decides what progress looks like
 * — so the only things worth rendering here are text and the reason a call
 * failed: a tool whose update is a percentage or a count has nothing for the
 * output window, and an MCP call that failed reports why on this channel before
 * its result lands. Dropping that report left a server that timed out saying
 * nothing at all on screen.
 */
function streamedText(partial: unknown): string | undefined {
	if (typeof partial === "string") return partial;
	if (typeof partial !== "object" || partial === null) return undefined;
	const record = partial as Record<string, unknown>;
	const value = record.partialOutput;
	if (typeof value === "string") return value;
	const mcpError = record.mcpError;
	return typeof mcpError === "string" && mcpError !== "" ? mcpError : undefined;
}

/**
 * Extract the primary preview for common tools (command, path, pattern,
 * description). The key list is ordered by priority: `description` sits last
 * because a Task row has nothing better to show than its one-line summary,
 * while a Bash call carrying both must keep showing its command — the row used
 * to fall through to the JSON dump for Task, which is a preview of nothing.
 */
export function toolPreview(_toolName: string, input: unknown): string {
	if (typeof input !== "object" || input === null) return previewInput(input);
	const record = input as Record<string, unknown>;
	const key = ["command", "file_path", "pattern", "path", "description"].find(
		(k) => k in record && record[k] !== undefined && record[k] !== null,
	);
	if (key) return previewInput(record[key]);
	return previewInput(input);
}

/**
 * How much of an input the Ctrl+A view shows. Generous — a command long enough
 * to be truncated here is a command nobody can read at a glance anyway — but
 * bounded, because this string is held in React state and rendered every frame.
 */
export const INPUT_FULL_MAX = 4000;

/**
 * The whole tool input for the Ctrl+A view, key by key, instead of the one-line
 * preview that trims it to 120 characters.
 *
 * The preview answers "roughly what is this"; this answers "yes, and what was
 * on the end of it", which is the question that matters when the payload is a
 * long command or a diff.
 */
export function toolFullView(_toolName: string, input: unknown): string {
	const text = typeof input === "string" ? input : (JSON.stringify(input, null, 2) ?? "");
	if (text.length <= INPUT_FULL_MAX) return text;
	return `${text.slice(0, INPUT_FULL_MAX)}\n… (${text.length - INPUT_FULL_MAX} more characters)`;
}

/** Characters of a dropped message shown in its preview line. */
const DROPPED_PREVIEW_CHARS = 200;

/** Dropped messages named one by one before the rest are only counted. */
const DROPPED_PREVIEW_MAX = 10;

/**
 * The text of what an abort discarded, from the event that carries it.
 *
 * The run's own report is authoritative; the store's queue is the fallback for
 * an event from a host that predates the payload. Steering is listed after
 * follow-ups because that is the order the turn would have delivered them in.
 */
function droppedQueueTexts(event: Extract<AgentEvent, { type: "agent_end" }>, queued: QueuedMessage[]): string[] {
	if (event.interrupted) return [...event.interrupted.followUp, ...event.interrupted.steering];
	return queued.map((message) => message.text);
}

/** One dropped message, flattened to a line and bounded for the transcript. */
function previewDropped(text: string): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > DROPPED_PREVIEW_CHARS ? `${oneLine.slice(0, DROPPED_PREVIEW_CHARS)}…` : oneLine;
}

/**
 * The cache channels of one request, or nothing when no cache was involved.
 *
 * No cache activity means no footer. A provider without prompt caching reports
 * zeros for every turn, and a line of zeros under every answer would be noise
 * that says nothing about the session; the first turn that ever writes or reads
 * a cached byte is the one worth showing, and every turn after it inherits the
 * comparison.
 */
export function cacheChannels(usage: Usage | undefined): CacheChannels | undefined {
	if (usage === undefined) return undefined;
	const prompt = usage.promptTotal ?? usage.cacheRead + usage.cacheWrite + usage.input;
	if (prompt <= 0 || (usage.cacheRead === 0 && usage.cacheWrite === 0)) return undefined;
	return { read: usage.cacheRead, write: usage.cacheWrite, prompt };
}

/**
 * Close the in-flight thinking block into a transcript entry. Used at
 * `thinking_end` and as the fallback when text, a tool call, the turn or the
 * run starts or ends without that event, so a thought is never dropped or
 * committed twice.
 */
function closeThinking(state: UiState, content?: string): UiState {
	const text = content ?? state.thinkingText;
	const startedAt = state.thinkingStartedAt;
	const cleared: UiState = { ...state, thinkingText: "", thinkingStartedAt: undefined };
	if (text.trim().length === 0) return cleared;
	const durationMs = startedAt === undefined ? undefined : Math.max(0, Date.now() - startedAt);
	return {
		...cleared,
		entries: [...cleared.entries, { kind: "thinking", text, ...(durationMs === undefined ? {} : { durationMs }) }],
	};
}

export function reduceEvent(state: UiState, event: AgentEvent): UiState {
	switch (event.type) {
		case "agent_start":
			return { ...state, statusPhase: "thinking", retry: undefined };

		case "retry":
			// The attempt just failed and the next one is `delayMs` away. Stamped
			// here so the status row can count down without another event.
			return {
				...state,
				retry: { attempt: event.attempt, untilMs: Date.now() + event.delayMs, message: event.message },
			};

		case "fallback":
			// A descent is otherwise invisible until an answer arrives from a model
			// the user did not pick. A durable line, not a status phrase: by the time
			// the answer is read, the switch is part of the transcript's history.
			return {
				...state,
				entries: [
					...state.entries,
					{
						kind: "info",
						text: `[model fallback] ${event.from.provider}/${event.from.id} → ${event.to.provider}/${event.to.id}: ${event.reason}`,
					},
				],
			};

		case "turn_start":
			// A turn only starts after the loop has drained both queues into the
			// transcript (steering right before, follow-ups just before that), so
			// anything still listed as waiting has been delivered and is now a
			// user message in the entries above.
			return {
				...state,
				streamingText: "",
				thinkingText: "",
				thinkingStartedAt: undefined,
				statusPhase: "thinking",
				retry: undefined,
				queued: state.queued.length > 0 ? [] : state.queued,
			};

		case "message_update": {
			// Incremental append from the delta itself — rejoining the full
			// content array per delta is O(n²) on long responses. Any update means
			// the attempt that was being waited out has started answering, so the
			// retry line goes regardless of what the delta carries.
			const resumed = state.retry ? { ...state, retry: undefined } : state;
			const ae = event.assistantMessageEvent;
			switch (ae.type) {
				case "thinking_start":
					return { ...resumed, thinkingText: "", thinkingStartedAt: Date.now() };
				case "thinking_delta":
					return {
						...resumed,
						thinkingText: resumed.thinkingText + ae.delta,
						thinkingStartedAt: resumed.thinkingStartedAt ?? Date.now(),
					};
				case "thinking_end":
					return closeThinking(resumed, ae.content || resumed.thinkingText);
				case "text_start":
					return {
						...closeThinking(resumed),
						statusPhase: "responding",
						streamingText: "",
					};
				case "text_delta":
					return {
						...resumed,
						statusPhase: "responding",
						streamingText: resumed.streamingText + ae.delta,
					};
				case "toolcall_start":
					return closeThinking(resumed);
				default:
					return resumed;
			}
		}

		case "turn_end": {
			// The usage belongs to the message that just finished, so it is read
			// here and lives with the row it describes — a later turn's numbers
			// never overwrite an earlier row's.
			const cache = cacheChannels(event.message.usage);
			const base = state.thinkingText.trim().length > 0 ? closeThinking(state) : state;
			return {
				...base,
				entries: [
					...base.entries,
					...(base.streamingText
						? [
								{
									kind: "assistant",
									text: base.streamingText,
									...(event.message.incomplete ? { incomplete: true as const } : {}),
									...(cache ? { cache } : {}),
								} as UiEntry,
							]
						: []),
				],
				streamingText: "",
				thinkingText: "",
				thinkingStartedAt: undefined,
				retry: undefined,
				statusPhase: event.toolResults.length > 0 ? "tools" : "idle",
			};
		}

		case "tool_execution_start": {
			const diff = permissionDiff(event.toolName, event.input);
			return {
				...state,
				statusPhase: "tools",
				pendingTools: [...state.pendingTools, { callId: event.callId, toolName: event.toolName }],
				entries: [
					...state.entries,
					{
						kind: "toolUse",
						callId: event.callId,
						toolName: event.toolName,
						inputPreview: toolPreview(event.toolName, event.input),
						...(diff ? { diff } : {}),
					},
				],
			};
		}

		case "tool_execution_update": {
			const text = streamedText(event.partial);
			if (text === undefined) return state;
			return { ...state, liveOutputs: { ...state.liveOutputs, [event.callId]: text } };
		}

		case "tool_execution_end": {
			const content = Array.isArray(event.result.content) ? event.result.content : [];
			const full = content
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			// Measured before the cut: a reader of the transcript needs to know how
			// much is missing, and the cut string cannot tell them that.
			const resultText = full.slice(0, RESULT_TEXT_CAP);
			// The result supersedes the stream: keeping both would hold every
			// command's output in memory for the life of the session.
			const liveOutputs = { ...state.liveOutputs };
			delete liveOutputs[event.callId];
			return {
				...state,
				liveOutputs,
				pendingTools: state.pendingTools.filter((p) => p.callId !== event.callId),
				entries: state.entries.map((entry) =>
					entry.kind === "toolUse" && entry.callId === event.callId
						? {
								...entry,
								resultText,
								isError: event.result.isError,
								resultTotalChars: full.length,
								resultTruncated: full.length > RESULT_TEXT_CAP,
								...(event.result.interrupted ? { interrupted: true as const } : {}),
							}
						: entry,
				),
			};
		}

		case "agent_end": {
			const base = state.thinkingText.trim().length > 0 ? closeThinking(state) : state;
			const entries = [...base.entries];
			if (base.streamingText) {
				// The text on screen belongs to the run's last assistant message,
				// which is the one the failure or abort marked. Reaching for the
				// last rather than any member: an earlier turn can be incomplete
				// too, and inheriting its marker would misdate this one.
				const last = [...event.messages].reverse().find((message) => message.role === "assistant");
				const cache = last?.role === "assistant" ? cacheChannels(last.usage) : undefined;
				entries.push({
					kind: "assistant",
					text: base.streamingText,
					...(last?.role === "assistant" && last.incomplete ? { incomplete: true as const } : {}),
					...(cache ? { cache } : {}),
				});
			}
			if (event.reason === "error" && event.errorMessage) {
				// The kind is classified, but the next move belongs to the host:
				// `/login`, `/model`, `/compact` are commands this layer has never
				// heard of. The remedy is printed under the error rather than
				// replacing it, so the cause stays readable on its own.
				entries.push({
					kind: "error",
					text: `Error: ${event.errorMessage}${event.errorRemedy ? `\n${event.errorRemedy}` : ""}`,
				});
			} else if (event.reason === "aborted") {
				// The run these were queued for is gone, and the session dropped
				// them with it. Saying so is the difference between a message that
				// was refused and one that was silently thrown away — and the
				// previews say *which* messages, which a count alone cannot.
				const dropped = droppedQueueTexts(event, state.queued);
				const count = dropped.length;
				entries.push({
					kind: "info",
					text:
						count > 0
							? `[interrupted · ${count} queued message${count === 1 ? "" : "s"} dropped · type a new message to continue]`
							: "[interrupted · type a new message to continue]",
				});
				for (const text of dropped.slice(0, DROPPED_PREVIEW_MAX)) {
					entries.push({ kind: "info", text: `Dropped: "${previewDropped(text)}"` });
				}
				if (count > DROPPED_PREVIEW_MAX) {
					entries.push({ kind: "info", text: `… and ${count - DROPPED_PREVIEW_MAX} more` });
				}
			}
			return {
				...base,
				entries,
				streamingText: "",
				thinkingText: "",
				thinkingStartedAt: undefined,
				retry: undefined,
				pendingTools: [],
				liveOutputs: {},
				statusPhase: "idle",
				// A run that ended naturally has already drained them into the
				// transcript; the ones left here ended with it.
				queued: [],
			};
		}

		default:
			return state;
	}
}

/**
 * Apply one buffered burst of streaming events as a single update.
 *
 * `connectSessionToStore` holds text/thinking deltas and tool output updates
 * for one frame and hands the batch here. Concatenating the string deltas and
 * collapsing tool updates to their latest value turns a burst into one state
 * copy instead of one per token. Any other event falls back to the sequential
 * reducer, so ordering stays exactly what the event stream said.
 */
export function reduceEvents(state: UiState, events: AgentEvent[]): UiState {
	if (events.length === 0) return state;
	let messageDeltas = true;
	let toolUpdates = true;
	for (const event of events) {
		if (event.type === "tool_execution_update") {
			messageDeltas = false;
			continue;
		}
		if (event.type === "message_update") {
			const kind = event.assistantMessageEvent.type;
			if (kind === "text_delta" || kind === "thinking_delta") {
				toolUpdates = false;
				continue;
			}
		}
		messageDeltas = false;
		toolUpdates = false;
		break;
	}
	if (messageDeltas) {
		let thinking = "";
		let text = "";
		for (const event of events) {
			if (event.type !== "message_update") continue;
			const ae = event.assistantMessageEvent;
			if (ae.type === "thinking_delta") thinking += ae.delta;
			else if (ae.type === "text_delta") text += ae.delta;
		}
		if (!thinking && !text) return state.retry !== undefined ? { ...state, retry: undefined } : state;
		const next: UiState = { ...state, retry: undefined };
		if (thinking) {
			next.thinkingText = state.thinkingText + thinking;
			next.thinkingStartedAt = state.thinkingStartedAt ?? Date.now();
		}
		if (text) {
			next.streamingText = state.streamingText + text;
			next.statusPhase = "responding";
		}
		return next;
	}
	if (toolUpdates) {
		let liveOutputs: Record<string, string> | undefined;
		for (const event of events) {
			if (event.type !== "tool_execution_update") continue;
			const text = streamedText(event.partial);
			if (text === undefined) continue;
			if (liveOutputs === undefined) liveOutputs = { ...state.liveOutputs };
			liveOutputs[event.callId] = text;
		}
		return liveOutputs === undefined ? state : { ...state, liveOutputs };
	}
	return events.reduce(reduceEvent, state);
}

/** A streamed delta reduced to the part the UI will apply. */
export type StreamDelta =
	| { kind: "text"; delta: string }
	| { kind: "thinking"; delta: string }
	| { kind: "tool"; callId: string; partial: unknown };

/**
 * Apply one buffered burst of streaming deltas without retaining the full
 * partial message snapshots that `AgentEvent` carries. This is the hot-path
 * sibling of {@link reduceEvents}: the caller keeps only the delta strings and
 * the latest tool output, so a fast stream does not hold a dozen full assistant
 * message copies until the next frame.
 */
export function reduceStreamDeltas(state: UiState, deltas: readonly StreamDelta[]): UiState {
	if (deltas.length === 0) return state;
	let sawMessage = false;
	let thinking = "";
	let text = "";
	let liveOutputs: Record<string, string> | undefined;
	for (const delta of deltas) {
		if (delta.kind === "thinking") {
			sawMessage = true;
			thinking += delta.delta;
			continue;
		}
		if (delta.kind === "text") {
			sawMessage = true;
			text += delta.delta;
			continue;
		}
		const output = streamedText(delta.partial);
		if (output === undefined) continue;
		if (liveOutputs === undefined) liveOutputs = { ...state.liveOutputs };
		liveOutputs[delta.callId] = output;
	}
	let next: UiState | undefined;
	if (sawMessage) {
		if (!thinking && !text) {
			next = state.retry !== undefined ? { ...state, retry: undefined } : undefined;
		} else {
			next = { ...state, retry: undefined };
			if (thinking) {
				next.thinkingText = state.thinkingText + thinking;
				next.thinkingStartedAt = state.thinkingStartedAt ?? Date.now();
			}
			if (text) {
				next.streamingText = state.streamingText + text;
				next.statusPhase = "responding";
			}
		}
	}
	if (liveOutputs !== undefined) {
		next = next === undefined ? { ...state, liveOutputs } : { ...next, liveOutputs };
	}
	return next ?? state;
}

/**
 * The transcript a session already has, as renderable rows.
 *
 * `reduceEvent` turns live events into rows, and a resumed session emits none
 * for the conversation it arrives with — the messages are pushed into the
 * session and nothing else happens, so connecting a store to it left the
 * screen blank while the model answered with the full history in mind. This
 * is the missing half: the same rows, built from the messages themselves.
 *
 * Two messages in the array are not the user's. A compaction boundary is a
 * marker line, not something to read back as their words; the loop's own
 * length-recovery message is not shown at all. A tool result attaches to the
 * row of the call it answers — and one whose call is gone, which is what a
 * session file that lost a line leaves behind, is dropped rather than shown
 * as output from nowhere.
 */
export function entriesFromMessages(messages: readonly AgentMessage[]): UiEntry[] {
	const entries: UiEntry[] = [];
	// The rows a later toolResult attaches to, by call id. Each object is
	// pushed into `entries` first and filled in place, so the array that is
	// returned is the array that was finished.
	const toolRows = new Map<string, Extract<UiEntry, { kind: "toolUse" }>>();
	for (const message of messages) {
		if (message.role === "user") {
			// The task-scale contract is guidance to the model, not something the
			// user typed; the stored message carries it, the transcript does not
			// show it. Stripping is a prefix match, so user text is never touched.
			const text = stripTaskScale(
				typeof message.content === "string" ? message.content : textOfBlocks(message.content),
			);
			if (text.trim().length === 0) continue;
			if (isCompactionBoundary(message)) {
				entries.push({ kind: "info", text: COMPACTION_BOUNDARY_LEAD });
				continue;
			}
			if (text.trim().startsWith(LENGTH_RECOVERY_MESSAGE)) continue;
			entries.push({ kind: "user", text });
			continue;
		}
		if (message.role === "assistant") {
			// Text runs and tool calls keep their order inside the message; a run
			// of text is one row, and a message with nothing but tool calls gets
			// no assistant row at all.
			let textRun: string[] = [];
			let lastTextRow: Extract<UiEntry, { kind: "assistant" }> | undefined;
			const flushText = (incomplete = false): void => {
				const text = textRun.join("\n");
				if (text.trim().length > 0) {
					const row: Extract<UiEntry, { kind: "assistant" }> = {
						kind: "assistant",
						text,
						...(incomplete ? { incomplete: true as const } : {}),
					};
					entries.push(row);
					lastTextRow = row;
				}
				textRun = [];
			};
			for (const block of message.content) {
				if (block.type === "text") {
					textRun.push(block.text);
				} else if (block.type === "thinking") {
					if (block.thinking.trim().length > 0) {
						flushText();
						entries.push({ kind: "thinking", text: block.thinking });
					}
				} else if (block.type === "toolCall") {
					flushText();
					const input = parseToolArguments(block.arguments);
					const diff = permissionDiff(block.name, input);
					const row: Extract<UiEntry, { kind: "toolUse" }> = {
						kind: "toolUse",
						callId: block.id,
						toolName: block.name,
						inputPreview: toolPreview(block.name, input),
						...(diff ? { diff } : {}),
					};
					toolRows.set(block.id, row);
					entries.push(row);
				}
			}
			// Only the trailing run can be the one the cut landed on: text
			// followed by a tool call was finished before the call was made.
			flushText(message.incomplete === true);
			// The channels describe the whole message, so they attach to its last
			// text row — where a reader finishes reading it. A message that is all
			// tool calls has no row to carry them, and inventing one would put a
			// cache line under text the user never saw.
			const cache = cacheChannels(message.usage);
			if (cache && lastTextRow) lastTextRow.cache = cache;
			continue;
		}
		const row = toolRows.get(message.toolCallId);
		if (!row) continue;
		row.resultText = textOfBlocks(message.content).slice(0, RESULT_TEXT_CAP);
		row.isError = message.isError;
		// No `resultTruncated` from a restored transcript: the stored text was
		// already capped when it was written, so its length proves nothing about
		// what the call really printed.
		if (message.interrupted) row.interrupted = true;
	}
	return entries;
}

/** A block array's text, in order — the same join the live reducer writes. */
function textOfBlocks(blocks: readonly (TextContent | ImageContent)[]): string {
	return blocks
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/**
 * Tool arguments are a JSON string on the wire. A shape that does not parse
 * is previewed as the raw string — the row still says what was asked for.
 */
function parseToolArguments(argumentsText: string): unknown {
	try {
		return JSON.parse(argumentsText);
	} catch {
		return argumentsText;
	}
}
