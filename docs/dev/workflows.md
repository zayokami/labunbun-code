# Workflows

A workflow is a JavaScript script that orchestrates subagents. The `Workflow` tool runs the script in a sandbox and gives it one way to reach the fleet: `agent()`, which is the same nested `AgentSession` a `Task` call spawns. The difference is who owns the control flow. In a `Task` fan-out the model decides the next call while answering; in a workflow the script decides, so a loop, a fan-out, or a staged pipeline happens the same way on every run.

The runtime is `packages/coding-agent/src/workflow-*.ts`. Saved definitions are user-tier (`~/.labunbun/workflows`) and project-tier (`.labunbun/workflows`, behind the `workflows` trust kind). The built-in `workflow` skill teaches the script API to the model.

## Why the script sits in a sandbox

`workflow-script.ts` evaluates the body in a fresh `node:vm` context with no `process`, `require`, `fetch` or filesystem. `node:vm` alone is not a boundary: a host object or promise reachable from guest code exposes the host realm's `Function` constructor (`x.constructor.constructor`). The runner therefore uses a null-prototype sandbox with string code generation disabled and a JSON-only bridge of synchronous, frozen, prototype-free host callbacks that return only primitives; guest wrappers create `agent()` promises in the guest realm, serialize requests/results as JSON, and rebuild errors as guest errors. Meta is evaluated in the same null-prototype context. This keeps the pattern of forced `Date`/`Math.random` failures and reproducibility as a correctness boundary while also closing the host-constructor escape.

A workflow's value is that its calls are reproducible: the same script and args must produce the same sequence of agent calls. Two globals would break that, so both throw:

- `Date.now()` and `new Date()` — a timestamp in a prompt changes the call, and resume could never match it. Timestamps travel through `args`.
- `Math.random()` — the same reason. Variation belongs in an index or a prompt.

`console` is shadowed to `log()`, so a stray `console.log` becomes a progress line instead of writing somewhere nobody reads. `Object.create(Math)` keeps every other `Math` method while replacing only `random`.

The script is wrapped in an async IIFE; the meta statement is blanked with spaces (newlines preserved) before evaluation, so line numbers in a stack trace still point at the saved file. Only `export const meta` is allowed as an export; any other `export` is rejected before anything runs. Both the meta search and the export guard run on a copy with comments and string/template literals blanked, so a mention of either in prose is not mistaken for a declaration.

The runner never waits forever on a script that does not settle: the script's promise is raced with the abort signal, so a canceled run ends even when the script is parked on a promise nothing will resolve. The script itself cannot be unwound, but every `agent()` call it makes afterwards refuses on the aborted signal.

## Hooks

`agent(prompt, opts)` resolves, never rejects. A failed call becomes `null`, which is the documented contract (`.filter(Boolean)`). `parallel()` and `pipeline()` apply the same rule per item, and report the failure as a progress line — the harness² lesson that a missing result must never be mistaken for a successful one.

The concurrency limit is one adaptive `WorkflowGate` for the whole run, held around the `agent()` call itself rather than around a stage. Nested `parallel()` calls therefore share the gate, and a stage waiting on nested work holds no permit, so it cannot deadlock. The gate starts at one permit and grows by one after a limit's worth of successful calls, capped by `min(16, cpus - 2)` (or the call's `concurrency` ceiling); a throttling failure (429, rate limit, quota, resource exhausted, overloaded) halves the limit once per burst, and later successes ramp it back up. `MAX_WORKFLOW_AGENTS` (1000) and `MAX_WORKFLOW_ITEMS` (4096) are runaway backstops. Passing more items than the limit is an error, not a silent truncation.

`budget` exists for script compatibility but is not wired to a token pool: `total` is `null`, `remaining()` is `Infinity`. A script guarding on `budget.total` therefore runs to its agent cap, which is what the tool description says.

## Structured output

`agent(prompt, {schema})` returns a validated object instead of text. The subagent layer appends an instruction to its system prompt and, where the wire has the field, sends the schema natively (`output-schema.ts`, shared with `-p --output-schema`). After the run, `parseJsonCandidates` collects every distinct JSON value the answer holds — a fenced block, the whole text, or each opener's outermost balanced `{`/`[` span — and `readStructured` accepts a value only when exactly one candidate validates. An answer carrying two schema-matching values (an example and the real answer) is reported as ambiguous and gets the retry, instead of silently taking whichever came first. `validateWorkflowSchema` checks the keywords a workflow author reaches for: `type`, `properties`, `required`, `items`, `enum`, `const`, string and number bounds, `additionalProperties`, and `allOf`/`anyOf`/`oneOf`. Unknown keywords are treated as satisfied, so a schema written for a stricter validator still works.

