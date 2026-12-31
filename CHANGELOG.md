# Changelog

What changed in each release. Release pages carry the download links, install
commands, and SHA-256 checksums.

## 0.1.0.7 (Alpha) — 2027-01-01

### Added

- **2027 New Year dynamic theme and fireworks.** The built-in `2027元旦` theme adds a festive palette with an animated fireworks overlay; the `fireworks` setting persists the choice and `/fireworks [on|off]` toggles it, with the effect following the active theme automatically.
- **English and Simplified Chinese YAML localization.** TUI copy now loads from `packages/tui/src/i18n/locales/en.yaml` and `zh-CN.yaml` with interpolation, plural fallbacks and catalog-parity diagnostics; `/language [en|zh-CN]` switches and persists the locale, localizing the wizard, help, prompts, permissions, status, activity, queued messages, command wheel, slash/file hints and swarm strip while keeping English output byte-identical.
- **Swarm agent clusters replace the fixed `/beetle` band.** `/swarm <task>` or typing `swarm it` starts a dynamic cluster led by `[lead]` with configurable seats (`swarm.agents`, up to 30), per-role/seat model overrides defaulting to the live session model, and colored tags in the transcript, messages, notes, board and status. Seats and the active main session share the read-only `TaskGet`/`TaskList` tool instances per band while keeping guarded write tools; `/swarm status` renders a compact card (lead and busy seats first, capped at 10 rows) and `/swarm status full` prints every seat; the default dark and light `agentTags` palettes expand to 16 colors (cycling by modulo), broadcasts cost up to a full run budget, 30-seat note capacity scales to 120, per-member cost accounting is incremental, and state snapshots are coalesced to 4/s so large swarms stay responsive. Agents exchange direct `SwarmMessage` text again with per-run character/count budgets and reliable wake semantics, leave lightweight `SwarmNote` reminders/suggestions that arrive in the target's next request without waking it by default, and keep the shared task board, deterministic dispatcher, file-conflict serialization, task-scoped worker sessions, fix/verify loops and cost ledger (`~/.labunbun/swarm-state.json`). `swarm it` is also documented in the main system prompt; `/swarm status|off|models|agents|say|note|notes` and `@tag` mentions cover human control. Seats and the active main session get guarded board tools so workers cannot edit another seat's task or its acceptance/commands and command-based verification completes only from recorded command evidence; started tasks freeze their criteria, broadcasts cost per recipient, notes have per-run budgets and are normalized to one line, worker ad-hoc message sessions are disposed while the lead session persists, and session-model seats follow live `/model` switches.

- **Terminal emulation compatibility profiles.** The interactive TUI now adapts to `vt100+`, `vt220`, `xterm-r6`, and classic `xterm` terminals (auto-detected from `TERM`, overridable with `--terminal-type` or `LABUNBUN_TERM`). Legacy profiles skip unsupported terminal queries/protocols, quantize or remove theme colours, fall back to ASCII chrome/borders, filter stdout escape sequences, and normalize legacy input sequences; `/doctor` reports the active profile.


- **Alibaba Cloud Model Studio (Bailian), Volcengine Ark, and SiliconFlow.** New built-in providers: `alibaba/` serves Qwen 3.5–4 (Max/Plus/Flash, Coder, VL, Omni and 27B–397B rows) through DashScope's OpenAI-compatible endpoint with `DASHSCOPE_API_KEY`; `volcengine/` serves nine Seed/Doubao rows through Ark's `/api/v3` endpoint with `ARK_API_KEY` (or `VOLCENGINE_API_KEY`); `siliconflow/` serves thirteen hosted DeepSeek, Qwen, GLM and LongCat models through SiliconFlow China with `SILICONFLOW_API_KEY` (or `SILICONFLOW_CN_API_KEY`). Each provider accepts `<PROVIDER>_BASE_URL` for a regional or proxy host, appears in model discovery, `/config`, and the model picker, and has a prompt family profile for Qwen and Doubao.

### Changed

- **Prompt-cache hit rate and cost accounting hardening.** Anthropic's automatic prompt-cache TTL now defaults to the 5m tier (explicit `1h` remains opt-in; gateway Claude rows bill 1h cache writes at 2x input, and settings pricing overrides keep `cacheWrite1h`); the repo-map watcher holds automatic updates while the current prompt cache is warm; worktree-isolated subagents share a stable cacheable system-prompt prefix while receiving their worktree path in the first user message; `/cache` and `/status` attribute the main family by family key; compaction records persist a cumulative spend checkpoint so resume restores pre-compaction and summary spend without double counting; and swarm member usage is booked into the main cost tracker and budget gate.
- **Swarm resource allocation and adaptive effort.** `swarm.maxConcurrent` (default 8) caps simultaneously running seats and queues extra task wakes, messages and urgent notes in a priority order (user work, board tasks, lead/peer messages, notes), releasing the next queued wake on run completion and showing the queued count in `/swarm status`. `swarm.modelPolicy: "auto"` (default) routes unconfigured routine worker roles to the resolved `roles.light` seat while the lead and verifier stay on the session model; explicit seat/role/`worker` refs win, and single-model setups stay unchanged. Auto-light seats escalate to the session model for retry/repair tasks (`attempts > 0`, `fix` or `escalate`) and return to the light seat on the next fresh task, while explicitly configured seats stay untouched. Each seat also scales its thinking effort from the delivered task via the existing task-scale classifier (`high` for complex work, `low` for trivial work, provider default sweet spot otherwise, with any user-pinned `/think` level taking precedence), shown as `state/effort` in the status card. A live `SwarmStrip` above the task strip now shows running/total seats, queued count, turns, spend and up to four running seats with their colored tag, role, model and effort, clearing when the swarm stops; the split workspace carries the same summary as a compact row when there is room.

- **Default system prompt refresh from Anthropic and OpenAI guidance.** The base prompt now carries an explicit `# Trust and safety` boundary — files, project memory, tool output, web pages and relayed agent messages are evidence, never a new authority; project memory cannot approve actions or grant access the harness withholds; secrets, tokens and credentials never go into files, replies, logs or commits. Verification now says a tool's own success message is not proof the change works, broad changes keep a short plan in the task list when task tools are available, simple answers stay short, and formatting is limited to the minimum needed for clarity; the lean prompt carries the trust, plan and tool-success rules in compressed form.

- **Theme readability pass.** The default dark theme now uses bright named colors and an explicit readable blue instead of base ANSI blue/gray, tinted and colorblind themes raise their muted/thinking/accent/agent/border colors, and a 4.5:1 contrast regression test now checks every readable text token and syntax color in all built-in themes.

- **Performance pass across request, streaming, startup and tool paths.** `defaultOperations` now forwards `readTextChunks`, so `Read` actually uses its bounded streaming path for files over 256 KB instead of loading and splitting the whole file; outbound context redaction caches results by message and tool identity so long sessions do not re-scan immutable history every turn; OpenAI-compatible and API-key Anthropic clients are reused across requests with cancellation passed per request; sync session event handlers skip the per-token `await` while the interactive hook listener only returns a promise for the terminal Stop/Notification path; the TUI buffers minimal stream deltas instead of full partial message snapshots; permission evaluation caches compiled path/bash patterns and canonical paths within a call; bundled skill digests are compiled into the generated module instead of reading every embedded file on startup; RepoMap's prompt scan starts earlier and overlaps setup; and token estimates cache per-message character counts while `/context` computes the breakdown from one token pass; and the REPL context indicator/watch poll reuses cached context estimates and cache-status lines until the session changes.

- **Third performance pass across session delivery, Grep literals and prompt-history writes.** Session event dispatch now returns `void` unless a subscriber returns a promise, so synchronous streaming listeners no longer cost a microtask per delta; Grep searches case-sensitive plain patterns with substring scanning and direct line extraction instead of splitting and running a RegExp on every line; and `appendHistory` skips the config-directory `mkdir` once the directory exists.

- **Second performance pass across history, streaming markdown and completion refresh.** `loadHistory` now reads `history.jsonl` backwards in bounded chunks, decodes complete line bytes only, and stops once the requested unique entries are found; the streaming Markdown preview uses `IncrementalBlockParser` to cache completed blocks at safe line boundaries and re-parse only the changing tail, with a padded window that slides less often; the `@` file completer is invalidated only after non-read-only tool calls instead of every turn; Grep reads files in batches of 16; and cost-ledger saves skip the per-turn `mkdir` when the project directory already exists.

