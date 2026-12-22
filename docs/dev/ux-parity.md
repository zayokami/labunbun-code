# UX parity with Claude Code 2.1.289

This note compares the interaction surface of LaBunbun Code with Claude Code 2.1.289. It records the four gaps that the 2026-10-19 wave closed, the feedback the 2026-10-20 wave added, the parts that were already there, and the parts that this app will not build. Claude Code is proprietary. Every behavior here is a clean-room implementation from observed behavior. No source code and no prompt text moved between the two trees.

## What this wave added

| Area | Claude Code 2.1.289 | LaBunbun Code now | Code |
| --- | --- | --- | --- |
| Approval diff | The permission question shows a unified diff. Word-level highlight is available. `Ctrl+O` expands the tool card, not the question. | `Edit` and `Write` questions show a unified diff; a paired line marks the words that differ in bold. `Ctrl+A` swaps in the raw input and swaps back. Every other tool keeps its one-line preview. | `packages/tui/src/permission-diff.ts:79`, `packages/tui/src/components/PermissionDialog.tsx:253` |
| Picker search | The `Select` base has a search mode. `/model` opens in it. `/resume` filters as you type. | Every `ListPickerDialog` filters on label and description. `/resume` and the other lists share the same four match tiers. | `packages/tui/src/filter-rank.ts:34`, `packages/tui/src/components/ListPickerDialog.tsx:131` |
| Session title | `/resume` offers `ctrl+r` rename. The name persists with the session. | `/rename <title>` writes a sidecar. The name replaces the directory name in the terminal title and becomes the `/resume` row label. | `packages/coding-agent/src/session-title.ts:19`, `packages/coding-agent/src/interactive.ts:3803` |
| Session preview | `/resume` offers `space` preview for the highlighted session. | `Space` opens a preview of the highlighted session in `/resume`. `Esc` closes the panel first, then the list. | `packages/coding-agent/src/session-preview.ts:133`, `packages/tui/src/components/ListPickerDialog.tsx:310` |

### Approval diff

The question is whether a change is acceptable. A JSON input asks the reader to align two escaped strings by eye. The diff shows the change in the shape it will take on disk.

- The view covers `Edit` and `Write` only. Any other tool, or an input whose fields do not fit, returns no diff and keeps the old preview.
- The body is a line-level LCS when each side has 20 lines or fewer. Above that bound the view shows one removed block and then one added block, and says so.
- Inside that aligned body, each removed line is paired with the added line in the same position and compared word by word. The words that differ are drawn in bold on the line's own colour. A pair whose sides share less than 30% of their text, or that exceeds 160 tokens a side, keeps the single line colour; so does an unaligned body and every `Write` line, which has no removed side to compare against.
- A line is cut at 240 code points. The body is cut at 40 lines. Each cut adds a notice. A notice about omitted lines ends with `ctrl+a for the full input.`
- `replace_all` adds the notice `Every occurrence will be replaced.`
- ANSI escapes and control characters are removed. Tab is kept, because alignment is its job.
- `Ctrl+A` still shows the raw input. A second `Ctrl+A` returns to the diff.
- `y` allows once, `n` denies, and `a` takes the standing "don't ask again" answer when the list offers one. An escalated Bash call offers no standing answer, so `a` does nothing there. The hint row names `y` and `a`; Esc already stands for deny.

### Picker search

- Typing appends to the query. Backspace and Delete remove one code point. `Ctrl+U` clears the query. `Esc` cancels.
- A row matches on its label or its description. The four tiers are prefix, word-start prefix, substring, and subsequence. A better tier sorts first. Items in the same tier keep their original order.
- The list shows 8 rows and scrolls around the highlight. The header reports `N matches`. An empty result reports `No matches`.
- The caller receives the original item index, not the position in the filtered view.
- `onHighlight` receives that same original index. The theme picker keeps its live preview behavior.

### Slash completion

- The completion list ranks command names and descriptions with the same tiers, without the subsequence tier. A subsequence match over a long command description is noise, not a match a person meant.
- The bare `/` still lists every command in table order.
- The list shows 8 rows around the highlight. An empty result reports `No matching commands`.
- Tab cycles the whole result. The window moves at render time, so the last row is reachable.
- The leading `/` is removed from both the text and the names before matching. This is what lets `session` match `/resume` through its description.

### Session title