The wire list is only wires that actually forward the schema. `openai-responses` carries `text.format`; the ChatGPT subscription adapter rebuilds that request field by field and has no `text`, so it is absent — a workflow call there still gets the prompt instruction and the post-run parse, but not a wire-level guarantee, and `-p --output-schema` refuses up front instead of returning free-form text under a structured flag.

One failure gets one retry with the validator's complaints in the prompt. A second failure is reported, not retried again: the caller decides how much one answer is worth. The retry is a new prompt on the same subagent session, so the model keeps the context that produced the answer it is fixing. A retry only happens after a run that ended `completed`: a session stopped by max-turns, by the budget gate, or by `/subagents stop` has already been told it will not answer again, and asking once more would revive a stopped run and spend after the stop. It also asks the light seat's budget gate first — the retry is another request on that seat, and one already over its ceiling must not pay for it.

## Resume

Every run gets a directory under `~/.labunbun/workflows/runs/<runId>/`:

- `run.json` — name, script hash, args hash, timestamps, status, agent counts.
- `script.js` — the script exactly as it ran. A resume with an edited script writes `script.resume.js` beside it rather than overwriting the record.
- `args.json` — the args value, when one was passed.
- `journal.jsonl` — one line per agent call, appended as it completes.
- `log.txt` — the progress lines, for post-mortem reading.
- `worktrees/` — one checkout per isolated call.

The cache key is a SHA-256 of the call's inputs (prompt, schema, model, effort, agent type, isolation) plus an occurrence index (`hash#0`, `hash#1`). Labels and phases are display-only and stay out of the hash, so renaming a stage does not invalidate it. The occurrence index is assigned for every call — including failed ones — so a loop's second identical question is a distinct draw and the replay sequence matches the original run. Only `status: "ok"` entries are reused; a failed call consumes its slot and runs again. Reordering a script changes the first call's inputs only where they actually changed, and everything after the first miss runs live.

On resume the occurrence counters start at zero for every call hash, not after the journal's last occurrence: the script is replayed from its first line, so the k-th identical call must claim `#k` again and meet the entry it wrote last time. Seeding the counter from the journal would turn every replay into a cache miss.

A result too large to store (over 4 MB of JSON) is journaled as an error saying so, so resume re-runs that call instead of replaying part of it. This is the same rule as the item cap: fail loudly, never hand back a silent truncation.

A crash can leave the final journal line half-written. `open` repairs the file before replaying: a complete record missing only its newline keeps its entry, and a torn one is cut — the same entry `readJournal` was already skipping. Without the cut, the next append would fuse onto the fragment and the two records would be unreadable to every later open.

A resume with different `args` records them in `args.resume.json`, beside the original `args.json`, and logs that it did. The original file stays the record of the original invocation, and a later resume with no args still replays it — the same rule `script.resume.js` follows.

`resume_from` with no script or name reuses the saved `script.js` and `args.json`. The id is checked as a single directory name before it is joined to the runs root, so a `../` cannot point the journal somewhere else. A new run is created for every call without `resume_from`; there is no automatic "continue the last run", because a resumed workflow is a deliberate act.

## Worktree isolation

`isolation: "worktree"` creates a detached worktree at HEAD for that call, runs the subagent with `cwd` set to it, then checks `git status --porcelain --ignored=traditional` and `rev-parse HEAD`:

- unchanged → `git worktree remove --force`, the directory goes away;
- changed, or any git failure → the worktree is kept and its path reported in the tool result and the journal.

Before the agent starts, the main checkout's uncommitted state is copied in: modified tracked files, staged changes, deletions, and untracked non-ignored files are written into the worktree and committed as a detached baseline, so the agent works on what the user actually has open while an untouched worktree still reads as clean for cleanup. Gitignored files (dependencies, local build output) are not copied; if `.gitmodules` exists, `git submodule update --init --recursive` runs and a failure is logged as a warning rather than failing the call.

