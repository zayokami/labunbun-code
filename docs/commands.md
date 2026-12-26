# Commands and keyboard

Command line options, slash commands, keyboard shortcuts, headless output, editor sessions, and running from source.

## Command line options

| Option | Purpose |
|--------|---------|
| `-p`, `--print` | Run one prompt, then print the result. |
| `--model <provider/id>` | Use this model for the run. |
| `--permission-mode <mode>` | Set the permission mode. The values are `ask`, `plan`, `agent`. |
| `--sandbox <mode>` | Set the sandbox. The values are `read-only`, `workspace-write`, `danger-full-access`. |
| `--network <policy>` | Set the network access. The values are `restricted`, `enabled`. The flag sets the access only. The domain rules stay in settings. |
| `--autonomy <level>` | Set how much the agent decides on its own. The values are `guided`, `balanced`, `autonomous`. This does not change any permission, sandbox or deny rule. |
| `--max-turns <n>` | Stop after this many turns. This option works in headless mode only. |
| `--no-session` | Do not store the session. This option works in headless mode only. It does not work with `--resume` or `-c`. |
| `--resume <id>` | Open this session in the terminal. A headless run continues the session with the prompt of the run. |
| `-c`, `--continue` | Open the last session in this directory. A headless run continues it with the prompt of the run. |
| `--output-format <format>` | Set the output format. The values are `text`, `json`, `stream-json`. |
| `--output-schema <file>` | Make the final answer follow this JSON Schema. The value is a path to a JSON object. This option works in headless mode only. The run stops with an error when the model's wire cannot send a schema. |
| `-o`, `--output-last-message <file>` | Also write the final answer to this file. This option works in headless mode only. The tool writes the file before it prints the result. |
| `--settings <json>` | Merge this settings object over the settings files for one run. The value is JSON. A value that is not valid JSON stops the run. |
| `--gamepad` | Use the controller for this run. The tool does not write a setting. |
| `--no-gamepad` | Do not use the controller for this run. |
| `--terminal-type <profile>` | Terminal emulation profile for the interactive TUI: `auto`, `vt100+`, `vt220`, `xterm-r6`, `xterm`. Overrides `LABUNBUN_TERM` and `TERM`. |
| `--acp` | Serve the Agent Client Protocol on stdio. Use this option for an editor. It is the same as the `acp` subcommand. |
| `--help`, `-h` | Show the options. |
| `--version`, `-v` | Show the version. |

Every option takes the next argument. The tool does not accept `--option=value`.

The tool stops with an error when `--acp` shares a command line with `-p`, `--resume`, `-c`, `--no-session`, `--output-format`, `--output-schema`, `--output-last-message`, or a gamepad option.

The default model is `openai/gpt-6.3-astra`. The number of turns has no limit by default.

The `json` output format has a `cost_usd` field.

## Slash commands

Use these commands in the terminal. Type `?` for the full key list overlay, or `/help` for the grouped command card.