- `/rename <title>` sets the title. `/rename` alone reports the current title or the usage. `/rename --clear` removes it.
- The title is normalized once, at the write and at the read: ANSI escapes and control characters are removed, whitespace runs collapse, one pair of wrapping quotes is dropped, and the result is cut at 80 code points.
- The title lives in `<session>.jsonl.title.json`, not in the transcript. The payload is `{ version: 1, title, updatedAt }`.
- A missing, damaged, or unknown-version sidecar means "untitled". It never blocks a resume.
- The terminal title becomes `labunbun — <title>`. The running suffix and the action-required suffix are unchanged. The same sanitize-and-cap choke point covers both.
- In `/resume`, a titled row shows the title as its label. The id, the date, the message count, and the first user message stay in the description. An untitled row keeps the old shape byte for byte.

### Session preview

- `Space` opens the panel when the query is empty. With a query, Space is an ordinary filter character, because a search field that eats spaces cannot search for a phrase.
- The panel reads only the last 128 KiB of the transcript. It walks the parent chain from the last entry, so an abandoned branch does not appear.
- The panel shows the last 6 messages, up to 12 lines, and cuts each line at 240 code points. Each cut adds a notice: `Showing the last N messages.`, `Showing the last N lines.`, or `Earlier messages not loaded.`
- A user message renders as `You: …`. An assistant text block renders as `Assistant: …`. A tool call renders as `→ <name> <first argument>`. Tool results and compactions are left out.
- The arrow keys reload the panel for the new row. Typing closes it. `Esc` closes the panel first; a second `Esc` leaves the list. `Enter` still chooses the row.
- A read is debounced for 120 ms, cached by path, and guarded by a generation. A slow answer for an old row cannot overwrite the current panel. A superseded request resolves `null` instead of leaving the dialog on `Loading preview…`.
- A file that cannot be read shows `Preview unavailable.` A readable file with nothing to show shows `No messages to preview.`

## Already at parity before this wave

| Area | LaBunbun Code |
| --- | --- |
| Session commands | `/resume`, `/tree`, `/fork`, `/compact`, `/trim`, `/context`, `/cache`, `/export` |
| File recovery | `/checkpoint`, `/rewind` (file content, from a pre-mutation ledger) |
| Planning | Plan mode, plan review dialog, saved plan, ordered steps on the task board |
| Permissions | Three modes, rule syntax, queue of pending questions, `Ctrl+A` raw input, subagent attribution |
| Lists | Theme picker with live preview, model picker, mode picker, shell and subagent pickers |
| Editing | Vim and Emacs engines, completion windows, prompt history |
| Queued messages | `Tab` queues a message; `Enter` steers at the next tool when the turn can take mid-turn text and queues otherwise. Previews above the prompt name the mode, and Esc reports what it dropped (`packages/tui/src/components/QueuedMessages.tsx:34-61`). |
| Terminal | Watch panel, `Ctrl+T`/`Ctrl+V`/`Alt+1..9`, DualShock 4 input |
| Agent surface | Subagents, skills, MCP prompts and resources, output styles, memory tiers, hooks |
| Other front ends | Headless text, JSON, and stream-JSON output; ACP editor sessions |

## The feedback wave (2026-10-20)

The failures this section covers are the ones the user could not see: a retry that looked like a hang, a fallback that changed the model silently, a partial answer that read as finished, a truncated result whose cut was invisible, and two dialogs that promised input they could not collect. The contracts behind the messages are in `error-handling.md`.

| Area | What the user sees | Code |
| --- | --- | --- |
| Retry | The status row reads `retrying attempt N · Xs` while the ladder waits, and keeps the attempt word after the countdown reaches zero until the stream resumes. The durable `retrying…` notice stays in the transcript. | `packages/tui/src/components/StatusLine.tsx:232-240`, `packages/tui/src/ui-state.ts:511-517`, `packages/coding-agent/src/interactive.ts:1748-1749` |
| Model fallback | A durable info line: `[model fallback] <provider>/<id> → <provider>/<id>: <reason>`. | `packages/tui/src/ui-state.ts:519-532` |
| Partial answer | The answer ends with a warning-colored `(response ended early; output is partial)`. | `packages/tui/src/components/MessageList.tsx:41-48`, `packages/tui/src/ui-state.ts:583` |
| Interrupted tool result | The result renders in the warning color with `(interrupted; output is partial)` and the label `interrupted`, not as a red failure. | `packages/tui/src/components/MessageList.tsx:239-243`, `:402-421`, `packages/tui/src/ui-state.ts:639-641` |
| Truncation | A compact tool result ends with `… N more characters · Ctrl+O for transcript`; the transcript view says `(output capped at 16,000 characters)`. `Ctrl+O transcript` is in the key help. | `packages/tui/src/components/MessageList.tsx:367-404`, `packages/tui/src/components/REPL.tsx:117-118` |
| Permission feedback | The fourth option opens a one-line field. Enter sends the sentence to the model as the denial reason; an empty field is a plain deny; Esc goes back to the list. A pad sends the plain deny, because it cannot type. | `packages/tui/src/components/PermissionDialog.tsx:104-115`, `:174-186`, `packages/tui/src/permission-options.ts:36-60`, `:165-170` |
| Free-text answer | A single-select question gains `Other…`, which opens a field. Enter submits a non-empty answer; Esc returns to the options; an empty field does not submit. Multi-select has no `Other…`. | `packages/tui/src/components/QuestionDialog.tsx:47-51`, `:96-105`, `:155-168` |
| Interrupt report | Esc says `[interrupted · N queued message(s) dropped · type a new message to continue]` and previews up to ten dropped messages. | `packages/tui/src/ui-state.ts:671-690`, `packages/agent/src/session.ts:290-300` |