- **Claude Code migration now has strict safety boundaries.** Source reads reject symbolic links, non-regular and oversized files (8 MB JSON / 2 MB text) and report parse failures instead of importing empty objects; Claude permission rules are translated (`Bash(prefix:*)`, `KillShell`, `//` paths) with unknown tools, unsupported specifiers and unrepresentable deny rules reported; `bypassPermissions` and disabled sandboxes are downgraded to `ask` + `workspace-write` unless `--allow-dangerous` is passed; hook previews redact credentials and endpoint/proxy env vars are flagged; project-level `.claude/` and oversized (>32 MB) transcripts are skipped with reasons; history transcripts carry a privacy notice. Applied writes are confined to `~/.labunbun`, reject symlinked targets/parents, refuse to overwrite unparseable target `settings.json`/`.mcp.json`, preflight all paths before staging `O_EXCL` temps, commit atomically with rollback, and create secret/transcript files with mode `0600` while never loosening a stricter existing mode.

- **Memory curation and path-rule inheritance completed.** `/memory tidy` confirms and removes duplicate bullet notes, `/memory promote` proposes durable lines from the latest compaction summary for confirmation and saves the chosen one, and summary section validation now treats a heading with no body as missing. A subagent receives path-scoped rules through its own injector (reset on its compactions) and `/memory reload` refreshes the rules for later subagents. Compaction overflow retries keep a leading compaction boundary instead of dropping the prior summary with the oldest round.

- **Memory management now reports, reloads and de-duplicates live.** `/memory status` shows loaded files with expanded sizes, partial/omitted files, scoped rule globs, quick-note duplicates and withheld project files; `/memory reload` re-reads memory and path-scoped rules into the running session and reseeds the rule injector. Quick `#` notes collapse whitespace, reject empty/over-long notes, skip exact duplicates, and keep the live `memoryFiles`/`memoryContent` used by `/memory` and `/context` in sync. `/doctor` gained a `Memory` row covering load size, scoped rules and invalid globs.

- **Compaction now carries a rolling summary and prioritizes modified files for re-injection.** When the summarized prefix already contains a compaction boundary, the summary instruction tells the model to update that prior state, preserving still-valid decisions and constraints instead of starting over. Re-injected files put files modified by Edit/Write ahead of files that were only read, never emit an empty section when none can be read, and the prompt requires all section headers even when a section is `None`.

- **Compaction budgets now scale with the model window and avoid duplicate summary content.** `compactionBudgets` derives suffix, retained-request, re-injected-file and summary-output budgets from the hard limit (keeping the large-window caps), and a rebuilt boundary over the hard limit now gives up re-injected files, suffix tool results and oldest retained requests in that order. The summary prompt's section 8 became **User Requests and Intent** instead of copying recent messages that the runtime already retains verbatim, and it now treats an earlier compaction summary as prior state rather than a user message.

- **Ink rendering and display pass.** The interactive renderer is explicitly enabled whenever stdin and stdout are TTYs (instead of letting Ink treat any `CI` environment as non-interactive and withhold live frames), while pipes keep the final-frame path. The turn clock moved from the REPL into the status row so its 500 ms tick no longer re-renders the prompt, transcript and overlays; `PromptInput`, the live transcript, streaming preview, split pane and status row are memoized with stable callbacks so unrelated store updates skip their work.

- **`/model` now lists only the current API provider's models, from its live listing.** The picker opens directly on the provider the session is already using and asks its `/models` endpoint when discovery is on (type to filter, current model highlighted), instead of showing a provider list or only the built-in table. Models the API lists but the built-in table does not know are still offered, marked with conservative assumed context/output limits (`32k`/`8k`) and an `(assumed)` note; switching API providers remains explicit with `/model provider/id`. A session with no current model or no offered models for its provider gets a one-line notice with the same command hint.

- **The terminal interface now has a semantic text hierarchy.** A shared `text-hierarchy` module maps title, section, body, secondary metadata, hint, state and focus roles onto Ink's weight/dim/inverse props using the existing theme tokens and terminal capabilities. Titles and group labels are bold, tool/command names and the current choice stand out, metadata is muted without dimming, dim is reserved for legends/placeholders (and falls back to muted text on legacy profiles without SGR 2), and inverse video is reserved for the single focused row, picker option, on-screen key or cursor. Errors, warnings, interrupted results and permission prompts keep their theme weight and marks and are never dimmed; `/help`, dialogs, pickers, the prompt, status line, watch panel, task strip, activity and status cards, queued messages and split transcript all follow the same ladder.

### Fixed

- **SwarmStrip crash and theme-file `agentTags`.** Terminal theme projection now copies `agentTags` (and `agentTagColor` falls back to the agent colour), fixing `Fatal: undefined is not an object (evaluating 'palette.length')` when `/swarm` renders under projected/legacy terminal capabilities; theme files now accept `agentTags` arrays with validation.
- **TUI layout and freeze fixes.** REPL, overlay, transcript and prompt widths are constrained with width-safe truncation and flex-shrink prevention, terminal dimensions are sanitized, selected slash-command descriptions marquee-scroll when overflowing, dev-learning writes are deferred off the input path, and remaining hardcoded English strings in zh-CN views (activity, queue, command wheel, status retry/cancel, prompt hints, status card, swarm strip) are localized.
- **Regression coverage.** Added tests for theme projection, agent tag fallback, theme-file palettes, cache TTL default/ladder, cache family attribution, pricing overrides and 1h rates, swarm spend booking, repo-map hold, worktree prompt stability, compaction spend resume and zh-CN catalog parity.

## 0.1.0.6 (Alpha) — 2026-12-24

A drop-in replacement for 0.1.0.5 (Alpha). This release makes worktree isolation end to end, adds secret redaction before context and egress, bundles document-processing skills for Word, PDF, slides, spreadsheets and co-authoring, brings the Christmas theme and snowfall, refreshes the model catalog, and lands a broad hardening, performance and memory pass across large files, tools, caching and the platform sandboxes — alongside the Bun 1.5.0 workspace, flatter interface and cross-platform CI fixes.

### Added

- **Document-processing skills.** Built-in skills now cover Word (`docx`), PDF (`pdf`), presentations (`pptx`), spreadsheets (`xlsx`), and collaborative document authoring (`doc-coauthoring`), bundled into the binary like the existing repo skills. They include standard-library readers/validators, pypdf/PDF operations, workbook formula/error checks, and references for tracked changes, forms, chart/design rules, formula compatibility, and visual QA. Existing skills were tightened: `verify` drops machine-specific paths and documents the gates and HEAD constraint, `fix-ci` reflects the ten-job workflow, and `skill-writing` documents block-scalar frontmatter, bundling, and freshness checks. Local machine paths and usernames were replaced with repo-relative siblings and placeholders across docs, tests, and skills.

- **Worktree isolation is now end-to-end and works for Task too.** Subagent spawns run a workspace-scoped tool table (`toolsForCwd`) in both the REPL and headless hosts, so built-in Read/Edit/Write/Bash/Glob/Grep/LS and inspection tools act in the worktree rather than the parent checkout; permission and sandbox policies follow the same root. Fresh worktrees are seeded with the main checkout's uncommitted tracked changes, deletions, and untracked non-ignored files as a detached baseline commit, so an untouched seeded worktree still cleans up as unchanged; `.gitmodules` triggers `git submodule update --init --recursive` with a warning on failure. `Task` accepts `isolation: "worktree"`, keeps changed checkouts and reports their paths, preserves the worktree across `SendMessage`, and cleans up unchanged ones when the handle is evicted. Added real-git integration tests covering seeding, cleanup, and built-in tool isolation.

- **Secret redaction before context and egress.** `packages/ai/src/redact.ts` replaces PEM private keys, provider/package tokens, URL userinfo and query secrets, `Authorization`/`Cookie` headers and bearer tokens, dotenv/shell and quoted JSON/JS credential assignments, sensitive CLI flags, and sensitive tool-schema defaults with `[REDACTED…]` markers. `runToolPipeline` redacts tool results (including `afterToolCall` replacements) before admission, and `dispatchStreamFn` redacts the full outbound context again before any provider adapter runs, so `.env` contents, keys, or customer credentials accidentally read by the model cannot reach a cloud API. Placeholder values (`$VAR`, `${VAR}`, `<...>`, `***`) are preserved, and the scans are linear on long repeated output.

- **Workflow concurrency now scales dynamically.** The workflow gate starts at one permit and grows one slot after each limit's worth of successes up to `min(16, cpus - 2)` (or the call's `concurrency` ceiling). A throttling failure (429, rate limit, quota, resource_exhausted, overloaded) halves the limit once per burst, and later successes ramp it back up, so fan-outs adapt to provider capacity instead of using a fixed cap.

