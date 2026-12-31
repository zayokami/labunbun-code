/**
 * The key list behind `?` and the one-line hint under the prompt.
 *
 * The rows are spelled out here rather than scraped from the components, so this
 * file is the single place that can drift from reality — which is why the
 * overlay test walks every advertised key. A shortcut list that lies is worse
 * than no list.
 */
import { MODE_CHOICES } from "@labunbun/agent";
import type { EditorKind } from "./editing-mode.ts";
import { t } from "./i18n.ts";
import type { VimMode } from "./vim.ts";

export interface ShortcutGroup {
	title: string;
	rows: Array<[keys: string, what: string]>;
}

/** Below this only what a first-time user needs survives. */
export const HINT_SHORT_MIN_COLUMNS = 60;
/** Above this the `?` overlay lays its groups out in two columns. */
export const SHORTCUT_TWO_COLUMN_MIN_COLUMNS = 72;

/**
 * What Escape does right now. With vim it depends on the mode: leaving insert or
 * cancelling a selection never reaches the session's interrupt, so one fixed
 * "Esc interrupt" was wrong half the time.
 *
 * Emacs is the case that looks like it should differ and does not. There is no
 * mode to leave, so `EmacsEngine` declines the key and the REPL's own interrupt
 * stands — the same answer the no-editor case gives, reached for a different
 * reason.
 */
export function escapeHint(editor: EditorKind, vimMode: VimMode): string {
	if (editor !== "vim") return t("tui.shortcuts.hint.escInterrupt");
	if (vimMode === "insert") return t("tui.shortcuts.hint.escNormal");
	if (vimMode.startsWith("visual")) return t("tui.shortcuts.hint.escCancel");
	return t("tui.shortcuts.hint.escInterrupt");
}

/**
 * The prompt's key hint, folded to what fits: one row, never wrapping, because
 * a hint that spills onto a second line pushes the prompt up and down as the
 * user resizes. The rest of the key list lives in the `?` overlay.
 *
 * While a turn is running the key meanings change, so the legend does too:
 * Enter no longer sends a new turn, it queues the buffer (or steers it into the
 * run when the turn can take it), and Tab queues. A row that still said
 * "Enter send" was a caption for a key that did something else, which is the
 * class of lie the shortcut overlay's tests exist to catch.
 */
export function hintLine(
	columns: number,
	opts: { editor: EditorKind; vimMode: VimMode; busy?: boolean; canSteer?: boolean; hasDraft?: boolean },
): string {
	const esc = escapeHint(opts.editor, opts.vimMode);
	if (opts.busy) {
		// The Esc clause stays the editor's answer even here: under vim insert the
		// key leaves insert before it can reach the session's interrupt.
		const enter = opts.canSteer ? t("tui.shortcuts.hint.enterSteer") : t("tui.shortcuts.hint.enterQueue");
		// Tab has nothing to do with an empty buffer, and without steering it
		// would only repeat Enter. A legend that names an inert key teaches the
		// user to distrust the rest of the row.
		const tab = opts.canSteer && opts.hasDraft !== false ? ` · ${t("tui.shortcuts.hint.tabQueue")}` : "";
		if (columns >= HINT_SHORT_MIN_COLUMNS) return `${enter}${tab} · ${esc}`;
		return `${enter} · ${esc}`;
	}
	// The rest of the key list lives in the `?` overlay; the prompt's legend
	// keeps only what sends the buffer and where the two lists are. Escape is
	// named here only when vim gives it a mode meaning — at rest the other
	// editors have nothing for it to interrupt.
	const escClause = opts.editor === "vim" ? ` · ${esc}` : "";
	const send = t("tui.shortcuts.hint.enterSend");
	if (columns >= HINT_SHORT_MIN_COLUMNS) {
		return `${send}${escClause} · ${t("tui.shortcuts.hint.keys")} · ${t("tui.shortcuts.hint.help")}`;
	}
	return `${send}${escClause} · ${t("tui.shortcuts.hint.help")}`;
}

/**
 * Every group the overlay shows. `commands` is the caller's merged command table
 * (built-ins plus whatever the app layer registered), so `/help` and this list
 * cannot disagree about what a command is called.
 */