| Command | Purpose |
|---------|---------|
| `/status` | Show the model, the context use, the cost, and the settings. |
| `/model [provider/id]` | Show the model, or change it: lists the current API provider's models from its live `/models` listing when discovery is on (type to filter). Use `/model provider/id` to switch providers explicitly. |
| `/login [claude\|chatgpt\|gemini\|<code#state>]` | Sign in to a subscription. The tool opens a browser. A pasted code completes the Claude or Gemini sign-in. |
| `/logout [claude\|chatgpt\|gemini]` | Sign out of a subscription. |
| `/mode [mode]` | Show the permission mode, or change it. |
| `/autonomy [level]` | Show how much the agent decides on its own, or change it. The values are `guided`, `balanced`, `autonomous`. |
| `/permissions` | Show the permission mode and the rules. |
| `/yolo [on\|off]` | Turn off the permission gates for this session. A typed phrase confirms it. |
| `/plan` | Show the plan recorded in this session: its state, its steps, and the full text. |
| `/doctor` | Check the environment, the settings, and the provider. |
| `/cost` | Show the cost of this session, then of this project. |
| `/context` | Show what the context window contains. |
| `/map [path] [--tokens N]` | Show the ranked repository map. |
| `/map-refresh [path] [--tokens N]` | Rebuild the repository map from disk. |
| `/cache` | Show the prompt cache hit rate and its ceiling. |
| `/compact [focus]` | Summarize the conversation. Warns when the compacted context is still at or over the hard limit, and points at `/trim`. |
| `/trim` | Replace old tool results with short previews. |
| `/autocompact [on\|off\|<percent>]` | Show or change the automatic compaction passes and their trigger line. |
| `/checkpoint` | Show the tool ledger: the last call, the files that it touched, the tasks, and the context use. |
| `/rewind [number]` | Restore a file from a checkpoint. The tool lists the last 10 checkpoints. |
| `/fork <id>` | Start a new session from an entry. Use `/tree` to find the id. |
| `/tree` | Show the branches of the session. |
| `/rename [<title>\|--clear]` | Give this session a name, or remove the name. The name shows in the terminal title and in `/resume`. |
| `/resume` | Open an earlier session in this directory. |
| `/export [path]` | Export the session to a Markdown file. |
| `/agents [approve]` | List the agent definitions, then load the ones of this project. |
| `/subagents [stop\|retry\|log] [id]` | List the subagents of this session, with their state and age. Stop one, retry a failed one, or read the log of one. |
| `/ps` | List the background shells. Show what one has printed. |
| `/stop [id]` | Stop a background shell. This includes a shell that a previous run left running. |
| `/tasks` | Show the task tree. The tree shows this session, its subagents, and its background shells. |
| `/todo` | Show the full task board: every task, its status, owner, blockers, and description. |
| `/mcp [approve <name>\|prompts <server>\|prompt <server> <name>\|resources <server>\|resource <server> <uri>]` | List the MCP servers, approve one, or read a prompt or a resource. |
| `/activity [7d\|30d\|all]` | Show the days that you used this, and the current streak. |
| `/memory [rules\|project\|status\|reload]` | Open your memory files in your editor; `status` prints loaded files, budget, scoped rules and quick notes; `reload` re-reads memory and path rules into the live session. Without an editor, print their paths. |
| `/config` | Set up providers, API keys, custom endpoints, and model discovery. |
| `/think [level]` | Set how hard the model thinks. The values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `/tokens [k\|mtok]` | Show or change the unit of the token counts. The value `mtok` writes counts of one million and above as `849.9 MTok`. Without an argument, the command toggles the unit. |
| `/theme [name\|auto]` | Show the themes, or change the theme. |
| `/snow [on\|off]` | Toggle the holiday snowfall band for any theme and save the choice. |
| `/vim [on\|off]` | Turn vim editing on or off. |
| `/emacs [on\|off]` | Turn Emacs editing on or off. |
| `/gamepad [...]` | Set the controller. See [Controllers](./gamepad-and-editors.md#controllers). |
| `/swarm [...]` | Run the agent cluster. See [Swarm](./swarm.md). `swarm it` in the prompt starts it with the current task. |
| `/yoshi [...]` | Import from another agent tool. See [Import with yoshi](./yoshi.md). |
| `/init` | Make a `LABUNBUN.md` file for this project. |
| `/btw [question]` | Ask a side question about the conversation. The answer appears on screen and is not added to the history; the next request is unchanged. Runs on `roles.local` when that seat resolves, otherwise on the session model. |
| `/explain [target]` | Ask the model to explain code or a concept. Without a target it explains the code last discussed. |
| `/hal` | Play a sound. |
| `/clear` | Clear the display. The session and the model context stay. |
| `/help` | Show this list. |
| `/exit` | Stop the session. It asks first while a run, subagents, or background shells are still active. |

The command `/migrate` is the previous name of `/yoshi`. The command `/quit` is an alias of `/exit`.

In a picker, type to filter the list. The filter reads the name and the description of each row. Use Backspace or Delete to remove one character. Use Ctrl+U to clear the filter. The list shows eight rows at a time. The slash completion list reads names and descriptions too. For example, type `/title` to find `/rename`.

In `/resume`, press Space to preview the highlighted session. The preview shows the last six messages, up to 12 lines. Use the arrow keys to preview another session. Press Esc to close the preview. Press Esc again to close the list. Space is a filter character after you type in the search field.

Use `/rename <title>` to name the current session. The terminal title shows the name instead of the directory name. The `/resume` row uses the name as its label. Use `/rename` alone to show the current title. Use `/rename --clear` to remove it.

## Keyboard shortcuts

Press Ctrl+O to open the transcript. The transcript shows the full text of a tool result that the compact view cut. The compact view says how many characters it hid and names Ctrl+O. The transcript says when the output itself was capped at 16,000 characters. Press Ctrl+O again to return to the session.

Press Ctrl+T to show the watch panel. The panel shows a background shell's tail, the subagent listing, or the session facts, and it takes no keys of its own. Press Ctrl+V while the panel is open to cycle the source: the shell tails in start order, then the subagent listing, then the session facts, wrapping back to the first shell. Press Alt+1 to Alt+9 while the panel is open to jump to the shell with that number. Each shell header shows its number on the left. The tool shows the last running shell, or the last shell that ended. The panel is a snapshot from the two-second poll, and it says so. Press Ctrl+T or Escape to close it. These keys do nothing while a dialog, a question, the command picker, or the transcript is open. Under the Emacs editor, `Alt+1` to `Alt+9` arms a count in the prompt, so the jump does not occur. A terminal that turns Ctrl+V into paste — Windows Terminal does by default — takes the key before the app sees it.

Press `?` to open the full shortcut overlay (commands have their own section there), `Ctrl+E` to expand or collapse thinking, and `Ctrl+L` to clear the screen.

## Headless output

Use `--output-format text` for plain text. Use `--output-format json` for one JSON object. Use `--output-format stream-json` for one JSON object per event.

Use a pipe with no `-p` to read the prompt from stdin: `cat task.md | labunbun`. Whitespace-only input is not a prompt. A terminal keeps the interactive mode.

`--output-schema` makes the answer follow a JSON Schema. The run refuses the flag on a wire with no field for a schema (the Gemini subscription wire). It does not send a request that ignores the schema. The Anthropic, OpenAI Chat Completions, OpenAI Responses, and ChatGPT wires send it in their own shape.

`--output-last-message` writes the final answer to the named file. The tool writes a temporary file and renames it, so a reader never sees a partial answer. The run writes nothing when it produced no assistant text. It warns on stderr in that case. A write that fails makes the run exit with code 1.

The JSON result carries `error_kind` and `error_remedy` when the run ended on a classified failure. It carries `error_message` when the run ended on a failure, whether or not the failure was classified: the text is the same sentence the interactive mode shows under the error. It carries `incomplete: true` when the reported text is the partial answer of a failed or interrupted turn.

A headless run that opens a stored session (`--resume <id>` or `-c`) prints the recovery line to stderr when the ledger holds one. It also warns about the subagent runs that a previous process left unfinished. The answer stays the only thing on stdout.

## Editor sessions

The `acp` subcommand serves the Agent Client Protocol on stdio. An editor starts the command and speaks JSON-RPC over the pipe.

```bash
bun run dev acp
```

The server reports the `loadSession` capability. The editor can open a new session or a stored one, send a prompt, and receive the updates as they stream. The tool replays a stored session to the editor before the open returns. The permission modes are the same three as the terminal: `ask`, `plan`, `agent`. A decision of `ask` becomes a question to the editor. Warnings go to stderr, because stdout carries the protocol.

## Running from source

### Requirements

- The tool does not use Node.js.
- Bun 1.5.0 or later
- An API key for one provider

### Procedure

1. Install the packages.

   ```bash
   bun install
   ```

2. Set an API key.

   ```bash
   export ANTHROPIC_API_KEY=sk-...
   export DEEPSEEK_API_KEY=sk-...
   ```

   Or sign in to a Claude subscription. This step needs no API key.

   ```bash
   bun run dev login
   ```

   Use `bun run dev login chatgpt` for a ChatGPT subscription instead.

3. Start the session.

   ```bash
   bun run dev
   ```

   On a machine with no settings file, the first start runs the setup wizard. The wizard lists what the machine already holds — a variable you exported above is included — asks how to pay for the model, and writes the settings file. The wizard can also import the settings, MCP servers, skills, and agents of another tool. It shows the full plan before it writes anything.

   Use this command to run one prompt and print the result.

   ```bash
   bun run dev -p "list the files here"
   ```