- **`roles.local` now drives `/btw`.** When the local seat resolves, `/btw` side questions call it through `AgentSession.aside(..., { model })`, keeping that request on the machine-local daemon rather than the session's cloud provider; unset, `/btw` keeps the session model. The startup warning for an unconsumed local seat is removed.

- **Christmas theme and snowfall effect.** `/theme christmas` adds a dark holiday palette: snow-white text, evergreen borders, gold accent and selection, and candy-red highlights, with each state colour kept distinct. The theme turns on an animated snow band above the prompt, adapted from the reference canvas effect (bounded flake count, fall speed, wind drift, size/opacity-styled glyphs, edge wrap and top respawn); `/snow [on|off]` toggles it for any theme and saves `snow` in settings, with the setting unset following the Christmas theme.

- **December 2026 model releases in the catalog.** Claude Opus 5.6 and Sonnet 5.6 (2026-12-21), GPT-6.3 Astra (2026-12-11), GPT-6.2 Astra and Sol (released 2026-11-17, backfilled 2026-12-23), Gemini Helium (2026-12-18), MiniMax-M4 (2026-12-03) and MiniMax-M4-Highspeed (2026-12-14), GLM-5.4 (2026-11-23), Mistral 5 Flash and Nano (2026-12-17), Muse Ember 1.1 (2026-12-08), Kimi K3.2 Flash (2026-12-22) on the Kimi Code plans and OpenCode Go, and the DeepSeek Flash 2026-12-14 update are registered with their published limits, prices, and effort levels. The matching OpenCode Zen/Go and OpenRouter rows are added as well; Gemini 4 Carbon and Argon move to their post-promotion 4/20/0.2 rates.

### Changed

- **Performance and memory pass for large files and large repositories.** `Read` streams files above 256 KiB in 64 KiB chunks with bounded line buffering instead of loading and splitting the whole file; `SessionStore.load` streams JSONL with a 256 KiB decoder buffer instead of holding the whole transcript plus a split-line array; redacted strings are cached in a bounded LRU so repeated outbound context redaction avoids rescanning unchanged system prompts/messages; tool-schema token estimates cache their JSON size per tool table; `Glob` fills mtimes in a bounded-parallel batch instead of sequential stats, `Grep` prefetches batches of eight files concurrently while preserving deterministic result order, and TUI text wrapping no longer re-measures the remaining line (quadratic on long unwrapped output); tail buffers avoid O(n) `shift()` on tiny chunks, spill-file writes are buffered in 64 KiB batches, and the streaming markdown preview parses only its last 32 KiB tail. Prompt-cache capability and prefix tracking now model Gemini implicit caching: Gemini 2.5 has a 2048-token minimum prefix and Gemini 3/4/Helium models 4096 tokens (automatic, no explicit cache key or TTL), with tool-schema serialization shared across prefix identity, size estimation, and cache-tracker fingerprints.

- **Default model is GPT-6.3 Astra.** New sessions, `--help`, `/doctor`, the README screenshot, and the documented examples now use `openai/gpt-6.3-astra` instead of `anthropic/claude-sonnet-5`. Explicit `--model`, `settings.model`, and `roles.main` still take precedence; wizard branches that sign in to a Claude or ChatGPT subscription keep the model that credential can run.

- **Subscription account safety and compatibility.** Claude, ChatGPT, and Gemini subscription traffic now queues one request per provider at a time, cools down after 429/529 responses (honoring `Retry-After`, capped at five minutes), and uses a three-attempt retry ladder with a two-second base delay and jitter; a `Retry-After` longer than the retry ceiling ends the attempt with `rate_limit`. The subscription wires also carry the first-party client shapes: Claude requests send the Claude Code betas, identity system block, CLI User-Agent, `x-app`, `x-client-request-id`, and a stable `x-claude-code-session-id`; ChatGPT requests send codex `session-id`/`thread-id`/`x-client-request-id` headers and User-Agent, and the catalog gains `chatgpt/gpt-6.3-astra`; Gemini runs `loadCodeAssist`/`onboardUser` to obtain and persist the Code Assist project (honoring `GOOGLE_CLOUD_PROJECT`) and sends `session_id`. These changes keep accounts usable and reduce accidental bursts; they do not conceal the client or bypass provider controls.

- **Holiday logo and icon.** `docs/assets/labunbun-holiday-logo.png` is committed with a multi-size `docs/assets/labunbun-holiday-icon.ico` converted from it (16–256 px, rounded corners); the Windows build and installer now use the holiday icon.

- **README slimmed and reference docs split out.** The README is now a short overview — pitch, prebuilt binaries and source install, quick start and migration, four highlights, a docs index, development gates, sponsor and license — with a terminal screenshot at the top. Command tables, configuration/settings, security, tools, runtime features, yoshi import, gamepad/editor details, and developer scripts live under `docs/`; the blackboard design note moved to `docs/blackboard.md`. The charity and disclaimer text is preserved verbatim in a collapsible block.

- **`/help` is a grouped, rounded reference card, and every panel has rounded corners.** `/help` no longer prints a dim wall of plain text: commands are grouped into sections (Session, Model & permissions, Context & tasks, Workspace & tools, Interface, Skills & plugins), each row puts the command name in the accent colour, its description in body colour and its argument form on a quieter line under the description, and the key bindings get a labelled column. Command descriptions are trimmed to terse one-line summaries, long skill/plugin descriptions are cut to their first clause in the card, and the card keeps wrapped text inside its own column at narrow widths. Dialogs, status and activity cards, the command wheel, the watch panel, the shortcut overlay and the on-screen keyboard now use rounded borders like the prompt and split panes.

- **`/model` is a two-level picker grouped by provider.** The first dialog lists vendors with their readable labels (from the config hub), model counts and a current-model marker, ordered Anthropic and OpenAI first; choosing one opens that provider's models, still type-to-filter, with the current model highlighted. Esc in the model list and the trailing `← Back to providers` row go back one level; the flat list of all 400+ offered models is gone.

- **The workspace runs on Bun instead of pnpm.** `packageManager` is now
  `bun@1.5.0`, dependencies resolve from `bun.lock` (migrated from the pnpm
  lockfile with the same pinned versions), and `pnpm-workspace.yaml` and
  `pnpm-lock.yaml` are gone. CI installs with `bun install --frozen-lockfile`
  through `oven-sh/setup-bun@v2` alone, which reads the version from
  `packageManager`. The missing-`node-hid` hint now points at `bun add`, and
  the README install and gate commands use `bun`.

- **Bun 1.5.0.** The runtime, `@types/bun`, the `engines.bun` floor, the README
  requirement, and every CI job move from 1.4.4 to 1.5.0.

- **Dependencies brought to their latest in-range versions.** `zod` moves from
  4.4.3 to 4.6.7 in every package that uses it; `@anthropic-ai/sdk` 1.6.0 →
  1.24.0 and `openai` 7.5.0 → 7.80.0; `@agentclientprotocol/sdk` 2.4.0 →
  2.15.0; `@modelcontextprotocol/sdk` 1.32.2 → 1.32.3; `web-tree-sitter`
  0.27.2 → 0.27.3; `react-devtools-core` 8.0.0 → 8.0.1; `@types/react`
  19.3.0 → 19.3.4; and the optional `node-hid` 3.4.0 → 3.5.0. Each
  `package.json` range moved with its lock entry.

- **Three transitive advisories fixed.** `bun audit fix` moves `cross-spawn`
  7.0.6 → 7.1.1 (the critical Windows batch-file command injection and two
  Windows argument-injection advisories) and `ws` 7.5.13 → 7.5.14 (the
  unbounded automatic pong response memory-exhaustion advisory). `bun audit`
  reports no vulnerabilities.

- **The interface is flatter and quieter.** The first screen is the bun mascot
  beside three plain lines — name and version, model, workspace — with no
  border, slogan or tips column; the mascot drops on narrow or short terminals.
  The prompt placeholder is `Type a message, or / for commands`,
  and the legend under it keeps only `Enter send · ? keys · /help` (or the
  mid-run `Enter steer · Tab queue · Esc interrupt`). The thinking word ladder
  and done-verb flavor are gone: `Thinking…` and `Done in 12s`. Dialog titles
  ask one question (`Allow Bash?`, `Review plan`), option wording and footers
  are shorter, and the picker preview is no longer a box inside a box. The
  task strip loses its border, overlays say `Esc close`, and the watch note is
  `Updates every 2s · Ctrl+V switches`. See `docs/dev/ui-design.md`.