export function shortcutGroups(opts: {
	editor: EditorKind;
	vimMode?: VimMode;
	commands?: Array<[string, string]>;
}): ShortcutGroup[] {
	const vim = opts.editor === "vim";
	const emacs = opts.editor === "emacs";
	const groups: ShortcutGroup[] = [
		{
			title: "Prompt",
			rows: [
				["Enter", "send"],
				["Shift+Enter", "newline"],
				["↑ / ↓", "history"],
				// Three editors, three different answers. Under emacs `C-r` is
				// `isearch-backward`, so "search history" is false there — the row
				// names the search the key actually starts. A row that names a command
				// the key cannot reach is the failure this file's header is about.
				[
					"Ctrl+R",
					vim ? "search history (redo in vim normal)" : emacs ? "incremental search backward" : "search history",
				],
				["Esc", escapeHint(opts.editor, opts.vimMode ?? "insert")],
				// "insert mode" was the mode name when there was one editor and
				// nothing else could be true; under Emacs the parenthetical would
				// be false, so it is a fact about vim and stays under vim.
				["Tab", vim ? "complete (insert mode)" : "complete command or file"],
				// Its own row rather than a parenthetical on the Tab row above,
				// because the two are different keys that arrive as the same Ink flag
				// with one modifier apart, and the modifier is the whole of the
				// difference. A row that read "complete · change mode" would be a
				// sentence about a key nobody presses.
				//
				// The four names are read out of `MODE_CHOICES` rather than typed here,
				// because this file's own header is about lists that drift and a
				// hand-written arrow chain is the same class of bug: a fifth row would
				// leave the overlay promising a cycle it no longer has.
				["Shift+Tab", `cycle permission mode (${MODE_CHOICES.map((c) => c.label).join(" → ")})`],
				// Both keys below are the host's in every editor. `C-o` and `C-t`
				// used to be reserved by `EmacsEngine`; the claims never stopped the
				// REPL from receiving the keys (ink hands every key to every active
				// hook separately, `node_modules/ink/build/hooks/use-input.js:115-123`),
				// and the engine no longer declares them, so the rows name the host
				// action plainly. (The `Ctrl+R` row above is the case where the key is
				// the engine's and the row names the command it runs.)
				["Ctrl+O", "transcript"],
				["Ctrl+E", "show or hide thinking text"],
				// The same key opens both layouts: the two-column split where the
				// terminal can hold it, the bottom band everywhere else. Naming the
				// split first is the honest order — it is what a wide terminal gets.
				["Ctrl+T", "watch view: split transcript + watch (panel when narrow)"],
				// The one host key neither engine contests — vim's ctrl block
				// forwards everything but C-r, and the emacs engine binds no C-v at
				// all — so unlike the two rows above this one needs no "taken"
				// caveat. The open question is the terminal, not the editor:
				// Windows Terminal may claim C-v as paste before the app sees it,
				// which is a real-machine check the design page records.
				["Ctrl+V", "watch panel: cycle source (shells → subagents → status)"],
				// The jump key, and the second row that depends on the editor. The
				// engine claims it first: `M-1`..`M-9` are `digit-argument` in
				// `EmacsEngine` (`emacs.ts:1292-1296`), and because ink delivers each
				// key to both the engine and the REPL, the REPL's jump branch stands
				// down under emacs rather than letting one press both arm a count and
				// move the panel. So under emacs the key is the engine's, and the row
				// says so in the vocabulary the `Ctrl+R` row uses.
				[
					"Alt+1..9",
					emacs ? "taken — M-1..9 arms a count in the prompt (see the Emacs group)" : "watch panel: jump to that shell",
				],
				["Ctrl+L", "clear screen"],
				["Ctrl+C", "exit (twice when idle)"],
			],
		},
	];
	if (vim) {
		groups.push({
			title: "Vim",
			rows: [
				["i / a", "insert before / after"],
				["Esc", "leave insert"],
				["v / V", "character / line selection"],
				["Esc", "cancel selection"],
				["m{a-z}", "set a named mark"],
				["'{a-z} / `{a-z}", "jump to mark's line / exact position"],
				["Ctrl+R", "redo"],
			],
		});
	}
	if (emacs) {
		// Only what the engine *runs*. It also claims `M-z` and the rest of its reserved table,
		// consuming them so they cannot fall through as stray characters, so naming them here as
		// if they worked would be the same lie in a new place. They are left out rather than
		// listed as pending.
		groups.push({
			title: "Emacs",
			rows: [
				["C-a / C-e", "start / end of line"],
				["C-f / C-b", "character forward / back"],
				["C-n / C-p", "line down / up"],
				// `C-s` and `C-r` were reserved keys until isearch landed; they are
				// commands now, and the rows name the direction each one searches.
				["C-s", "incremental search forward"],
				["C-r", "incremental search backward"],
				["M-f / M-b", "word forward / back"],
				["M-{ / M-}", "paragraph back / forward"],
				["M-a / M-e", "sentence back / forward"],
				["M-h", "mark paragraph"],
				["M-@", "mark and move over word"],
				["M-\\", "delete spaces and tabs around point"],
				// uemacs's `goto-matching-fence`; GNU gives the key to `forward-sexp`. The
				// divergence is named on the command in `emacs.ts`, where the key is taken.
				["M-C-F", "jump to the matching bracket"],
				["M-u / M-l / M-c", "upcase / downcase / capitalize word"],
				// GNU's `transpose-words` on its own key, and uemacs's `transpose-chars`
				// relocated from the watch panel's `C-t`; `emacs.ts` records both decisions.
				["M-t", "transpose the word at point with the next"],
				["M-o", "transpose the characters around point (uemacs's C-t)"],
				["C-k", "kill to end of line"],
				["C-w", "kill region"],
				["M-w", "copy region as kill"],
				["M-C-w", "make the next kill append"],
				["C-d / C-h", "delete forward / back"],
				["C-y / M-y", "yank / rotate the kill ring"],
				["C-u", "count prefix (×4 per press)"],
				["M-1..9 / M--", "digit prefix / negative"],
				["C-SPC", "set mark; twice toggles the region"],
				// uemacs's spellings of the same command; GNU binds these two keys to
				// `cycle-spacing` and `xref-find-definitions` instead, and the engine notes
				// the divergence where the keys are taken.
				["M-SPC / M-.", "set mark; the same command as C-SPC"],
				["C-x h", "mark whole buffer"],
				["C-x C-x", "exchange point and mark"],
				// The second implemented member of `ctl-x-map`. Its two aliases are the ones
				// this build cannot have: `C-/` is not a byte most terminals send, and `C-_`
				// is the byte a terminal sends for `M--`, which is `negative-argument` here.
				// `emacs.ts` says so where the two decisions are made.
				["C-x u", "undo"],
				["C-x C-u / C-x C-l", "upcase / downcase the region"],
				["C-x C-o", "delete blank lines around point"],
				// Listed with the caveat rather than left out, because it is Emacs's `dd`
				// and a reader coming from Emacs will look for it — but `EmacsKey` has to be
				// told to set `ctrlShiftBackspace`, and no terminal sends the combination,
				// so a user pressing it here may get nothing at all. Saying so is the point.
				["C-S-BS", "kill whole line (most terminals never send it)"],
				// The uemacs alias for the command `[C-backspace]` above runs (GNU gives the
				// key to `mark-defun`). Same reachability caveat: meta and ctrl have to
				// arrive together for the engine to see it.
				["M-C-H", "kill the word before (most terminals never send it)"],
			],
		});
	}
	if (opts.commands && opts.commands.length > 0) {
		groups.push({ title: "Commands", rows: opts.commands });
	}
	return groups;
}

/**
 * Split the groups into two columns of roughly equal height, for a wide
 * terminal. Groups are kept whole: half a key list under a heading is the kind
 * of layout that makes a reader think entries are missing.
 */
export function splitShortcutGroups(groups: ShortcutGroup[]): [ShortcutGroup[], ShortcutGroup[]] {
	const columns: [ShortcutGroup[], ShortcutGroup[]] = [[], []];
	const heights = [0, 0];
	for (const group of groups) {
		// Rows plus the title line, which is part of the column's height too.
		const height = group.rows.length + 1;
		const target = heights[0] <= heights[1] ? 0 : 1;
		columns[target].push(group);
		heights[target] += height;
	}
	return columns;
}