Esc keeps its order: a dialog owns the press first, then the editor (insert mode, an `@` list, a half-typed command), then a command that declared itself cancellable, and only then the session (`packages/tui/src/components/REPL.tsx:676-693`). That order is what makes `/compact` cancellable without making Esc mean two things at once.

## The polish wave (2026-11-04)

Three places where the screen said something the session was not actually going to do.

| Area | What the user sees | Code |
| --- | --- | --- |
| Assistant margin | An answer carries the tool-call dot in a muted colour, with the body two columns in, so prose, a code block and the next tool row share a left edge. The streaming preview uses the same gutter, so the answer does not jump left when it seals. | `packages/tui/src/figures.ts:32`, `packages/tui/src/components/MessageList.tsx:66-80`, `:723-735` |
| Mid-turn hint | While a turn runs the legend under the prompt reads `Enter steer · Tab queue` (or `Enter queue` when the turn cannot be steered), not `Enter send`. It returns to the idle legend when the turn ends. | `packages/tui/src/shortcuts.ts:53-76`, `packages/tui/src/components/PromptInput.tsx` |
| Post-sign-in model | A sign-in that does not reach the session's model adds one line naming the model still in force and `/model`, instead of a success line followed by a failed prompt. | `packages/coding-agent/src/credential-presence.ts:110-131`, `packages/coding-agent/src/interactive.ts` (`saySignedIn`) |

The common rule: a legend, a marker or a confirmation line describes the state that is actually in force, never the state that was assumed when the string was written.

## The split wave (2026-11-04)

Two columns, on every platform, without the alternate screen.

| Area | What the user sees | Code |
| --- | --- | --- |
| Split view | On a terminal with room (≥88 columns, and a pane height of 12), `Ctrl+T` draws the transcript on the left and the watch panel on the right, with the prompt still under both. The same key closes it, as does Escape. Narrow or short terminals keep the inline bottom band — one honest placement rather than a squeezed split. | `packages/tui/src/components/SplitWorkspace.tsx`, `packages/tui/src/components/REPL.tsx` (`splitActive`, the `Ctrl+T` and Escape branches) |
| The pane names its window | The transcript pane opens on the tail of the conversation and its header says `Conversation 12-17 of 40`; scrolled back it adds `· scrolled`. The terminal's own scrollback above the frame is untouched and stays full width. | `buildConversation` in `packages/tui/src/components/SplitWorkspace.tsx` |
| Page keys | `PgUp`/`PgDn` page the conversation pane back and forward; `Ctrl+V` and `Alt+1..9` keep working on the watch column. The footer spells the two new keys. | `packages/tui/src/components/REPL.tsx` (the page-key branch), `packages/tui/src/shortcuts.ts` |
| No duplicate scrollback | Opening the split does not seal the conversation behind itself, and closing it prints only what arrived while it was open — the live list stays mounted at zero height over a frozen snapshot. | `liveEntriesRef`/`liveListEntries` in `packages/tui/src/components/REPL.tsx` |
| One frame, one height budget | An overlay — a permission dialog, question, picker, status card, the heatmap, the key list — takes the frame; the panes stand down while it is open and return unchanged when it closes. Queued-message rows and the Ctrl+C hint come out of the panes' height first, and a queue that would leave them unreadable falls back to the inline layout until it drains. | `splitReserve`/`overlayOpen` in `packages/tui/src/components/REPL.tsx` |

The rendering rule this wave added to the codebase: a fixed-height pane in ink 7.1.1 must be handed exactly the rows it has. The left pane is a line model (`buildConversation`) that wraps, tails and pads entries itself; it never asks ink to clip. That was measured, not assumed — see `docs/dev/split-pane-design.md`.