- **The prompt footer carries the running state, and the first screen adds
  quick references.** The first screen's bun mascot now has four faint quick
  references beside it (`/model`, `/yoshi`, `/beetle`, `shift+tab`); the prompt
  footer puts `sandbox: … · 12k / 128k · $0.00` in dim text at the right when
  it fits. Startup notices use a monospaced `◇` mark instead of the coloured
  `ℹ` glyph, skipped skills read `skill skipped`, quiet conditions (`gamepad
  idle`, `catalog refreshed`) stay in `/doctor`, and the remaining
  emoji-capable chrome glyphs were replaced with safe symbols.

- **Streaming stays smooth on long answers.** Tool output updates are coalesced
  with text and thinking deltas into one state update per frame, the REPL no
  longer rerenders for each tool chunk, completed entries seal into scrollback
  immediately instead of being re-laid out in the live tree, and the streaming
  preview draws only the recent blocks that fit the viewport.

- **Thinking is collapsed by default.** A completed thinking block becomes a
  `▸ Thought for 12s` row; raw thinking is never painted into the streaming
  preview. `Ctrl+E` shows or hides the full text (bounded viewport repaint on
  the live screen, inline in the split and transcript views), and restored
  sessions keep thinking rows collapsed as well.

- **Edit and Write calls show an inline diff in the timeline.** The unified
  diff is built from the tool input when the call starts, so it scrolls with
  the conversation while the call is running and remains after success; a
  failed call shows the error instead of a diff that did not land.

- **Confined commands cannot read secret stores by default.** macOS seatbelt
  profiles deny reads and writes under `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/.kube`, and `/var/run/docker.sock` after the read baseline; Linux bwrap
  masks existing directories with an empty mode-000 read-only tmpfs and files
  or sockets with `/dev/null` (after resolving symlinks), stripping
  `--ro-bind` for deny entries. Add paths with `permissions.denyRead`
  (`~` expands against the session home; relative paths are ignored), shown
  by `/permissions`. `danger-full-access` applies none of it.

- **The Windows AppContainer sandbox is complete enough to select on a real
  machine.** A toolchain root whose DACL the user cannot rewrite (such as an
  elevated `D:\Program Files`) is staged once into a user-owned cache under
  `%LOCALAPPDATA%\labunbun\toolchains` and granted there; program paths and
  environment values are rewritten to the copy. Windows PowerShell 7 (`pwsh`)
  becomes the preferred Windows shell, confined PowerShell scripts travel as
  `-EncodedCommand`, and MCP stdio servers and hook commands are confined
  through a relay process that pipes stdio into the container. Every profile
  carries the custom capability `labunbun.sandbox`; the runtime grants it a
  this-folder-only traverse + read-attributes ACE on user-owned ancestor
  directories, and the new one-time elevated `__sandbox-provision` command
  does the same for each fixed drive root, `%SystemDrive%\Users`, and the
  profile directory so confined CLI runtimes can stat their ancestors without
  listing their contents. Restricted network and read-only now both
  work with the container through a network-less profile and the loopback
  exemption. Profiles are renamed with a `c1` generation segment.

### Fixed

- **Low-priority hardening follow-up.** Budget gates now follow the active main/plan seat instead of the answering model ref, so `--model`/`/model` switches keep `roles.main`/`roles.plan` ceilings. Permission diffs count and slice huge Write/Edit bodies without materializing every line. The command wheel gains keyboard navigation/run/close (Esc/q, arrows, PgUp/PgDn, Enter) and disables the prompt behind it. POSIX foreground/background shells spawn detached and tree-kill their process group; MCP connects landing after shutdown start close themselves, and `/mcp approve` connect failures are reported; benchmark and demo scripts bound output, cancel pipes and kill on timeout, quote hook paths, and discover Inno Setup via UTF-8 PowerShell; the gamepad probe clears rumble/lightbar on signals or exceptions.

- **Hardening pass across error paths and security boundaries.** Workflow scripts now run behind prototype-free, JSON-only bridges in a null-prototype vm context (meta evaluation included), closing host-realm constructor escapes; OAuth refreshes serialize forced refreshes behind an in-flight mint and only clear the refresh token they actually failed with; the subscription gate keeps its queue when a waiter aborts; managed `disableBypassPermissionsMode` and `allowManagedPermissionRulesOnly` are enforced on `/mode`, Shift+Tab, resume, and session grants, and memory/path-rule walks require per-directory trust. `Task` worktrees are created only after budget validation and swept at shutdown; worktree cleanup fails closed on status errors; `/rewind` validates checkpoint paths against the workspace; recovered shells carry an OS start-time identity before `/stop` may kill them; `PreToolUse` hook errors fail closed; hook commands use the payload cwd and POSIX timeouts kill the whole process group; ACP notifications catch disconnects and shutdown settles active turns; headless teardown releases MCP/subagent resources on throws; MCP config/schema parsing validates shapes and survives malformed schemas; web bodies have bounded/abortable reads; atomic writes retry rename and never fall back to destructive in-place writes; the redactor covers unquoted YAML/JS assignments; grep rejects nested-quantifier regexes; and TUI/CLI paths (REPL prompt rejections, picker/queue cleanup, raw-mode rollback, keypad chunk prefixes, table layout, argument values, stdin bounds, and gamepad timer/source isolation) surface failures instead of crashing or swallowing them.

- **Resizing the terminal no longer duplicates transcript rows into the scrollback.** The resize repaint now accounts for the live frame's measured height and clips a tall entry to its visible tail rows, so the rows it reprints after erasing the viewport always fit on screen; the old frame is forgotten before the erase instead of being restored briefly, which could scroll a line of a full-height frame into history. A long answer or tool result on screen at resize time no longer prints its whole body again.

- **Numpad `/` (and the other numeric keypad keys) work under the kitty keyboard protocol, including with Num Lock on.** Ink 8 parses keypad keys as non-printable kitty names and its input hook drops them before any prompt handler sees them, so the numpad `/` looked dead while the main keyboard `/` worked. Stdin is now wrapped to rewrite kitty keypad sequences (and legacy application-keypad sequences) into the typed characters or legacy key sequences; Shift, Caps Lock and Num Lock bits in the modifier field still type the keypad character, while Ctrl/Alt/Meta combinations pass through.

- **`/` reaches the command list from Chinese IME punctuation in vim mode too.** Vim's normal and visual modes swallowed `／` / `、` and the other slash lookalikes as unmapped keys before the host could convert them to `/`; an empty prompt now opens the command door as it does for the half-width key. Other slash variants, non-ASCII punctuation an IME may emit for the key, and lookalikes committed in one chunk with following keys are recognized as well; `prompt.input` lines in the `LBB_INPUT_TRACE` log record every key the prompt received.

- **Git Bash (MSYS) and Windows PowerShell 5.1 run inside the Windows AppContainer.** Staged toolchain PE images gain `DYNAMIC_BASE` so forked children share image bases under the container's mandatory ASLR; a known `msys-2.0.dll` build is patched for container named pipes, token-default DACLs, and low-entropy child stacks; and the host creates Cygwin's `BaseNamedObjects` and session object directories with the sandbox capability ACE. PowerShell 5.1 and `cmd /c dir` work after the one-time `__sandbox-provision` ancestor grant. The probe now stages and selects a Git Bash instead of declining it, and the stage manifest version moves to 2 so old cache copies are rebuilt.

- **Linux `.git` protection can no longer be bypassed by renaming its directory.** `buildBwrapArgs` binds every existing directory between a writable root and a protected path onto itself read-write, making it a mount point that the kernel refuses to rename (`EBUSY`) without freezing anything inside it; Landlock was evaluated first and cannot express a deny carve-out inside an allowed parent. On the same Linux path, the restricted-network command now gets a stricter syscall filter stacked after the loopback bridge is up, refusing `socket(AF_UNIX)` and `socketpair(AF_UNIX)` with `EPERM` while the bridge keeps its host socket, and `confineSpawn` wraps the command in that helper so MCP stdio servers and hook commands carry the filter too. The bridge probe's clean-up line also closed both descriptors with one `exec` now (`exec 7>&- 8>&-`): the previous two-word form made bash run the second `exec` as a command (`exec: exec: not found`), which broke every real two-port HTTP+SOCKS bridge on Linux.

