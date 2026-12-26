# Developer design notes

This directory holds the long-form design notes for the labunbun repository. Each document carries notes that moved out of the source comments. The source keeps a short comment with a pointer, `// Long-form design notes: docs/dev/<topic>.md`.

- [Agent Client Protocol](acp.md): the editor-facing server over stdio — the frames it emits, the modes it advertises, the permission round trip, and what `session/load` replays.
- [AI layer](ai-layer.md): the model registry, the prompt cache rules, and the wire adapters in `packages/ai`.
- [Autonomy](autonomy.md): the decision-posture axis — its three levels, why it is separate from permissions, what the prompt says, and how the setting persists.
- [Cell grid](cell-grid.md): the TypedArray double-buffered screen — cells, wide glyphs and clusters, the frame diff, the ANSI encoder, and the screen's lifecycle.
- [ChatGPT subscription](chatgpt-subscription.md): the app-side sign-in for a ChatGPT subscription — the credential store, the two login shapes, and where the app wires them.
- [Checkpoint ledger](checkpoint-ledger.md): the record of what the agent did — the entry one finished tool call leaves, the file snapshots `/rewind` restores from, and the recovery line a resumed session prints.
- [Claude Code documentation](claude-code-docs.md): which Claude Code product behaviours LaBunbun adopted, which it already had, and which were left out on purpose.
- [Claude subscription](claude-subscription.md): the app-side sign-in for a Claude subscription — the credential store, the login flow, and where the app wires them.
- [Command classifier](command-classifier.md): the classifier that reports whether one command line can destroy data, and the permission engine that runs it.
- [Compaction](compaction.md): the summary pass, the cheap preview rung, the hard limit, and what each host reports.
- [Crash consistency](crash-consistency.md): what survives a killed process — the files replaced by a rename, the files appended to, and the writes still made in place.
- [Error handling](error-handling.md): what a failure says and where it says it — the run contract, unreadable sessions and settings, retries and fallbacks, interruption, and dialog feedback.
- [Gemini subscription](gemini-subscription.md): the app-side sign-in for a Gemini subscription — the credential store, the loopback and paste login shapes, and where the app wires them.
- [MCP client](mcp.md): connecting `.mcp.json` and settings servers — tool adaptation, list-change refreshes, the approval gate, and the `/mcp` reads.
- [Memory and style](memory.md): the two memory tiers, the trust gate, the live `#` note, `/memory`, and the output-style files the prompt adds.
- [Migration framework](migration-framework.md): how the framework reads another agent's files and writes them into labunbun.
- [Migration sources](migration-sources.md): what the module for each source knows about the product it reads.
- [Missions](missions.md): what the last run left behind — the close-out note, the shell ledger a resume probes, the subagent orphan notice, the `/tasks` tree, and the exit guard.
- [Native engines](native-engines.md): the IDA, Ghidra, Frida and x64dbg tools — detection without a process, the private-copy lifecycle, the batch bridges, and the sandbox gates.
- [Model profiles](model-profiles.md): the part of the system prompt that changes with the model — family inference, the full and lean variants, the model guidance section, and why the layer is per family rather than per row.
- [Model roles](model-roles.md): the five seats of `settings.roles` — how each resolves fail-soft, the fallback chains, and the budget rule that refuses a request past its ceiling.
- [Out-of-box experience](oobe-design.md): what a brand-new user meets on a machine with no settings file and no credential — the call path from an empty home, what OpenAI's Codex CLI does in the same position, and the first-launch flow this app builds.
- [Output limits](output-limits.md): the bounds on tool output per result and per round, and the capture of a stream that has not finished.
- [Path-scoped rules](path-rules.md): rules that load with a matching file instead of at startup — the `paths:` frontmatter, the glob match, the attachment, and what is left out.
- [Plan mode](plan-mode.md): the permission mode and the interactive cycle — entry and approval, the review dialog, the plan and task snapshots, the board reminders, and the seats each host runs.
- [Prompt guidance](prompt-guidance.md): which parts of Anthropic's prompting docs the base prompt adopts, where each clause lands, and which suggestions were left out on purpose.
- [Repository map](repomap.md): the read-only outline of a checkout — the tree-sitter grammars and tags, PageRank ranking, the token budget, the shared cache, the parser workers, and the tool, prompt section and commands built on it.
- [Sandbox](sandbox.md): the sandbox policy as a value, its three platform back ends, and the network proxy.
- [Session store](session-store.md): the JSONL session tree, its append-only form, branches, and compaction.
- [Split panes](split-pane-design.md): whether two things can be shown at once — the design gate for a watch panel, view screens, and a full-screen workspace over the Static scrollback model.
- [Terminal emulation](terminal-emulation.md): how the TUI adapts to VT100+, VT220, xterm-r6 and classic xterm — capability profiles, output/input filtering, theme projection and limits.
- [Tools](tools.md): the built-in tool set in `packages/tools/src` and the operations layer below it.
- [Interface design](ui-design.md): the layout, copy and restraint rules the terminal UI follows — flat surfaces, one border per interactive surface, one hint line, every word earns its place.
- [Workflows](workflows.md): the script runtime over subagents — the vm sandbox, structured answers, the resume journal, and worktree isolation.
- [YOLO mode](yolo-mode.md): the session-only override that turns off the classifier and approval prompts while keeping the sandbox — its confirmation phrase, its permission-engine order, and the checks that remain.

Every document is in English. Each claim cites its source as `path:line`.

## Development scripts

```bash
bun run scripts/smoke.ts openai/gpt-6.3-astra
bun run packages/coding-agent/scripts/cache-check.ts anthropic/claude-opus-5 6
bun run scripts/gamepad-probe.ts
bun run scripts/gamepad-probe.ts --touch
```

> **WARNING**: The cache script sends real requests. It costs money.

## What CI does not check

Three checks are not in CI:

- The `vim-differential` tests need the `vim` program. They are not part of `bun test`.
- The Emacs citation test and the DeepSeek Harness test skip when they do not find their source.
- `tsconfig.check.json` does not cover `packages/coding-agent/bin/`.
