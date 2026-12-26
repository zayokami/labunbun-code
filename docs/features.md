# Features and runtime

Model providers, sessions, context management, prompt cache, hooks, MCP servers, subagents, skills, plan mode, and task scale.

## Model providers

LaBunbun Code supports these providers:

- Anthropic
- OpenAI, on the Chat Completions wire and on the Responses wire
- Google
- Ollama, on a local daemon and on the Ollama cloud
- Other endpoints on any of the three wires: Chat Completions, Responses, or Anthropic Messages, for example DeepSeek, Kimi (the international and China platforms and the Kimi Code plan), Tencent TokenHub (the Hunyuan `hy` models), Alibaba Cloud Model Studio / Bailian (Qwen), Volcengine Ark (Seed/Doubao), SiliconFlow, Xiaomi MiMo, Meta's Model API, GLM, Mistral, OpenRouter

You add a provider of your own in the user settings file. See [Add a provider](./configuration.md#add-a-provider).

At startup the tool asks each provider that has an API key which models the provider serves. The local Ollama daemon needs no key, and the tool asks it as well. The tool then corrects the model catalog from the answer.

A model that the vendor serves on only one wire is on only that wire. A reseller can serve the same model on the other wire. The tool lists the model on its wire. The tool does not offer the model as a session model. Use `/model` to see the list.

You can use a Claude subscription in place of an Anthropic API key. Run `labunbun login`. The tool opens a browser for the sign-in. Use `/login` inside a session for the same flow. The tool stores the credential in the OS keychain. A machine with no keychain uses a private file under `~/.labunbun` instead, and the tool says so. A subscription outranks the `ANTHROPIC_API_KEY` variable. Use `labunbun logout` or `/logout` to remove the credential.

You can use a ChatGPT subscription for the ChatGPT models. Run `labunbun login chatgpt`. The tool opens a browser for the sign-in. If the local port is not available, the tool shows a device code instead, and you approve it in any browser. Use `/login chatgpt` inside a session for the same flow. The credential follows the same keychain-first rule as the Claude subscription, with the same private-file fallback. Use `labunbun logout chatgpt` or `/logout chatgpt` to remove the credential.

You can use a Gemini subscription for the Gemini models. Run `labunbun login gemini`. The tool opens a browser for the sign-in. If the local port is not available, the tool shows a web page address instead, and you paste the code the page shows. Use `/login gemini` inside a session for the same flow. The credential follows the same keychain-first rule as the Claude subscription, with the same private-file fallback. Use `labunbun logout gemini` or `/logout gemini` to remove the credential.

## Terminal emulation profiles

The interactive TUI adapts to the host terminal's capabilities. It detects `vt100+`, `vt220`, `xterm-r6`, and classic `xterm` from `TERM`, and keeps the modern xterm/kitty behaviour for everything else. Set `LABUNBUN_TERM` or pass `--terminal-type <profile>` (`auto`, `vt100+`, `vt220`, `xterm-r6`, `xterm`) to override detection, and see the resolved profile in `/doctor`.

Legacy profiles disable terminal queries, kitty keyboard negotiation, synchronized output, bracketed paste, and OSC title/notification sequences where unsupported; colour themes are quantized to 8/16/256 colours or stripped, and decorative symbols and borders fall back to ASCII. `xterm-r6` maps the alternate screen to DEC 47; `vt100+` and `vt220` have no alternate screen. See `docs/dev/terminal-emulation.md` for the capability matrix and limits.

## Subscription account safety

Requests on the Claude, ChatGPT, and Gemini subscription wires share conservative account-protection guardrails (`packages/ai/src/subscription-safety.ts`):

- One in-flight request per subscription provider within a process; concurrent turns (subagents, `/beetle` members) queue instead of racing.
- A 429 parks the next request for the server's `Retry-After` (or 30 seconds) and a 529 for 5 seconds, capped at 5 minutes. Other failures such as 401/403 fail fast and do not hold the queue.
- Subscription retries are capped at three attempts with a 2-second base backoff and jitter, and `Retry-After` is honored. A server asking for a wait longer than the 30-second retry ceiling ends the attempt with `rate_limit` instead of retrying early. Non-subscription providers keep the full retry ladder.
- Token refreshes are single-flight with a five-minute expiry window, so concurrent callers cannot race a rotated refresh token. Credentials stay in the OS keychain where available, falling back to a `0600` file; tokens are never logged.

### Subscription compatibility

The three subscription wires also carry the request shapes their first-party clients use, so accounts keep working when provider backends tighten validation:

- **Claude:** subscription requests send the `claude-code-20250219`, `oauth-2025-04-20`, `interleaved-thinking-2025-05-14`, and `prompt-caching-scope-2026-01-05` betas, a `claude-cli/... (external, cli)` User-Agent, `x-app: cli`, `anthropic-dangerous-direct-browser-access: true`, a fresh `x-client-request-id` per call, a stable `x-claude-code-session-id`, and Claude Code's identity sentence as the first system block.
- **ChatGPT:** subscription requests send `originator: codex_cli_rs`, a codex User-Agent, stable `session-id` and `thread-id` headers, `x-client-request-id`, `ChatGPT-Account-ID`, and `X-OpenAI-Fedramp` for FedRAMP accounts. The subscription catalog includes `chatgpt/gpt-6.3-astra`.
- **Gemini:** after sign-in, the first request runs the Code Assist `loadCodeAssist` / `onboardUser` flow (polling the long-running operation), stores the returned Cloud project on the credential, and sends it as `project` on every generation request together with a stable `session_id`. `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_PROJECT_ID` can pin an existing project.

These changes keep the client compatible; they do not hide the client or bypass provider controls, and subscription use remains subject to each provider's terms — use the official API or official client when guaranteed compliance matters.

## Secret redaction

Tool results and every outbound model request pass through a redaction layer (`packages/ai/src/redact.ts`) so a file read, command output, or tool description cannot carry credentials to a cloud provider by accident. Values are replaced with explicit markers such as `[REDACTED: api key]`, `[REDACTED: private key]`, or `[REDACTED]`, preserving surrounding code and document structure:

- PEM private key blocks (including a truncated block at end of output).
- Well-known provider and package tokens (`sk-…`, GitHub `ghp_`/`github_pat_`, GitLab `glpat-`, AWS `AKIA`/`ASIA`, Google `AIza`, Slack `xox…`, Stripe `sk_live_`/`rk_live_`, JWTs, npm/PyPI tokens).
- URL userinfo passwords and credential-bearing query parameters.
- `Authorization` and `Cookie` headers, standalone bearer tokens.
- Dotenv/shell `KEY=VALUE` assignments, quoted JSON/JS/YAML assignments, and CLI flags such as `--password`/`--token` for credential-shaped keys. Placeholder values (`$VAR`, `${VAR}`, `<...>`, `***`, empty) are left alone.
- Sensitive string fields and schema `default`/`const`/`example`/`enum` values in tool definitions.

Tool results are redacted before they enter the transcript (`packages/agent/src/pipeline.ts`), including results replaced by an `afterToolCall` hook. `dispatchStreamFn` redacts the full outbound context again before any provider adapter sees it, so user text, resumed sessions, or hook output cannot bypass the first pass. Redaction is idempotent and linear on long repeated output.

Redaction is an outbound-data-loss guard, not a filesystem permission: confined shell commands still cannot read default secret stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`), and `permissions.denyRead` tightens that list. The Read tool can still read a `.env` file when the user asks, but credential values are stripped before the model sees them.

## Session files

LaBunbun Code stores each session as a JSONL file. The files are in `~/.labunbun/projects/`. The tool appends to a file. It never rewrites one. The tool can reopen a session after a crash.

## Context window

The tool summarizes the conversation when the context window fills. The summary replaces the oldest messages. The tool adds the files from the recent turns again.

The tool first makes old tool results smaller. It replaces each old tool result with a short preview. This step makes no model call. The full text stays in the session file. The tool calls the model for a summary only if the first step did not free enough space.

With a spill writer, the tool writes the full text to disk first. The first line of the preview is `[full output: N chars → path]`. The session file still holds the original record.

The tool also runs the first step after one hour with no activity. The provider's cache is cold at that moment, so a smaller context costs nothing extra.

Set `trimOldToolResults: false` to skip the first step; that key does not stop the summary pass. Set `compaction.enabled: false` to stop both automatic passes. Use `/trim` to run the first step on request. Use `/context` to see what the window contains. The indicator counts the system prompt and the tool schemas.

`/context` shows `Auto-compact` (`on`, `off (settings)`, or `paused after repeated failures`), `Hard limit`, and `Fixed (system + tools)`. The last row warns when the fixed part alone is over the hard limit.

The `compaction` settings change this behavior. Set `compaction.model` to choose the model that writes the summaries. Set `compaction.thresholdPercent` to compact at a percent of the window. Set `compaction.reserveTokens` to change the space that the trigger line keeps free. Set `compaction.enabled` to `false` to stop the automatic passes. The manual commands still work. `/autocompact` changes this setting from the prompt.

## Prompt cache

A provider bills a prompt in two parts. The first part comes from the cache. The second part the provider reads again. The cache uses the start of the prompt as its key. Only an exact match is a hit.

Use `/cache` to see the hit rate. The report also shows the ceiling for the conversation. The report also shows each rewrite of the start of the prompt that nobody declared. A rewrite is a defect.

LaBunbun Code sends explicit breakpoints to Anthropic. The tool sets a breakpoint on the last tool definition. The tool sets a breakpoint on the system prompt. The tool sets a breakpoint on the end of the previous turn. The tool sets a breakpoint on the end of the current turn. The tool sends a breakpoint only if the text before it is longer than the minimum for that model. The minimum is 512 tokens on Opus. The minimum is 1024 tokens on Sonnet. The minimum is 4096 tokens on Haiku 4.5.

OpenAI-compatible endpoints cache automatically. They accept no breakpoints.

```json
{ "cache": { "ttl": "auto", "promptCacheKey": "auto" } }
```

The value `auto` for `ttl` asks for the 1-hour lifetime. If the provider refuses it, the tool tries 5 minutes. If the provider refuses that, the tool sends no lifetime. Each failure costs one request. Each failure costs one request per process. `/cache` names each downgrade.

Only the user tier can set `cache`.

## Hooks

A hook is a command that the tool runs at a known time. The tool reads the hook list at startup.

```json
{ "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "./check.sh", "timeout": 10000 }] }] } }
```

The hook events are:

- `PreToolUse`
- `PostToolUse`
- `UserPromptSubmit`
- `SessionStart`
- `SessionEnd`
- `Stop`
- `PreCompact`
- `PostCompact`
- `Notification`

`PreCompact` may veto a pass, including one that a provider refusal forced; a veto then ends the run. `PostCompact` runs after a pass in the REPL, `-p`, and ACP sessions. A compact pass waits for its listeners.

The maximum timeout is 600000 ms.

## MCP servers

LaBunbun Code reads MCP servers from `.mcp.json` and `~/.labunbun/.mcp.json`. It supports the stdio transport and the StreamableHTTP transport. Each tool name starts with `mcp__`, then the server name, then the tool name. Use `/mcp approve <name>` to approve a server in the project file.

The client listens for the list change notifications of a server. When the tool list changes, the session uses the new tools with no restart. Use `/mcp prompts <server>` to show the prompts of a server, and `/mcp prompt <server> <name> [key=value ...]` to render one. Use `/mcp resources <server>` to show its resources, and `/mcp resource <server> <uri>` to read one. The prompt and resource screens are for reading only. They never enter the conversation.

## Subagents

The `Task` tool starts a subagent. The tool keeps the conversation of a finished subagent in memory. Use `SendMessage` to continue it. Use `TaskStop` to stop it. Use `/subagents` to see the state and the age of each subagent. Use `/subagents stop <id>` to cancel one. Use `/subagents retry <id>` to run a failed one again. Use `/subagents log <id>` to read the conversation of one. Without an id, each verb shows a picker.

Pass `isolation: "worktree"` to run a subagent in its own detached git worktree seeded with your uncommitted tracked and untracked (non-ignored) files. Its built-in tools run there, not in your checkout; a changed worktree is kept and its path reported, while an untouched one is cleaned up. Workflow `agent()` calls accept the same option.

Subagents use the permission dialog of the session. The dialog shows the subagent name. The `/subagents` command shows the subagent as `waiting` while the question is open. The `/tasks` command shows the session, its subagents, and its background shells as one tree.

Put an agent definition in `~/.labunbun/agents/` or in `<project>/.labunbun/agents/`. The file name ends in `.md`. The file has a frontmatter block. The frontmatter key `name` gives the agent type. The frontmatter key `description` gives the text that the model reads. The frontmatter key `tools` gives a list of tool names. The frontmatter key `model` gives the model. The frontmatter key `maxTurns` gives a limit. The rest of the file is the system prompt of the subagent.

The prompt of a subagent holds the environment, the project memory, and the list of skills. It is not a copy of the main prompt. The subagent does not get the output style or the language line, because its output is a report to the parent session.

## Skills

A skill is a directory that contains a `SKILL.md` file. The tool adds a command for each skill. The command name is `/skill-<name>`.

Put a skill in `~/.labunbun/skills/` or in `<project>/.labunbun/skills/`.

The release binaries also carry the built-in skills, so a one-file install has them without a checkout. The tool writes them to `~/.labunbun/bundled-skills/<version>/` on first use and reads them from there. A skill with the same name in your directory or in the project replaces the built-in one.

## Plan mode

Plan mode reads the code first. Plan mode does not change files. The tool then shows you a plan for review.

The plan dialog has three answers: approve the plan, keep planning, or send feedback to the planner. Feedback goes back to the model, and the model can submit a revised plan.

An approved plan is saved in the session. Run `/plan` to read it again: the state, the steps, and the full text.

The plan can carry ordered steps. When you approve the plan, each step becomes a pending task on the task board. A step with the subject of an unfinished task is not added again. The tool tells the model how many tasks it made.

The task board is saved in the session file. It survives a restart, a resume, and a compaction. Run `/todo` to show every task with its status, owner, blockers, and description.

The tool reminds the model about the task board: once at startup, after 10 turns without a board change, and after 10 turns in plan mode. A run that used the board and ends with a task in progress gets one reminder, and a session gets at most three. Set `LBB_TASK_REMINDER=off` to turn these reminders off.

Plan mode is interactive. A headless run and an editor session have no plan tools and no review dialog. An editor session can select the `plan` permission mode, which only refuses changes.

The tool restores the two axes that were in force before you entered plan mode.

## Task scale

The tool reads the size of each request before the model does. The read is deterministic: cue words, length, and file paths in the user's own text. There is no extra model call.

The read has three sizes. A `trivial` request names a small cue, such as `just`, `typo`, `只改`, or `简单`. It gets a short instruction: make the smallest edit, run the one check that covers it, and add no tests, docs, or defensive handling. A `complex` request names broad scope, such as `all`, `refactor`, `所有`, or `重构`, or names three files or more. It gets a short plan before the first edit and a stop when the relevant checks pass. Every other request is `standard`.

A `standard` request gets no extra text. The base prompt already covers it, and a block on every turn is the prompt bloat this feature exists to prevent.

A question is read as `answer` when it carries no change verb, or when it asks for advice. The model answers it and does not edit files or run builds for it. "Should I refactor this?" and "怎么修复这个 bug" ask what to do, so they are answers. A real request stays a change: "can you fix the flaky test?" and "能不能帮我修复一下？". A later imperative sentence also makes the message a change: "why does it fail? fix it."

The same read sets the thinking effort. A trivial change runs at `low`, and a broad change runs at `high`. A standard request, a question, and every tier above `high` keep the model's own default. A level you set with `/think` or `thinkingLevel` always wins.

The instruction travels with the stored user message, so the prompt cache prefix stays stable across turns. The transcript, the `/resume` preview, and the Markdown export remove it, so you never see it.

Set `LBB_TASK_SCALE=off` to turn the read off. See `docs/dev/task-scale.md`.