## The approval-diff wave (2026-11-06)

The diff was line-level: it said which line changed, not what in it. The bold runs close that gap, and the quick keys close the other one — reaching a standing answer no longer takes an arrow-down first.

| Area | What the user sees | Code |
| --- | --- | --- |
| Word highlight | A paired removed/added line keeps its colour and draws the words that differ in bold. A pair with too little shared text, an unaligned body, and every `Write` line stay one colour. | `permission-diff.ts` (`markWordChanges`), `PermissionDialog.tsx:253` |
| Quick answers | `y` allows once, `n` denies, and `a` takes the standing answer when the list offers one. The hint names `y` and `a`; Esc already stands for deny. | `PermissionDialog.tsx` (`input === "a"`) |

## The quiet-start wave (2026-11-06)

The first screen was three things stacked: the greeting, the startup notices, and the prompt. The notices were the wrong middle — unboxed, unindented and in the body weight, three of them read as a start that went wrong rather than as a report, and they pushed the greeting up on the machines with the most to say.

| Area | What the user sees | Code |
| --- | --- | --- |
| Folded notices | The startup facts that need attention — a skill or workflow folder that failed validation, a controller that failed to open — are one dim line under the greeting: `◇ skill skipped · /doctor for details`. Quiet conditions (a controller still searching, a catalog refresh) stay in `/doctor` and do not take the line. Labels are deduplicated and capped at three; the rest are counted rather than named. | `packages/tui/src/components/StartupNotes.tsx`, `packages/tui/src/ui-state.ts` (`startupNotes`) |
| Where the sentences live | `/doctor` prints the folded notices under its health rows, so the pointer in the summary resolves to the exact line. | `packages/coding-agent/src/doctor.ts` (`formatDoctorReport`), `packages/coding-agent/src/interactive.ts` (`/doctor`) |
| What is not folded | A notice that asks something of the user before the first prompt — a missing credential, an unreadable memory file, withheld definitions, a damaged approval store, an MCP config error — keeps its own row. | `packages/coding-agent/src/interactive.ts` (`sayNotice` vs `noteNotice`) |
| A late notice | One that arrives after the conversation has started has no greeting to fold into, so it is said as a transcript row rather than dropped. | `noteNotice`/`greetingHasGone` in `packages/coding-agent/src/interactive.ts` |

The rule this wave adds: a startup fact is folded when it describes the machine and asks nothing before the first prompt; it keeps a row when it is the reason the next prompt will fail or need an approval.

## The resize repaint wave (2026-11-13)

On Windows Terminal, maximizing and then restoring the window left the interface drawn twice: the old frame's head — the greeting, the key list — stayed on screen and the new frame was printed beneath it. The host reflows its whole buffer on a width change, so the rows ink believes it wrote are not the rows that are there; its erase counts logical lines and stops above them. Ink handles only the direction it can see (a width decrease, erased by the old count), and neither count survives a reflow.

| Area | What the user sees | Code |
| --- | --- | --- |
| Taking the screen back | Once the size settles, the viewport is erased in place with ED 0 from home and the frame is repainted. `2J` would push the viewport into Windows Terminal's scrollback; `3J` would delete the scrollback. | `packages/tui/src/components/REPL.tsx` (`ERASE_VIEWPORT`) |
| A bounded reprint | Only the rows that were on the erased screen come back — the pane's last screenful — so the transcript above it is not copied into the scrollback a second time. The bound is the split pane's own walk, tail-first and bounded by the terminal's rows. | `packages/tui/src/components/SplitWorkspace.tsx` (`firstVisibleEntry`), `MessageList.tsx` (`paintFrom`) |
| One per drag | A maximize-restore drag is a stream of resize events; the repaint runs once, 120 ms after the last width change, on the layout the user stopped at. | `packages/tui/src/components/REPL.tsx` (`RESIZE_SETTLE_MS`) |
| What is not ours | A height-only change re-lays the frame out without re-wrapping the buffer, and ink's erase still matches. Nothing is erased or reprinted. | the effect's `windowColumns` dependency |
| The bounded start is per-repaint | A deliberate wipe (Ctrl+L, a theme commit) writes `paintFrom: 0` with its `paint`, so the transcript comes back whole instead of one screenful of it. | `packages/tui/src/ui-state.ts` (`paintFrom`), `app.tsx` (`applyTheme`) |

The rule this wave adds: a repaint whose screen was emptied by an external wipe reprints what the wipe took away, and no more — the scrollback above belongs to the terminal.

## Deliberately not built

