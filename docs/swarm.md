# Swarm

`/swarm` runs a dynamic team of agents led by one lead. It keeps the blackboard's durable task board and deterministic dispatcher, restores direct agent-to-agent messaging, and adds a lightweight note layer for reminders and ideas.

## Starting a swarm

- `/swarm <task>` starts a cluster, or sends a follow-up task to the lead when one is already running.
- Type `swarm it` or `swarm it <task>` in the prompt to trigger the same workflow without a model turn. A bare `swarm it` uses the most recent user prompt as the task.
- The first seat is always `[lead]`; the rest are `[w1]`, `[w2]`, … with a default role ring: `implementer`, `verifier`, `builder`, `researcher`, then `worker`.
- All seats default to the current session model (`"session"`), i.e. the default API connection's active model. Override per role or per seat with `swarm.models`.

Up to 30 seats can run at once. Every seat has a tag and a color slot from the theme's `agentTags` palette (16 slots in the default dark and light themes; palettes with fewer slots cycle by modulo). Tags always appear as visible text (`[lead]`, `[w1]`, …) beside the color, including in transcript notices, message envelopes, task cards, notes and `/swarm status`; legacy terminals keep the plain tag.

## Commands

| Command | Purpose |
|---------|---------|
| `/swarm <task>` | Start a swarm, or deliver a follow-up task to the lead |
| `/swarm status` | Compact card (lead and busy seats, capped at 10 rows for large swarms), board summary, statistics and notes |
| `/swarm status full` | Summary plus one line per seat for every seat, in seat order |
| `/swarm off` | Stop all seats and write the final tally |
| `/swarm models` | Pick a model per role (default: follow the session model) |
| `/swarm agents <2-30>` | Set the total seat count (including lead); applies next start |
| `/swarm say <tag\|all> <text>` | Message a seat or everyone |
| `/swarm note [<tag>\|all] <text>` | Leave a lightweight note (default target: lead) |
| `/swarm notes [clear]` | List notes with read state, or clear them |

Typing `@lead <text>` or `@w1 <text>` in the prompt while a swarm is active routes the line to that seat. `swarm it` also works while the main session is busy.

## Three communication channels

| Channel | Purpose | Wake | Storage |
|---------|---------|------|---------|
| **Task board** | Durable work: owner tag, dependencies, files, acceptance, command evidence | Dispatcher wakes the owner | Shared `TaskStore`, session snapshot |
| **SwarmMessage** | Direct agent-to-agent text | `wake: true` (default) wakes an idle recipient; `wake: false` holds for the next wake-up | Transcript envelope on the recipient; held mailbox for wake-less messages |
| **SwarmNote** | Temporary ideas, reminders, suggestions | `wake: false` by default; opt-in urgent wake | Bounded `SwarmNoteStore`; delivered once per target in an ephemeral notes block on its next request |

