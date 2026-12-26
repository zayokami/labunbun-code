# Interface design

How the terminal interface is laid out, coloured and written. The rules here
follow the layout principles of Apple's Human Interface Guidelines as they
apply to a text terminal: hierarchy first, alignment and grouping, restraint
with colour and ornament, and content that adapts to the window. The rest is
the product's own UX law.

## The rules

- **No decoration without a job.** No decorative small print and no slogans in
  a working screen. The bun mascot is the product's one mark and wears the
  accent; everything else — colour, rule, border, accent — is used only when it
  marks state, focus or hierarchy.
- **No emoji in UI chrome.** Use monospaced symbols and plain ASCII (`◇`,
  `▸`, `●`, `✓`, `○`, `❯`) followed by a space. An emoji-capable glyph can be
  drawn by a colour emoji font two cells wide while the layout reserves one,
  gluing it to the next word and shifting borders.
- **Every word earns its place.** If removing a line loses no information and
  guides no action, remove it. One sentence says one thing. No internal
  architecture, no PRD or engineer voice, no explaining what the screen is
  already showing. UI copy must be self-evident.
- **Not full, not nested.** Leave air around groups; never put a box inside a
  box. High information density is fine when the hierarchy is clear.
- **Complexity stays underneath.** The surface stays simple; secondary
  features open on demand. Daily work is quiet; only the rare turning points
  may ask for ceremony.
- **Feedback follows every action.** A key that does something shows it at
  once; a key that would do nothing is not named.

## Typography and emphasis

Terminal cells have no light font weight. Weight and brightness are therefore
spent as three separate channels, through `packages/tui/src/text-hierarchy.ts`
(`resolveTextStyle` / `resolveFocusStyle`) rather than per-component ad hoc
props:

- **Bold** marks a scan target: a surface title, a group label, the current
  choice, user input, a tool or command name, a key name, or state text the
  theme's `bold` flag turns on. Body prose is never bold except Markdown
  emphasis.
- **Dim** is the lighter channel (`dimColor`, SGR 2), and only the hint level
  uses it: key legends, placeholder remainder, empty/loading notes, quick
  references. Hints always pair dim with `textMuted`, and fall back to plain
  `textMuted` when the terminal profile has `dim: false` (every legacy profile).
- **Inverse video** is highlight, reserved for the single focus on a surface:
  the selected option of a dialog or picker, a completion row, a key on the
  on-screen keyboard, the input cursor. It is never used on a title, body, or
  state line, and never replaced by a new background-colour token because the
  terminal's background belongs to the user's profile.
- **Colour** still carries meaning through the semantic tokens: accent for
  titles/choices, state colours for error/warning/success/permission, muted for
  metadata. No colour is the only channel: states carry their `marks`, focus
  carries `inverse` plus a marker, and bold is the second weight channel.

The ladder is:

| Level | Default colour | Weight | Used for |
| --- | --- | --- | --- |
| `title` | `text` (tone picks accent/permission) | bold | one heading per surface, dialog questions |
| `section` | `textMuted` (tone can pick accent) | bold | group labels, Markdown headings |
| `body` | `text` | normal; `user` and `tool` tones bold | prose, tool calls, options, input text |
| `secondary` | `textMuted` | normal | metadata, usage, descriptions, counters |
| `hint` | `textMuted` | normal with dim when supported | legends, placeholders, empty/loading notes |
| focus | `selection` | bold + inverse | the one selected row/cursor/key |

State tones (`error`, `warning`, `success`, `permission`) never dim, even when
requested at the hint level; `error`/`warning`/`success` at body, secondary and
hint levels use the theme's `bold.*` flags, while titles and group labels are
bold by level. Group labels are quieter than the page title so a surface has
one strongest line. `dimColor` is applied only to leaf `Text` nodes: Ink treats
it as a transform over the whole squashed line, so a nested colour could not
cancel an outer dim. State is never made legible by colour alone; the existing
`marks` remain the colour-blind and monochrome fallback.

## Layout

- One left edge. Transcript rows hang from a two-column lead (`> `, `● `,
  `⎿ `); the prompt, dialogs and overlays use the same left margin.
- One blank row separates groups; related rows sit flush. Dialogs are title,
  body, actions, and one hint line, with a blank row before the actions.
- A border frames an interactive surface (the prompt, a modal dialog) and
  nothing else. The first screen is flat lines, the task strip is flat rows,
  and a picker preview is a plain section under the list — never a second box.
- Colour roles stay fixed: accent marks focus and the active choice, muted
  text carries metadata, warning/error/success carry state. No colour is used
  for decoration alone.
- Widths step down instead of wrapping: the first screen keeps its lines and
  drops the mascot below 44 columns or 12 rows (`WelcomeBanner.tsx`), the
  prompt legend folds to its short form (`shortcuts.ts`), and long lists
  scroll a fixed window.

## Surfaces