- **Linux restricted commands cannot take the bridge's socket by pidfd.** The strict command filter now answers `pidfd_getfd` and `process_vm_readv`/`process_vm_writev` with `EPERM` (on top of the `AF_UNIX` refusals), so a same-uid sibling inside the namespace cannot duplicate the loopback bridge's host socket descriptor or read its memory. The compiled Linux binary's `__seccomp-exec` branch was exercised directly in strict and `--base` modes.

- **macOS seatbelt: an SBPL-syntax path is verified as an opaque `-D` value on CI.** A new smoke row builds a workspace whose path contains `") (allow file-write* (subpath "…")` and asserts writes inside succeed while a sibling write outside stays refused; it runs on the macOS runner alongside the existing real `sandbox-exec` rows (CI run 51278947421 passed it).

- **Windows AppContainer performance and isolation.** The shared `%TEMP%` tree (29 s acquire / 30 s release on a large real temp directory) and the `~\.bun`/`~\.npm` caches (`~\.bun` held 95,321 cache files) are no longer granted recursively: the child gets its profile's `Packages\<profile>\AC\Temp` as `TEMP`/`TMP`, `BUN_INSTALL_CACHE_DIR` and `npm_config_cache` point at subdirectories of it, and only `~\.bun\bin` and `~\.bun\install\global` stay granted for global installs. Profile names hash the canonical path so short/long or linked spellings share one identity. The spill test that timed out at 30 s now finishes in a 6 s file run.

- **Windows AppContainer: read-denied paths inside the workspace, absent `.git`, and file delete/rename.** The grant removes the container SID's access from every `deny` path inside a granted root (and refuses a grant covered by one), an absent `<root>\.git` gets a pinned empty placeholder while the grant is open and is removed on release when still empty, and re-measuring on Windows 11 26300 after the capability provisioning shows confined `del`, `ren`, `move`, and `rmdir` inside the grant all succeed.

## 0.1.0.5 (Alpha) — 2026-11-16

A drop-in replacement for 0.1.0.3, and the largest release so far. The prompt
is sized before the model sees it, with effort to match; the Windows read-only
policy now runs under an AppContainer grant; a quiet session summarizes before
its prompt cache expires; compaction requests and the turns they replace are
booked on the bill; five more providers and the Claude Fable 5.2 / Mythos 5.2
family join the catalog; the binary ships its built-in skills; `Ctrl+T` splits
the screen; the approval and permission dialogs, the prompt box, and the first
screen were reworked; `/yolo` asks for one of three phrases; and `/` typed
through a Chinese input method now opens the command list.

### Added

- **YOLO asks for one of three phrases.** Arming YOLO from `/yolo` now picks
  one warning at random from `I only live once`, `The World Is Yours.`, and
  `Don't Panic.`, and the dialog shows only the one it picked. The typed answer
  must match that spelling exactly after trimming — case, apostrophe, and the
  final full stop included. The list lives in one place
  (`YOLO_CONFIRMATION_PHRASES`) and is exported for tests. See
  `docs/dev/yolo-mode.md`.

- **Windows enforces read-only without a native backend.** A read-only policy
  that used to resolve `refused` on Windows now runs under an AppContainer
  grant that carries only `FILE_READ_EXECUTE` on every granted root — the
  workspace included — so the command can read the tree and run what it
  needs, and writes both inside the workspace and outside the grant fail.
  The grant gets its own profile name (`labunbun-ro-<digest>`,
  `labunbun-net-ro-<digest>`) so it never shares a refcounted identity with a
  write grant, and no `.git` narrowing is needed because the mask already
  refuses every write. Read-only with `network: "restricted"` still resolves
  `refused`: the container can only reach the restricted axis through a
  loopback proxy it cannot see. `describeSandboxBackend` says which of the
  two modes is in force. See `docs/dev/sandbox.md`.