The subagent's tools must run in the worktree, not the parent checkout. Both hosts build a workspace-scoped tool table on demand (`toolsForCwd`) and pass it to `createSubagentTools`; Read/Edit/Write/Bash/Glob/Grep/LS and the inspection tools are bound to the worktree root, share the parent's read state and spill root, and the permission/sandbox policies use that root. `Task` accepts the same `isolation: "worktree"` option: it creates a checkout under `~/.labunbun/worktrees/task-<id>`, carries it across `SendMessage` continuations, and removes it on registry eviction only when unchanged (changed ones are kept and reported).

Ignored files count as changed. An agent asked to produce a build output, a log or a local config writes exactly the files git ignores, and a plain status call would have called that worktree untouched and deleted them. `traditional` mode collapses an ignored directory to one line, so a dependency install costs a line rather than a walk; a git too old for the flag falls back to the plain check.

Kept worktrees are the one cleanup decision that can destroy work, so the rule is fail-closed. This also means a script that isolates a read-only agent pays a checkout per call with nothing to show for it; the tool description and the skill both say to use it only for parallel mutation.

Each call prefers `worktrees/agent-<n>`. When that name is taken — a kept worktree from an earlier run, or a registration git still holds — `createWorkflowWorktree` tries `agent-<n>-2`, `-3`, … up to 100 rather than failing the call. The directory name is a slot, not the record; the journal entry names the directory that actually ran. Nothing is deleted to make room.

## Trust and discovery

Workflow scripts are executable, so the project tier sits behind the same one-time trust decision as project agents, skills, memory files and output styles. `DefinitionKind` gains `"workflows"`; `/agents approve` records it and reloads the trusted definitions into the live list the tool reads, so a project workflow runs in the session that approved it. Before approval the withheld tier is enumerated from file names alone — it never reads or evaluates a project file, because evaluating `meta` means `vm.runInContext` on a repository's code and `node:vm` is not a security boundary. A file that turns out to be invalid after approval is reported as a note and does not count as loaded. The tool description's catalogue is frozen at mount, like every other prompt list — the next start lists it there, while `/agents` lists it immediately. A `-p` run has no dialog and withholds the project tier, saying so on stderr.

Definition loading details:

- Direct children only, `.js` files; `references/` subdirectories are data, not definitions.
- The file name is the workflow name; `meta.name`, when present, must match it. Names follow the Agent Skills rule (`[a-z0-9-]`, ≤64) because they appear in the tool description. The stem is checked before the file is read: a name that can never be valid is reported without evaluating its `meta`, so the set of files a loaded tier evaluates matches the set the withheld tier offers.
- A missing meta is allowed (the file name and an empty description still work); an invalid meta, a second export, or an over-long description is a startup note, not a silent skip.
- The user tier always loads; a project definition overrides a user definition of the same name, matching skills.

## Testing

- `workflow-schema.test.ts` — the JSON Schema subset, extraction from fenced/prose answers, root shape rules.
- `workflow-script.test.ts` — meta parsing, the sandbox globals, agent/parallel/pipeline semantics, limits, abort.
- `workflow-journal.test.ts` — keys and occurrence indices, append/replay, size cap, resume script handling.
- `workflow-runner.test.ts` — journal wiring, caching, structured failures, worktree creation and cleanup, abort/failure statuses.
- `workflow-definitions.test.ts` — tier precedence, name validation, notes, catalogue.
- `workflow-tool.test.ts` — input resolution, saved names, result formatting, resume, unknown-definition errors.
- `subagent-structured.test.ts` — the spawn extension: model/cwd/schema overrides, parse, retry.

The faux provider drives the subagent tests the same way `subagent-model-seat.test.ts` does; no network is involved.

## Lineage

The journal, occurrence-keyed cache and fail-closed worktree cleanup adapt ideas from the harness² experiment in the `harness2-main` checkout: a content-addressed call cache, explicit completion markers instead of assuming an output file means success, ledger accounting that refuses duplicate work, and validation feedback rather than silent acceptance. The differences are deliberate: labunbun's journal is one JSONL file appended per call (not a database), schema checking is a small keyword subset (not a general validator), and the script API keeps the shape Claude Code's Workflow tool uses so a script written for one is close to portable to the other.