| Surface | Shape |
| --- | --- |
| First screen (`WelcomeBanner.tsx`) | The accent bun mascot beside three plain lines: `LaBunbun Code v<version>` (name bold accent, version muted normal), the model and the workspace in muted text; on a wide terminal four faint quick references sit to their right (`/model`, `/yoshi`, `/beetle`, `shift+tab`), with no border, slogan or heading. The tips drop first, then the mascot; the lines drop below 24×8. Gone once the transcript has a row. |
| Prompt (`PromptInput.tsx`) | Rounded input box; placeholder `Type a message, or / for commands` with the caret inverse and the rest dim; one hint legend: `Enter send · ? keys · /help`, or the mid-run meanings `Enter steer · Tab queue · Esc interrupt`. When the row has room, a dim status sits at its right: `sandbox: off · 12k / 128k · $0.00`. The current completion row is inverse and bold; unselected rows are body text. |
| Transcript (`MessageList.tsx`) | Flat rows. User `> `, assistant `● `, tool `● Name(args)`, results `⎿ `, info/error muted or state-coloured. Thinking is collapsed to `▸ Thought for 12s` (Ctrl+E reveals the text); Edit/Write calls show their unified diff inline under the tool row; errors show the error instead of a change that did not land. |
| Status (`StatusLine.tsx`) | One row: spinner, plain phase word (`Thinking…`, `Responding…`, `Running tools…`), elapsed time, model, context. |
| Swarm strip (`SwarmStrip.tsx`) | Flat live summary above the task strip while a cluster runs: `Swarm running/total running · queued · turns · $cost`, then up to four running seats with their colored tag, role, model, dynamic effort and turn count, plus a `+N more running — /swarm status full` hint. Hidden when no swarm is active. The split workspace's right column carries a one-line `Swarm running/total running · queued · $cost` summary when it fits. |
| Task strip (`TaskStrip.tsx`) | Flat `Tasks done/total` plus the unfinished rows. |
| Snow (`Snowfall.tsx`, `snow.ts`) | Optional holiday band above the status row, on by default with the `christmas` theme and toggled by `/snow [on|off]`. The pure simulation follows the reference canvas effect — bounded flake count, per-flake fall speed, wind drift and sway, size/opacity-styled glyphs, edge wrap and top respawn — and animates at `SNOW_FRAME_MS` only in a TTY, hidden under overlays, the transcript and the split view. |
| Help (`HelpView.tsx`) | A rounded card built from `helpPanelData` in `help-panel.ts`: commands grouped into Session, Model & permissions, Context & tasks, Workspace & tools, Interface, Skills & plugins; the card title is bold accent, group labels are bold muted, the command name is bold tool-name colour, a terse one-line description is body text (long skill/plugin descriptions are cut at their first clause by `conciseHelpDescription`), and the argument form sits on a quieter muted `↳` line indented under the description so wrapped text stays inside its column. Keys get their own labelled column with bold key names, and the active editor's line below. The plain-text `helpText` stays as the transcript/split fallback. |
| Dialogs (`PermissionDialog.tsx`, `QuestionDialog.tsx`, `PlanReviewDialog.tsx`, `PhraseConfirmDialog.tsx`, `TextPromptDialog.tsx`) | Rounded box. One bold title (`Allow Bash?`, `Review plan`), the content in body text, numbered actions with the current one inverse and bold, and one dim key hint line naming only the keys that differ here. Errors carry the error mark and required weight. |
| Pickers (`ListPickerDialog.tsx`) | Rounded box; bold title, muted filter summary, rows with the current one inverse, bold, and marked, optional flat preview with body text, one dim hint line. |
| Overlays (`ShortcutOverlay.tsx`, `StatusCard.tsx`, `ActivityPanel.tsx`, `WatchPanel.tsx`) | Rounded box. Title, content, `Esc close`. |

## Copy

- Short labels, plain verbs, sentence case. `Allow`, `Keep planning`, `Send
  feedback`, `Updates every 2s · Ctrl+V switches`.
- State, not mood. The thinking label is `Thinking…` however long it runs; a
  finished turn is `Done in 12s`.
- Hints name what a key does now, never a default that has changed: the
  busy legend says queue or steer, and Escape is named at rest only under vim
  where it has a mode meaning.
- The full key list lives in the `?` overlay and `/help`; a surface's own
  hint names only the keys that matter there.
- Errors say what happened and what to do, once: `Doesn't match. Type it
  exactly.`, `Couldn't list files`.
- Startup notes take one line only when something needs attention: `◇ skill
  skipped · /doctor for details`. Quiet conditions (a controller still
  searching, a catalog refresh) stay in `/doctor` and do not take the line.

## Streaming

- Text and thinking deltas and tool output updates are gathered for one frame
  and applied in one state update (`reduceEvents`). The REPL subscribes to the
  live screen pieces through child components, so a fast command does not
  rerender the prompt and dialogs. The live transcript, streaming preview,
  split pane and status row are memoized with stable callbacks, and the turn
  clock runs inside the status row instead of waking the whole screen every
  500 ms. Ink is explicitly told the renderer is interactive when both stdin
  and stdout are TTYs, so a real terminal keeps live frames even under a CI
  environment variable; pipes still use the plain final-frame path.
- The streaming preview draws only the newest blocks that fit the live area
  (`tailBlocksForViewport`); the full answer is committed as one entry at
  `turn_end`. Completed entries seal into scrollback immediately; only a
  running tool stays in the live tree.
- Thinking is stored as entries and collapsed to its duration; raw thinking is
  never painted into the streaming preview. `Ctrl+E` toggles the full text with
  a bounded viewport repaint on the live screen and re-renders the split and
  transcript views.
- `Edit` and `Write` rows carry the diff built by `permissionDiff` from the
  moment the call starts, so a change scrolls inline with the timeline.

## Tests

The layout and wording claims are held by `packages/tui/test/welcome-banner.test.tsx`,
`components.test.tsx`, `prompt-input.test.tsx`, `shortcuts.test.tsx`,
`list-picker.test.tsx`, `plan-review.test.tsx`, `phrase-confirm.test.tsx`,
`question-dialog.test.tsx`, `pad-dialogs.test.tsx`, `task-strip.test.tsx`,
`flavor.test.ts`, `footer-status.test.tsx`, `thinking.test.tsx`,
`inline-diff.test.tsx`, `watch-panel.test.tsx`, `split-workspace.test.tsx`,
and `text-hierarchy.test.ts`.