- **The process scales to the request.** Every user prompt is now read for its
  size before the model sees it: `trivial` (an explicit small cue such as
  `just`, `typo`, `只改`), `complex` (scope words such as `all`, `refactor`,
  `所有`, or three named files), or `standard`. A trivial change is told to make
  the smallest edit, run the one check that covers it, and add no tests, docs,
  or defensive handling; a complex one to read first, state a short plan, and
  stop once the relevant checks pass. A question with no change verb — or only
  a negated one, as in "do not change anything, explain it" — is read as an
  answer, not an edit, while "don't forget to change it" stays a change; a
  question that asks for advice ("should I refactor this?", "该不该重构整个
  项目？") is an answer even when it names a change verb, while "can you fix
  it?" is still a request; a later imperative sentence makes the message a
  change ("why does it fail? fix it."), and so does a split request ("explain
  first, then fix it", "先解释一下，然后修复这个 bug"). The paths it counts
  ignore URLs and accept both separators, and a negated scope word adds nothing
  ("don't refactor everything, just fix the typo" stays trivial). `standard`
  adds nothing, so an ordinary request keeps the bytes and the effort it had.
  The same read sets thinking effort — `low` for
  trivial, `high` for complex — unless you set a level yourself. The
  instruction is part of the stored message, keeping the cache prefix stable,
  and is stripped from the transcript, the resume preview, export, and the
  requests a compaction keeps verbatim. `LBB_TASK_SCALE=off` turns it off. See
  `docs/dev/task-scale.md`.

- **The task scale reads negated requests and the bare Chinese verbs.** `改` is
  back in the verb list (a regression from the split-request change), a bare
  `不` now negates the verb after it, and `不得不` is not read as a negation. A
  polite request whose only listed verb is negated stays an answer ("Please
  don't refactor the entire codebase"), while a request with no listed verb is
  a change ("Could you enable the cache?", "Can you swap these two
  arguments?"). A question that only asks for an explanation still stays an
  answer.

- **The sandbox stops paying for scans that cannot change its answer.** Write
  and Edit, and Bash outside workspace-write, no longer run the depth-4
  protected-path walk whose result they discard — 76 ms for the walk and a
  152 ms median per Bash call on Windows. `workspacePolicy` gains
  `deriveProtectedPaths`; the write guard already refuses `.git` at any depth,
  and the read-only and full-access policies discard the list anyway. Bash in
  workspace-write still re-derives it on every call, so metadata created
  mid-session is still protected.

- **A timed-out confined command takes its process tree with it.** The Windows
  tree kill is now one helper (`taskkill /T /F`, with each caller's own
  fallback preserved), and the AppContainer runner calls it before
  `TerminateProcess` on both abort and timeout. A grandchild no longer keeps
  writing, locking files, or holding ports after the tool has reported failure.
  The normal-exit path is untouched.

- **A half-written compaction no longer erases the turn it kept.** The boundary
  records the ids of the retained suffix messages. A load that finds only a
  strict prefix on the chain rolls the leaf back to the transcript the summary
  replaced, and the resume notice names it ("1 interrupted compaction rolled
  back to the previous transcript"). A write that fails mid-suffix leaves the
  live transcript on its old leaf, and a real branch inside the suffix is not a
  prefix, so a choice the user made is never read as a crash.

- **A quiet session summarizes before its cache expires, not after.** The REPL
  now watches the main conversation's prompt cache and, once its entry is close
  to expiring, runs the summary while the prefix is still a cache read. The
  trigger is the provider's own lifetime — including a downgrade it announced —
  with a lead of up to two minutes; a provider whose cache is automatic and
  whose lifetime is not reported gets no pass at all, because there is no
  expiry to fire ahead of. The floor is the compaction threshold capped at
  200,000 tokens, the summarizer must share the session model's prefix identity
  or the request would pay full price, and a turn always wins: the pass never
  starts beside one, aborts when one starts, and does not adopt a summary that
  finished after a new message arrived. Its `done` line reads "Context
  compacted while idle", its failures stay silent (nobody was waiting), and it
  clears rather than counts the rapid-refill run. `compaction.idleSummary:
  false` turns it off; `compaction.enabled: false` still turns off the whole
  automatic side. See `docs/dev/compaction.md`.

- **Permanent failures stop retrying.** TLS certificate errors, `ENOSPC`,
  `EROFS`, `EACCES`, and unsupported-protocol errors take the first-attempt
  terminal path instead of climbing the 10-attempt, 30-second-max ladder.
  Unknown status-less errors, `ECONNRESET`, `503`, and the `529` cap keep the
  retries they had.

- **Malformed tool arguments fail before validation.** A tool call whose
  arguments are not JSON is carried as a dedicated `MalformedToolArguments`
  value and answered before schema validation, `validateInput`, hooks, and
  permissions. A schema with no known keys (`z.object({})`, an MCP
  `passthrough()` schema) used to strip the old sentinel and run the tool with
  `{}`, reporting success. The error now names the JSON parse failure and a
  truncated raw excerpt, no tool starts, and the concurrency partitioner treats
  the call as serial without asking the tool.

- **Edit says what is actually wrong with its target.** A cold-path Edit on a
  missing file answers "does not exist - use Write" instead of "was not read
  this session"; a directory and a permission failure are named the same way.
  A file that exists keeps the read gate it had.

- **Claude Fable 5.2 and Claude Mythos 5.2 are in the catalog.** Both carry the
  1M-token window, 128K output, always-on adaptive thinking, and $8/$40 pricing
  with the 0.025x cache read. Their pages are the first to name all five effort
  levels, so `xhigh` and `max` now reach those two rows. The same notes state
  that the prefix check runs on every account, which also moves Mythos 5.1 into
  the rows that opt into dropping a mismatched thinking block. Fable 5.2 is
  pinned on OpenCode Zen and OpenRouter as well, and the `fable` migration alias
  resolves to it.

- **A logo.** `docs/assets/labunbun-logo.png` is the new mark, shown at the top
  of the README.

- **The Windows build carries the mark.** `docs/assets/labunbun-icon.ico` is the
  logo trimmed to its content, set on a white rounded square, and rendered at
  nine sizes from 16 to 256 pixels, so Explorer picks a sharp frame at every
  zoom. `bin:build` embeds it with `--windows-icon` and fills the executable's
  version resource — title and description `LaBunbun Code`, publisher
  `zayokami`, version `0.1.0.4`, and the MIT copyright line — instead of
  leaving Bun's own metadata on the file. The installer takes its setup icon
  from the same file.

- **The system prompt adapts to the model family.** Every session now resolves
  its model to a profile: Claude, GPT, Gemini, DeepSeek, Kimi, Qwen, GLM,
  MiniMax, Mistral, Meta, Hunyuan, MiMo, NVIDIA, a local Ollama model, or an
  unknown row. The profile adds a `# Model guidance` section naming the active
  model and carrying the family's tool and edit habits, and selects a short
  prompt for small windows and small local models. A gateway row is read as the
  model it serves, not as the gateway. `/model` rebuilds the prompt with the
  new model, and a subagent gets the profile of the model it actually runs on.
  The layer is per family, not per model, and it does not change thinking
  parameters, limits, or tool availability — those stay on the model row where
  the wire adapters read them. See `docs/dev/model-profiles.md`.

- **Five more providers: Tencent TokenHub, Xiaomi MiMo, Meta's Model API, and
  Kimi's China and Code hosts.** `tencent/` carries `hy4`, `hy4-preview` and
  `hy3` from TokenHub, Tencent's official home for the Hy generation, keyed by
  `TENCENT_API_KEY` or `TOKENHUB_API_KEY`; `hy4` also joins the OpenCode Go
  plan. `xiaomi/` carries `mimo-v2.6-flash` and `mimo-v2.6-pro` on Xiaomi's
  pay-as-you-go host, keyed by `MIMO_API_KEY` or `XIAOMI_API_KEY`. `meta/`
  carries the six Muse models from `api.meta.ai`, keyed by `META_API_KEY` or
  the docs' `MODEL_API_KEY`. `kimi-cn/` is the China platform's copy of the six
  Kimi API rows, and `kimi-code/` and `kimi-code-cn/` are the two region-locked
  Kimi Code plans, priced at zero because the plan bills a membership. Each
  regional host takes its own key (`KIMI_CN_API_KEY`, `KIMI_CODE_API_KEY`, or
  `KIMI_CODE_CN_API_KEY`) and cannot be reached with another region's. The
  Kimi cache floor applies to all three Kimi doors, `/model` discovers each
  provider's listing at startup, and every host can be moved with
  `<PROVIDER>_BASE_URL`.

- **`/yolo` turns off the permission gates for one session, with a typed
  confirmation.** Typing `/yolo` opens a dialog that names what stops — the
  dangerous-command classifier, ask rules, and every approval prompt — and what
  remains: deny rules, hooks, the sandbox and its network policy, plan mode's
  read-only gate, tool validation, and MCP approvals. It takes the exact
  sentence `I only live once`, capitalisation included, to enable; a mismatch
  keeps the dialog open, and Escape cancels. The posture lives on the session
  only: it is not a permission mode, is not in the picker, the settings, the
  CLI or the policy snapshot, cannot be resumed, and ends with `/yolo`,
  `/yolo off`, any mode change, or a single Shift+Tab. Escalated Bash calls,
  which ask to leave the sandbox, are denied while it is on. Subagents and
  beetle members follow the root session live, and hosts without an interactive
  phrase surface cannot enter it. See `docs/dev/yolo-mode.md`.

- **The built-in skills ship inside the binary.** Release artifacts carry the
  skill files from `.labunbun/skills` (bodies and `references/`) embedded in the
  executable instead of expecting a directory beside it. They are written once
  per version under `~/.labunbun/bundled-skills/<version>/` — a content digest
  rather than the version alone decides when to refresh — and loaded beneath the
  user's and the project's skills, so a local skill with the same name replaces
  the built-in one. `bun run skills:bundle` regenerates the import list;
  `bin:build` and `release:package` run it first.

- **`Ctrl+T` splits the screen when the terminal has room.** On a terminal at
  least 88 columns wide and tall enough for two panes, the watch panel moves to
  a right column and the transcript takes the left one, with the prompt still
  under both — two live surfaces at once instead of one at a time. The
  transcript pane opens on the tail of the conversation, its header names the
  entries it is showing (`Conversation 12-17 of 40`), and `PgUp`/`PgDn` page it
  back and forward by the span the pane is showing. A page, once turned, stays
  put while new output arrives below, and the header counts it (`· 3 new`);
  paging back to the tail resumes following, and sending a message returns
  there. The right column carries the watch panel over a compact task strip —
  up to three unfinished tasks, an exact row budget — with one blank column
  between the panes. `Ctrl+T` or Escape closes the split. The terminal's
  scrollback above the frame is untouched and stays full width, so nothing is
  reprinted or lost. Narrow or short terminals keep the inline watch panel —
  the same key, one honest placement rather than a squeezed split. The left
  pane is drawn by a line model that fits its rows exactly, after a measured
  ink 7.1.1 bug in which an overflowing fixed-height box merged and dropped
  rows; see `docs/dev/split-pane-design.md`. The panes share one height budget
  with the rest of the frame: a dialog or card takes the frame while it is open
  and the split returns unchanged afterwards, and queued-message rows are taken
  from the panes first, so the frame never grows past the terminal.

- **The approval diff marks the words that changed.** A removed/added pair in
  the permission dialog keeps its line colour and draws the words that actually
  differ in bold, so `const answer = 1;` against `const answer = 42;` points at
  `1` and `42` instead of asking the reader to compare the lines by eye. A pair
  with almost nothing in common stays one colour, and an unaligned body or a
  `Write` has no counterpart to pair with, so it is drawn as before.

- **The permission dialog has one-key answers.** `y` allows once, `n` denies,
  and `a` takes the session's standing "don't ask again" answer when the list
  offers one. An escalated Bash call has no such row, and `a` there does
  nothing rather than promising a grant the engine would not honour. The legend
  names `y` and `a`; Esc already stands for deny.

- **The first screen folds its startup notices into one dim line.** Notices
  that used to print raw between the greeting and the prompt — a controller
  that is not attached, skill folders that failed validation, a catalog refresh
  — are summarised under the greeting (`ℹ gamepad idle · skill not loaded ·
  /doctor for details`). None of them needs an answer before the first prompt,
  and unboxed between the two things that do, they read as a broken start.
  `/doctor` prints the full sentences after its health rows. A notice that
  carries something to act on still gets its own transcript row, and one that
  arrives after the conversation has started is said there instead, because
  there is no greeting left to fold it into.

### Changed

- **A Windows command joins an installed sandbox grant instead of rewriting
  the ACLs.** The last release of an AppContainer grant no longer tears the
  ACEs down immediately: it arms a 120 s idle window, and the next command in
  the same workspace finds the grant in the map and joins it. The ACL work is
  the expensive part of a confined Windows command — an inheritable ACE walks
  the whole subtree on the way in and its removal walks it on the way out,
  measured at 1.3–3.1 s for a 300-file workspace with a 3,000-object `.git` —
  and a join is one map lookup. The window ends on an unref'd timer, which
  runs the same teardown an immediate release does; a process that exits
  inside it leaves the reusable ACEs a crash already leaves. Shutdown flushes
  every idle grant. A grant a command still holds is refused for new roots
  exactly as before, and an idle grant is replaced instead, so the window
  never changes which commands the policy lets run.

- **Interactive mode says why it needs a terminal.** When stdin is not a TTY
  (a pipe, a CI step, a launcher that captures output), the session now exits
  before the first frame with a message pointing at `-p "<prompt>"`, instead of
  drawing the screen and then failing in the renderer — which looked like a
  flash and a crash.

- **The empty screen introduces itself.** A session with no messages now opens
  on a welcome panel instead of a bare prompt: the mascot and
  `Welcome to LaBunbun Code` with the version under it on the left, a short
  `Tips for getting started` column on the right, and the workspace and model
  underneath. The panel measures the terminal and steps down — two columns, then
  one, then the name alone — and is not drawn at all below 34 columns or 14 rows,
  so the prompt always fits. It leaves the screen once someone has written to the
  transcript — startup notices underneath it do not count — or a turn, dialog or
  overlay is active.
- **The first screen is quieter.** The `starting interactive mode…` line is gone:
  it stayed in the scrollback above the greeting, stating the same facts worse.
  Consecutive startup notices now print as one block rather than one blank line
  per row, which keeps the greeting, the notices and the prompt on a short
  terminal.
- **The prompt is a rounded box with a `>` in the margin.** The writing surface
  reads as an input rather than an output log; the glyph carries the accent
  colour and multi-line drafts hang under it. The vim and permission badges and
  the key hint moved below the box, where they are a legend for the prompt
  instead of a second border inside it.
- **An answer has a margin of its own.** Assistant prose now carries the same
  dot a tool call does, in a muted colour, with the body two columns in — so a
  reply, the code block under it and the tool row after it share one left edge,
  and a turn reads as one speaker's. The streaming preview uses the same gutter,
  so the answer does not shift left when the stream seals.
- **The prompt's legend tells the truth while a turn runs.** The hint under the
  box said `Enter send` even mid-turn, when Enter steers the running agent (or
  queues, when it cannot be steered) and Tab queues behind it. It now names
  those meanings while busy and returns to the idle legend when the turn ends.

- **Two working directories no longer share one project key.** The key was the
  absolute path with every `:`, `/` and `\` folded to `-`, so `/srv/a-b` and
  `/srv/a/b` named one directory: sessions, project trust, MCP approvals, costs
  and tool output all landed in the same store. The key now percent-escapes
  those characters along with `%` itself, which is reversible and therefore
  distinct for every path. A session listed under the old key is moved to the
  new one when the `cwd` in its header matches, and a cost ledger under the old
  key is read once — but project trust and MCP approvals are not carried over:
  the old name cannot say which project granted them, so they are asked for once
  more rather than widening a grant to a neighbour.

### Fixed

- **`/` reaches the command list through a Chinese input method.** In Chinese
  punctuation mode the IME translates the `/` key before the terminal sees it:
  `、` under Microsoft Pinyin, `／` under full-width punctuation. The buffer
  took the lookalike, it never matched the command prefix, and `/` read as
  dead — no list, no error, just a character that is not the one the user
  asked for. At an empty prompt those two characters are now stored as the
  half-width `/` and the list opens; mid-buffer they stay the characters
  typed, so `、` in a Chinese sentence is untouched.

- **A compaction's own request is on the bill.** A summary is a full-prefix
  request — the most expensive one a session sends — and its message never
  enters the transcript, so every surface that costed the conversation from its
  messages alone reported the turns and omitted the compaction: a `-p` run's
  `cost_usd`, the ACP budget gate, and the REPL's `/cost`. Every attempt that
  came back with billed usage is now booked as it is spent, including an
  attempt the provider refused for size, one that answered with nothing, one
  the user cancelled, and the smaller request that replaced a refusal; the
  entry names the model that actually answered, not the summarizer that was
  asked when a fallback took over. A `-p` run's stream-json `usage` total
  carries the summary's tokens for the same reason its money does. A
  subagent's compaction books on the run's own seat, so the light ceiling sees
  it too.

- **A summary puts the turns it replaces on the bill too.** A successful
  compaction keeps the boundary and the retained suffix and drops every
  assistant message above them; the usage those turns recorded was paid for
  when they were admitted, and a transcript re-costed after the swap no longer
  holds it. The manager now reports each replaced message that billed
  something, and every surface that costs the conversation from its messages
  adds it: a `-p` run's `cost_usd` and stream-json `usage` (which is what makes
  a resumed run count what the earlier one spent on a turn the summary
  removed), the ACP budget gate, and a beetle member's tally — which now also
  books the member's own summary requests, closing the gap the entry above
  described. A host that books every `turn_end` as it happens (the REPL, a
  subagent) is not given the new callback, so nothing is counted twice.

- **A multi-block result keeps every block's full text on disk.** When one cut
  spilled more than one text block of the same result, each block was written
  to a file named from the call id, and the blocks share that id, so each
  write replaced the one before: every preview's pointer but the last named
  bytes it did not hold. The writer now suffixes `-part-N`, counted by
  occurrence among text blocks
  (image and other blocks do not count), and a single-block result keeps the
  name it always had. `SpillRequest.part` carries the number.

- **A subagent's or band member's cut output stays recoverable.** Neither a
  subagent nor a beetle member has a session file to fall back on, and neither
  passed a spill writer, so a preview they produced named nothing and the full
  text was gone. Both now write through the tools' own spiller under the cwd
  their inherited tools were built for — the parent's root, not a workflow
  worktree that root's Read may not open — and the same writer serves the tool
  pipeline's own cuts. With no session id on either run, the files land under
  `unassigned` and age out with the rest.

- **BashOutput and KillBash say which ids exist.** An unknown id answered
  `Unknown shell id: X` or `not found or not running`, which left the caller to
  re-read the transcript or guess. A miss now lists up to eight known ids with
  their state, and says how many earlier ones it left out. KillBash separates
  an id that never existed from a shell that already ended — naming its exit
  code, or saying it was already killed, and pointing at BashOutput — from a
  kill the OS did not confirm, where it asks for a poll instead of claiming the
  shell was not found. BashOutput also stops calling a finished shell's empty
  log `(no output yet)`: a running shell says `(no output yet)`, an ended one
  says `(no output)`, and a log holding only the manager's own exit-code
  marker counts as empty because the status line already carries the code.

- **A search that could not see the whole tree says so.** Glob's `No files
  matched.` read as a fact about the tree even though `.gitignore` and the
  built-in skip list had already filtered it. An empty answer now names the
  pattern and the root, says both filters ran, and points at `**/` and at Read
  or LS for a path already known. Glob and Grep both report the walk's own
  file cap when they hit it, and Grep counts the files it skipped for size
  (over 1 MB) and for being binary, beside the unreadable files and directories
  it already named.

- **An escaped command is read as the shell runs it.** The classifier read a
  command line as written, so a POSIX backslash left the program `r\m` and the
  target `\/` — names no shell runs — and CMD's caret did the same to `de^l /s
  /q` and `r^d /s /q`. The tokenizer now applies POSIX's escape grammar and
  leaves a Windows backslash alone, where it separates path segments; the
  Windows rules read the caret-folded line as a second reading, with a quoted
  caret kept literal. `rm -r` also recognizes a Windows drive root, a profile
  directory, the installation directories, a UNC share root, and `.GIT` by the
  case-insensitive name a Windows filesystem gives it.

- **A deny or ask rule sees the command the shell would run.** Quoting,
  backslash escapes and runs of whitespace were invisible to the matcher — `git
  pu"sh" origin main` did not match `git push *` — and a command substitution
  inside an allowed command inherited the allow. Deny and ask now match the line
  as written and normalized, and recurse into nested scripts; allow still has to
  match the whole line, and refuses a line whose substitution it cannot read.

- **A file rule reaches the shell's other readers and writers.** A `Read(...)`
  deny covered the Read tool but not `grep`, `rg`, `sed`, `awk`, `dd if=`, `mv`
  or `tar`, which open the same path from Bash. Their path operands are now
  checked too.

- **A sign-in that cannot reach the session's model says so.** `/login chatgpt`
  (or `gemini`, or the bare Claude form) on a session still on the default
  anthropic model printed the success line, and the next prompt still failed on
  a key that sign-in could never supply — a success followed by a failure reads
  as the sign-in not working. The command now adds one line naming the model
  still in force and the `/model` switch that reaches the signed-in wire. It
  does not switch by itself: a login should not change a setting nobody asked
  it to.

- **A screen taller than the terminal is clipped, not squeezed.** When a
  dialog, the suggestion list or a long draft pushed the live screen past the
  window's height, the last box shrank and drew its rows from overlapping
  offsets — text overprinted itself and the prompt's border was drawn through
  the advice under it. The screen now keeps its height and the frame drops
  whole rows off the top.

- **The slash-command list reads as a table.** Each suggestion was one wrapped
  sentence, so a long description ran to a second row and pushed the next
  command out of alignment. A suggestion is now one row: the name in a column
  of its own, the description aligned beside it and cut with `…` at the
  terminal's edge. Under about 60 columns the descriptions give way and the
  list is names alone.

- **The YOLO phrase field looks like a field.** The confirmation dialog asked
  for the exact sentence but drew the typed text with no marker and no caret,
  so the row read as another line of the list and nothing said the keys had
  somewhere to go. It now carries the prompt's `>` and block caret.

## 0.1.0.3 (Alpha) — 2026-10-29

A drop-in replacement for 0.1.0.2, with fixes to permission matching, the
Anthropic tool-call parser, `-p` output, and the `.git` write guard.

### Changed

- **The PowerShell wrapper follows the last statement.** It no longer sets
  `$ErrorActionPreference = 'Stop'`, which ended the script on the first native
  program that wrote to stderr under `2>&1` (Windows PowerShell 5.1) and so
  skipped everything after it. A cmdlet error no longer ends the script. The
  exit code is the one of the last statement, as in a shell: a failed native
  program returns its own code, and a later success exits 0 instead of
  inheriting an earlier `$LASTEXITCODE`.
- **A broken settings tier is skipped.** Each tier is checked on its own before
  the merge. A project or local file with one bad value used to make the whole
  merge fail and fall back to defaults, which dropped the user's and the
  policy's `sandbox`, `networkAccess` and `permissionMode`. Now only the bad
  tier is skipped, and the diagnostic names the file and the keys.
- **Permission rules reach further.** A `Read(...)` deny or ask rule also
  covers Grep, Glob, LS, Digest and the Inspect tools, and the deny and ask
  rules of Edit, Write and NotebookEdit cover each other. Allow rules are not
  widened. A `Bash(...)` rule is matched against each command of a chain: a
  deny or ask rule fires when any command matches, and an allow rule holds
  only when every command matches.

### Fixed

- **Tool calls on the Anthropic wire parse.** The empty `input: {}` that the
  API sends in a tool call's start event was joined to the argument fragments,
  giving `{}{"path":"a.ts"}`. An empty placeholder is now skipped. Chat
  Completions tool calls that arrive without an `index`, or with a new id on a
  reused slot, are no longer merged, and a name that arrives late is kept. The
  Responses wire reports an `error` event instead of "ended without a terminal
  event".
- **`-p` text mode prints the final answer after a tool call.** The text of an
  earlier turn was never reset, so only its first sentence, or a slice of the
  answer, reached stdout. `-p` also applies the `sandbox` setting now.
- **The `.git` guard resolves 8.3 short names.** A write through `GIT~1` on a
  volume with short names reached `.git/hooks`.
- **Edit and Write refuse non-UTF-8 files.** A GBK, Latin-1 or UTF-16 file was
  rewritten with U+FFFD in place of the bytes that did not decode.
- **A rule with `?` or `**/` matches what it says.** `?` in a Bash rule is a
  literal, and `src/**/*.ts` matches `src/a.ts`.
- **A session file with a torn last line keeps its next entry.** The first
  append after a resume started on the fragment's line and was lost.
- **Reads wait for an earlier write in the same message.** Once an unsafe call
  appeared in a turn, a later read could still start early and see old state.
- **The permission queue and dialog stay with their request.** A second answer
  to the same dialog removed the next request without resolving it, and the
  next dialog opened with the previous one's highlight and feedback text. The
  "tell the model" sentence and the Edit and Write diff now reach the dialog.
- **The Ctrl+O transcript is readable on a terminal.** The frame cap squashed
  every entry to a few lines.
- **A stick that switches controllers does not also press.** A silent DS4 no
  longer closes a healthy Xbox pad, a blank `device` setting no longer pins,
  and a failed first battery read no longer shows "low".
- **MCP stdio servers no longer write onto the screen.** Their stderr is piped
  and discarded. A wrongly shaped approval file is treated as damaged, and
  error text no longer loses short numbers to the secret filter.
- **The beetle ledger is written through a temp file.** A crash in the middle
  of a write no longer empties the lifetime totals.
- Vim `r<CR>` then `.` repeats the split, and Backspace or Delete on an empty
  `/` line behaves as in vim. The caret on an emoji no longer splits the
  surrogate pair.

## 0.1.0.2 (Alpha) — 2026-10-26

A drop-in replacement for 0.1.0.1.

### Added

- **Shift+Enter inserts a newline in the prompt.** The REPL negotiates the
  kitty keyboard protocol, which is what lets the terminal report the shift
  modifier; in legacy mode both keys arrive as a bare carriage return. A
  terminal without the protocol keeps working, but cannot send the key.
- **The thinking level is shown in the status line.** `/think` now badges the
  level it set (`think:high`) beside the model name, in both the idle row and
  a running turn. An unset level shows nothing, because each model's own
  default is not a decision the session made; `off` is.
- **Every answer carries its cache share.** When the provider reports cache
  activity for a turn, the answer is followed by the share served from cache,
  the prompt it was a share of, and the read/write split. A turn with no cache
  activity gets no line.
- **Linux commands run behind a syscall filter.** Bubblewrap loads a cBPF
  program that refuses the io_uring entry points and AF_VSOCK sockets with
  ENOSYS and kills a mismatched ABI. The loopback bridge still works because
  AF_UNIX stays allowed.

### Changed

- **Windows defaults to Windows PowerShell.** Commands run through
  `powershell.exe -Command` with a wrapper that stops on cmdlet errors, forces
  UTF-8 output, and exits with `$LASTEXITCODE`. The search order is
  `LBB_SHELL_PATH` (with `LBB_BASH_PATH` kept as an alias), Windows PowerShell,
  `pwsh.exe`, Git Bash, a PATH `bash`, a Git install found through `git.exe`,
  and finally `cmd.exe`. Windows PowerShell is first because it lives in
  System32 and every container can execute it. The Bash tool's description and
  the system-prompt lines now describe the grammar of the shell in use.
- **Prompt caching reaches further.** Every non-empty cache tier is marked on
  the Anthropic wire, since a mark below the provider's minimum is ignored
  without an error and the estimate has no upside. Tool definitions are sorted
  by name, so a server reconnecting in a new order no longer rewrites the
  prefix. `/cache` and the status line follow the current model's family after
  a switch or fallback. The idle compaction trim waits out a 24-hour cache
  retention instead of assuming the entry expired.

### Fixed

- **Scrolling up no longer duplicates the transcript.** A frame as tall as the
  terminal was treated as fullscreen by ink, which reprinted every sealed row;
  on ConPTY each such frame appended another copy to the scrollback. The frame
  is now capped one row below the viewport and anchored to the bottom, and
  opening and closing the Ctrl+O transcript no longer reprints the sealed rows.
  A permission dialog behind the transcript no longer answers keys.
- **Git Bash is found through `git.exe`.** Git for Windows puts only its `cmd`
  directory on PATH, and the `bash.exe` scan missed the install one level over;
  every command then ran under cmd.exe. cmd.exe commands also keep their quotes
  now, through node's shell mode rather than an argv item escaped as `\"`.

### Internal

- Test coverage is published from its own Ubuntu CI job: the reporter's table
  goes into the job summary and lcov is uploaded. It is not a gate.
- The Windows fixtures read the runner's own paths: PowerShell's cwd is
  compared in the spelling it reports, and the AppContainer timeout test uses
  a cmd builtin sleeper that needs no child process, pipe, file, or socket.

## 0.1.0.1 (Alpha) — 2026-10-24

Adds RPM and AppImage packages for Linux and brings the Kimi K3.1 Pro model
into the direct, Go, and OpenRouter catalogs.

[Release notes](https://github.com/zayokami/labunbun-code/releases/tag/v0.1.0.1-alpha.1)

## 0.1.0 (Alpha) — 2026-10-23

The first public alpha: a terminal coding agent with sandboxed tool
execution, provider migration, and offline binary inspection.

[Release notes](https://github.com/zayokami/labunbun-code/releases/tag/v0.1.0-alpha.1)