`SwarmMessage` and `SwarmNote` are available to every seat, and the main session gets both tools while a swarm is active. Messages are budgeted (`maxMessagesPerRun`, default 6 per member run, and `maxMessageChars`, default 4000; a broadcast costs one unit per recipient, capped at `maxMessagesPerRun` so a 30-seat broadcast always spends a full run's budget) and cannot be sent to oneself; peer traffic is marked `[swarm message — relayed from [tag], automated; not from the user]`.

Notes do not enter the transcript as turns. They are bounded by `maxNotes` (default 30, or 4× the seat count when that is larger — 120 at 30 seats), `maxNoteChars` (default 500) and optional `noteTtlMinutes`, and are drained through the session's context transform, so a note costs no extra request unless it explicitly wakes someone.

## Blackboard

The task board is unchanged underneath: a deterministic dispatcher claims ready tasks (pending, owned by a seat, dependencies completed), wakes the owner with a rendered card, serializes tasks whose `files` overlap, auto-creates a verifier for completed `implement` tasks, creates one fix task for a failed `build`/`verify`, and escalates to the lead after `maxFixRounds`. Worker sessions are task-scoped by default (`swarm.context: "task"`), while the lead keeps its conversation for the swarm's lifetime.

The board is shared with the main session's existing task tools, so progress is visible through the task strip and `/swarm status`. Swarm seats get guarded board tools (the main session receives the same guarded set while a swarm is active): `TaskCreate` stamps the calling seat as creator and validates owner/parent/dependencies, a worker may update only its own unfinished task and cannot edit acceptance/commands/kind/files/owner/dependencies/errorSummary, and once any task starts those fields are immutable to every seat. `TaskUpdate` never accepts `verdict`; a command-based `build`/`verify` task completes only after the deterministic command-evidence recorder writes `verdict: "passed"`.

## Settings

Only the user tier may set `swarm`.

| Key | Default | Meaning |
|-----|---------|---------|
| `swarm.enabled` | `true` | Enable `/swarm`, the `@tag` routing and the `swarm it` trigger |
| `swarm.agents` | `4` | Total seats including lead, 2..30 |
| `swarm.models` | `{}` | Model refs by seat id, role, or `worker`; unset/`"session"` follows the session model |
| `swarm.modelPolicy` | `"auto"` | `"auto"` routes unconfigured routine worker roles to `roles.light` when that seat resolves; explicit refs always win. `"manual"` leaves every unconfigured seat on the session model |
| `swarm.context` | `"task"` | `"task"` destroys a worker session at task completion; `"session"` keeps it |
| `swarm.maxTurns` | unset | Turn cap per seat run |
| `swarm.maxCostUSD` | unset | Whole-swarm spend ceiling (priced turns; unpriced seats are marked in status) |
| `swarm.maxConcurrent` | `8` | Maximum seats running at once, 1..30; extra task wakes, messages and urgent notes wait in a priority queue (user work, then board tasks, lead/peer messages, notes) |
| `swarm.stallNoticeMinutes` | `5` | Quiet-seat notice threshold; `0` disables |
| `swarm.maxFixRounds` | `3` | Repair rounds before escalation to the lead |
| `swarm.autoFix` | `true` | Dispatcher repairs failed build/verify runs |
| `swarm.taskCardChars` | `4000` | Rendered task-card bound |
| `swarm.errorSummaryChars` | `1200` | Failing-run summary bound |
| `swarm.maxMessagesPerRun` | `6` | Member message budget per run |
| `swarm.maxMessageChars` | `4000` | Single message cap |
| `swarm.maxNotesPerRun` | `12` | Note writes per member run |
| `swarm.maxNotes` | `max(30, 4 × seats)` | Notes kept; oldest dropped past the cap |
| `swarm.maxNoteChars` | `500` | Single note cap |
| `swarm.noteTtlMinutes` | unset | Note expiry |

## Cost

Pricing comes from the model catalog and `settings.pricing` overrides (`computeCost` with input, output, cache read/write and 1h cache-write rates). Each seat's spend appears in `/swarm status`, `swarm.maxCostUSD` stops the whole swarm when crossed, and the ledger `~/.labunbun/swarm-state.json` records the last swarm and lifetime totals. A model with no price is marked `unpriced` and contributes zero to the displayed total. Task-scoped worker sessions and stable system prompts keep context small and prompt-cache friendly.

## Scaling to 30 seats

- Seats share one read-only board-tool set (`TaskGet`/`TaskList`) per band instead of rebuilding tools per seat, and the main session's guarded board tools reuse the same set.
- Live cost accounting prices only newly appended messages per session, and the budget ceiling sums cached per-member cost instead of re-pricing every transcript on each turn.
- Status snapshots to the TUI/ledger are coalesced to at most four per second; start and stop flush immediately, and the coalescing timer is unref'd so it never holds the process open.
- `/swarm status` keeps the card bounded: at most 10 detail rows (lead and busy seats first) plus a `/swarm status full` hint, while the full view writes all seat lines to the transcript.
- Broadcast budget cost is capped at `maxMessagesPerRun`, and the note board capacity scales with the seat count.
- `swarm.maxConcurrent` (default 8) caps simultaneous seats. Wakes beyond the cap queue instead of rejecting or overloading the provider; when a run ends the next queued work starts in priority order (user work, board tasks, lead/peer messages, notes). A message to an already-running seat joins that run's follow-up queue without consuming a new slot. `/swarm status` shows the queued count.
- With `swarm.modelPolicy: "auto"` and a configured `roles.light`, routine roles (implementer, builder, researcher, worker) run on the light seat while the lead and verifier stay on the session model; per-seat, per-role and `worker` refs in `swarm.models` always override the policy. A single-model setup (no `roles.light`) changes no models.
- Auto-light seats escalate to the session model for retry/repair work: a task with `attempts > 0`, a `fix` task or an `escalate` task runs on the stronger model and switches back to the light seat when the next fresh task arrives. Explicitly configured seats are never switched.
- While a swarm is active the live strip above the task strip shows `Swarm running/total running · queued · turns · $cost` and up to four running seats with their colored tag, role, model and dynamic effort; `/swarm status` remains the full on-demand card and `/swarm status full` lists every seat. The strip clears when the swarm stops.
- Each seat's effort scales from the work it was given using `classifyTask`/`taskScaleThinkingLevel`: complex tasks run at `high`, trivial tasks at `low`, and standard tasks or questions keep the provider's own sweet-spot default (`medium` for reasoning models). A level the user pinned with `/think` or `thinkingLevel` wins for every seat. Status lines show the active dynamic effort beside the seat state (for example `live/high`).