| Feature | Why not |
| --- | --- |
| Split panes of the scrollback | The transcript's older rows are terminal scrollback after `<Static>` seals them, and a pane cannot re-lay out what the terminal owns. The shipped split (above) is a live-area window over `entries`, not a re-layout of history; the full-screen design that would trade the scrollback away stays gated in `docs/dev/split-pane-design.md`. |
| Mouse input | Ink 7.1.1 exposes no mouse events. Terminal selection and scrollback stay native. |
| Image paste | There is no clipboard image reader in the app, and a new image content block would touch the provider adapters. The value does not pay for that surface yet. |
| A keybinding JSON file | The key inventory is crowded, and the vim and Emacs engines already own large parts of it. A user map would need a conflict model before it needs a file. |
| Function keys | Measured in this tree: ink 7.1.1 delivers no bindable F-key sequence. It sends an empty input or splits Escape from the tail. |
| Conversation rewind | `/rewind` restores file content from checkpoints. Moving the conversation leaf backwards is `/tree` plus `/fork`, and it keeps the append-only file honest. A rewind that rewrote the leaf would make the file say something that did not happen. |
| A startup trust dialog | Project trust here is `/agents approve`, and it gates memory files, agents, skills, and output styles. It does not gate tool calls: the permission rules and the sandbox do. A second dialog would ask the same question with a different answer. |

## Tests that hold these claims

- `packages/tui/test/permission-diff.test.ts` and `packages/tui/test/components.test.tsx`: the diff body, the word-level pairing, the caps, the notices, the `Ctrl+A` swap, the one-key answers, and the unchanged fallback.
- `packages/tui/test/filter-rank.test.ts`, `packages/tui/test/list-picker.test.tsx`, and `packages/tui/test/prompt-input.test.tsx`: the four tiers, stable order, the 8-row window, the original-index contract, the Space rule, and the two-stage `Esc`.
- `packages/coding-agent/test/session-title.test.ts`, `packages/coding-agent/test/rename-command.test.ts`, and `packages/tui/test/terminal-title.test.ts`: normalization, the atomic sidecar, the clear path, the `/resume` label, and the terminal title.
- `packages/coding-agent/test/session-preview.test.ts` and the preview group in `packages/tui/test/list-picker.test.tsx`: the tail read, the parent chain, the caps and notices, the requester, and the stale-answer guard.
- `packages/tui/test/status-battery.test.tsx`: the retry label counts down and keeps the attempt after the wait; `packages/tui/test/components.test.tsx` and `packages/tui/test/resume-replay.test.tsx`: the fallback line, the partial marker, the interrupted result, the truncation notes, and the dropped-message previews. `packages/tui/test/queued.test.tsx` holds the interrupt report against the queue state.
- `packages/tui/test/permission-options.test.ts`, `packages/tui/test/question-dialog.test.tsx`, and `packages/tui/test/pad-dialogs.test.tsx`: the fourth option's feedback field, `Other…` on a single-select only, the empty-field and Esc rules, and the pad's plain deny.
- `packages/tui/test/components.test.tsx`: the answer's dot and two-column gutter, in the sealed row and in the streaming preview. `packages/tui/test/shortcuts.test.ts` and `packages/tui/test/prompt-input.test.tsx`: the mid-turn legend names steer or queue and never `Enter send`. `packages/coding-agent/test/credential-presence.test.ts` and `packages/coding-agent/test/chatgpt-commands.test.ts`: the post-sign-in notice appears exactly when the sign-in's wire is not the session's model.
- `packages/tui/test/split-workspace.test.tsx`: the split's clamps, the line model's exact row count and width, streaming only at the tail, the window's entry names, and the drawn frame at 100 columns and at the minimum size — both panes, no overflow, no merged rows. `packages/tui/test/watch-panel.test.tsx`: `Ctrl+T` splits at 100×24, keeps the band at 80 columns, `PgUp`/`PgDn` page back and forward, Escape closes, an overlay stands the panes down and returns them, and a queue that would make them unreadable yields the split until it drains.
- `packages/tui/test/welcome-banner.test.tsx`: the folded summary names each subject once, counts past the cap, draws under the greeting, and leaves with it. `packages/coding-agent/test/doctor.test.ts` holds the folded sentences in the report, and `packages/coding-agent/test/continue.test.ts` holds the catalog refresh in the startup summary rather than the transcript.
- `packages/tui/test/repl-resize.test.tsx`: a width change erases the viewport and reprints exactly the screenful it took away, a drag repaints once, a height-only change repaints nothing, and Ctrl+L after a resize prints the whole transcript again. `packages/tui/test/theme-repaint.test.tsx` holds the theme commit's reset of the bounded start.
