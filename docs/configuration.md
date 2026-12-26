# Configuration

Settings files and tiers, memory files, themes, output styles, and custom providers.

## Files and folders

| Path | Content |
|------|---------|
| `~/.labunbun/settings.json` | Your settings. |
| `~/.labunbun/managed-settings.json` | The policy settings of your organization. |
| `~/.labunbun/.mcp.json` | Your MCP servers. |
| `~/.labunbun/MEMORY.md` | Your memory file. |
| `~/.labunbun/rules/` | Your rule files. |
| `~/.labunbun/agents/` | Your agent definitions. |
| `~/.labunbun/skills/` | Your skills. |
| `~/.labunbun/bundled-skills/<version>/` | The built-in skills, written from the binary. |
| `~/.labunbun/themes/` | Your themes. |
| `~/.labunbun/output-styles/` | Your output styles. |
| `~/.labunbun/history.jsonl` | The prompts that you typed. Press ↑ to recall them. |
| `~/.labunbun/projects/<dir>/` | The sessions, the MCP approvals, and the trust of one project. |
| `<project>/.labunbun/settings.json` | The settings of this project. |
| `<project>/.labunbun/settings.local.json` | Your settings for this project. |
| `<project>/.labunbun/rules/` | The rule files of this project. |
| `<project>/.labunbun/agents/` | The agent definitions of this project. |
| `<project>/.labunbun/skills/` | The skills of this project. |
| `<project>/.labunbun/themes/` | The themes of this project. |
| `<project>/.labunbun/output-styles/` | The output styles of this project. Loaded after approval. |
| `<project>/.mcp.json` | The MCP servers of this project. |
| `<dir>/LABUNBUN.md`, `<dir>/AGENTS.md`, or `<dir>/CLAUDE.md` | The project guide of one directory. The tool reads the first one of the three that exists. |

The tool reads the memory files from the working directory up to the root of the filesystem. At each directory the tool reads at most one of `LABUNBUN.md`, `AGENTS.md`, and `CLAUDE.md`: the first one of the three that exists. The nearest file has the highest priority. The files are rendered from the root to the working directory, so the nearest file is last. The budget is spent from the nearest file outward: if the files are too large, a file that does not fit contributes its first part, and farther files are left out. A note at the end names the files that were partly or not loaded. The total output is at most 40000 characters, the note included.

The tool does not load the memory files of a project at first. It loads them after `/agents approve` and a restart. At startup the tool prints the number of project memory files that it held back. A line in the prompt that starts with `#` is a memory note. The tool appends the note to `~/.labunbun/MEMORY.md` and updates the system prompt at once.

## Settings tiers

The tool reads the settings files in this order. A later file has a higher priority.

1. User: `~/.labunbun/settings.json`
2. Project: `<project>/.labunbun/settings.json`
3. Local: `<project>/.labunbun/settings.local.json`
4. Policy: `~/.labunbun/managed-settings.json`

A project file is controlled by its repository. The tool does not read these keys from a project file:

`model`, `fallbackModels`, `roles`, `thinkingLevel`, `permissionMode`, `sandbox`, `networkAccess`, `networkDomains`, `env`, `providers`, `hooks`, `mcpServers`, `pricing`, `cache`, `trimOldToolResults`, `compaction`, `modelDiscovery`, `deepseekWebTools`, `backgroundShellNotifications`, `gamepad`, `swarm`, `allowManagedPermissionRulesOnly`, `disableBypassPermissionsMode`, `language`, `outputStyle`, `permissions.allow`, `permissions.additionalDirectories`.

A repository must not choose its own model. A repository must not choose its own confinement. A repository must not approve its own tool calls. A repository must not turn the network off.

The tool reads `permissions.deny`, `permissions.ask`, and `permissions.denyRead` from every tier. It reads `theme`, `vimMode`, `emacsMode`, and `tokenUnit` from a project file.

The tool writes the keys that it ignored to the output at startup.

The tool does not add an ignore rule for `settings.local.json`.

## Approval of project definitions

The tool does not load the agent definitions, the skills, the memory files, or the output styles of a project at first. Use `/agents approve` to load them. The tool remembers this decision in `~/.labunbun/projects/<dir>/`. The tool does not remember it in the repository.

A headless run has no dialog. The tool does not load the definitions of an unapproved project. The tool writes a note to stderr.

## Settings keys

| Key | Values | Tier |
|-----|--------|------|
| `model` | `provider/id` | User |
| `fallbackModels` | An array of `provider/id`. The tool tries each model in order. | User |
| `roles` | An object of the five seats `main`, `plan`, `compaction`, `light`, and `local`. Each seat has `provider`, `model`, `fallback`, and `budgetUSD`. | User |
| `thinkingLevel` | `off`, `minimal`, `low`, `medium`, `high` | User |
| `permissionMode` | `ask`, `plan`, `agent` | User |
| `autonomy` | `guided`, `balanced`, `autonomous`. The value `autonomous` is the default. | User |
| `sandbox` | `read-only`, `workspace-write`, `danger-full-access` | User |
| `networkAccess` | `enabled`, `restricted` | User |
| `networkDomains` | An array of strings and objects | User |
| `trimOldToolResults` | A boolean. The value `true` is the default. | User |
| `compaction` | An object with the keys `enabled`, `model`, `reserveTokens`, and `thresholdPercent` | User |
| `modelDiscovery` | A boolean. The value `true` is the default. | User |
| `deepseekWebTools` | A boolean. The value `false` is the default. A DeepSeek model then searches and reads links with DeepSeek's own server-side tools. | User |
| `backgroundShellNotifications` | A boolean. The value `true` is the default. | User |
| `env` | An object of environment variables | User |
| `providers` | An object of providers you define | User |
| `pricing` | An object of model prices | User |
| `cache` | An object of cache settings | User |
| `swarm` | An object with `enabled`, `agents`, `models`, `modelPolicy`, `context`, `maxTurns`, `maxCostUSD`, `maxConcurrent`, `stallNoticeMinutes`, `maxFixRounds`, `autoFix`, `taskCardChars`, `errorSummaryChars`, `maxMessagesPerRun`, `maxMessageChars`, `maxNotesPerRun`, `maxNotes`, `maxNoteChars`, `noteTtlMinutes` | User |
| `language` | The language of the answers, as free text. For example `Chinese` or `zh-CN`. | User |
| `outputStyle` | The name of an output style file, without `.md`. | User |
| `mcpServers` | An object of MCP servers | User |
| `hooks` | An object of hooks | User |
| `gamepad` | An object of controller settings | User |
| `allowManagedPermissionRulesOnly` | A boolean. Policy tier only. | Policy |
| `disableBypassPermissionsMode` | A boolean. Policy tier only. | Policy |
| `theme` | A theme name, or `auto` | Any |
| `tokenUnit` | `k` or `mtok`. The value `k` is the default. | Any |
| `vimMode` | A boolean | Any |
| `emacsMode` | A boolean | Any |
| `snow` | A boolean. Unset follows the Christmas theme. | Any |
| `permissions.allow` | An array of rules | User |
| `permissions.deny` | An array of rules | Any |
| `permissions.ask` | An array of rules | Any |
| `permissions.additionalDirectories` | An array of paths | User |
| `permissions.denyRead` | An array of paths confined commands cannot read or write, in addition to the sensitive-path defaults (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `/var/run/docker.sock`) | Any |

The key `tokenUnit` changes the unit of the token counts in the interface. The value `k` is the default and writes `1.2k`. The value `mtok` writes counts of one million and above as `849.9 MTok`, the unit model prices are quoted in. Below one million the counts keep the `k` form. The `/cost` and `/cache` reports keep every digit below one million.

Each seat in `roles` can set `budgetUSD`. The budget is opt-in: a seat with no value has no ceiling. The tool compares the spend against the budget before each request and refuses the request when the spend is over the value. The refusal names the setting: `Budget reached: $2.5000 spent of the $2.0000 budget for roles.main. Raise roles.main.budgetUSD or switch models.`

A request on the session's own loop counts the whole session, subagent runs included. The gate before a subagent run counts the share that the `light` seat itself spent. A model that no seat names is not gated. The `local` seat is used by `/btw` side questions when it resolves, keeping that request on the local model instead of the session's cloud provider.

## Add a provider

Add a provider in `~/.labunbun/settings.json`. The key `providers.openaiCompatible` keeps its historical name; each entry names the wire it speaks.

```json
{
  "model": "myprovider/my-model",
  "providers": {
    "openaiCompatible": [
      {
        "id": "myprovider",
        "api": "openai-completions",
        "baseUrl": "https://api.example.com/v1",
        "apiKeyEnv": "MYPROVIDER_API_KEY",
        "models": [
          {
            "id": "my-model",
            "contextWindow": 128000,
            "maxOutputTokens": 8192,
            "pricing": { "input": 0.6, "output": 2.2, "cacheRead": 0.11 }
          }
        ]
      }
    ]
  }
}
```

The key `api` names the wire. It is one of:

- `openai-completions`: Chat Completions, `POST <baseUrl>/chat/completions`. This is the default when `api` is absent.
- `openai-responses`: the Responses API, `POST <baseUrl>/responses`.
- `anthropic-messages`: Anthropic Messages, `POST <baseUrl>/v1/messages`. The `baseUrl` is the host root, without `/v1`.

An entry with no `api` speaks Chat Completions, which is what every provider written before this field existed does.

The unit of each price is US dollars per 1 million tokens. The keys `cacheRead` and `cacheWrite` have the value 0 by default.

A key `pricing` at the top level changes the price of a model. Use the form `"openai/gpt-6.3-astra"`. This is for a gateway or a rate that you negotiated.

The tool does not report a model with no price as free. Use `/cost` to see which models have no price.

You can change the base URL of a provider. Use `<PROVIDER>_BASE_URL`, for example `ANTHROPIC_BASE_URL`. Use `OLLAMA_BASE_URL` to move the local Ollama daemon to another address.

## Memory files

The tool reads memory from two tiers. The user tier is `~/.labunbun/MEMORY.md` and every `.md` file in `~/.labunbun/rules/`. The project tier is a walk from the working directory up to the root of the filesystem. At each directory the tool reads at most one of `LABUNBUN.md`, `AGENTS.md`, and `CLAUDE.md`, plus every `.md` file in `.labunbun/rules/`.

The files are rendered from the root to the working directory, so the nearest file is last. The user tier comes first. The 40000-character budget is spent in the other order: the user tier first, then the project files from the working directory outward. A file that does not fit contributes its first part. Every farther file is left out. A note at the end names the files that were partly or not loaded.

A memory file can include another file with a line of the form `@path`. The tool expands the include at that position. The included path must stay in the tree of the memory file where the include chain started. The tool reports a circular include, a missing include, and an include outside the tree.

A rule file can name the files it applies to with a `paths:` frontmatter:

```markdown
---
paths:
  - src/api/**/*.ts
---

Every handler answers with the envelope in `api/respond.ts`.
```

The tool does not load such a rule at startup. The tool attaches it to the result of the first `Read`, `Edit`, or `Write` call that names a matching path. The paths are relative to the working directory. The rule then stays in the conversation. A compaction or a trim clears it, and the next matching call attaches it again. A resumed conversation keeps the rules its own history carries. A trailing `/` in a pattern means every file under that directory. A subagent does not receive these rules.

The project tier is behind the trust gate. The tool reads no project memory file, from any directory of the walk, until you approve this project with `/agents approve`. The tool prints the number of held-back files at startup. Restart the session after the approval.

Type a line that starts with `#` to add a note to `~/.labunbun/MEMORY.md`. The tool appends the line, reads the memory files again, and updates the system prompt. The note applies from the next request, with no restart. This shortcut is in the terminal session only. A headless or ACP session reads the memory files once at startup.

Use `/memory` to open `~/.labunbun/MEMORY.md` in your editor. Use `/memory rules` to open the rules directory. Use `/memory project` to open the nearest loaded project file. The tool uses `$VISUAL`, then `$EDITOR`. Without an editor, the tool prints the paths. Edits made this way need a restart. A `#` note is the exception.

A subagent also receives the environment, the project memory, and the list of skills.

## Themes

```bash
/theme                    # list the themes, and mark the current one
/theme high-contrast-dark # change the theme now, and remember it
/theme auto               # match the background of your terminal
```

| Name | Use |
|------|-----|
| `dark` | The default. It follows the palette of your terminal. |
| `light` | Light backgrounds. |
| `high-contrast-dark` | Maximum contrast on dark. |
| `high-contrast-light` | Maximum contrast on light. |
| `deuteranopia-dark` | Red and green color blindness. Success is blue. |
| `tritanopia-dark` | Blue and yellow color blindness. |
| `spiderman` | Red and blue. |
| `splatoon` | Green and magenta. |
| `halloween` | Pumpkin orange and witch purple. |
| `christmas` | Evergreen, warm gold, and candy red. |

The `christmas` theme also turns on the snowfall band above the prompt. `/snow [on|off]` toggles it for any theme and saves the choice (`snow` in settings); with the setting absent, snow follows the Christmas theme.

The key `theme` in the settings file selects a theme. The value `auto` asks your terminal for its background color. The tool asks for the OSC 11 color first. The tool then asks for `COLORFGBG`. A terminal that does not answer uses `dark`.

The tool shows a symbol for each state. Success, warning, error, pending, and the selected row each have a symbol. The transcript is readable without color.

### Write a theme

Put a JSON file in `~/.labunbun/themes/`. Put it in `<project>/.labunbun/themes/` for one project. The project file wins when the two files have the same name.

```json
{
  "name": "midnight",
  "appearance": "dark",
  "extends": "dark",
  "tokens": {
    "accent": "#7aa2f7",
    "error": "#f7768e",
    "codeText": "#9aa5ce",
    "marks": { "error": "×" }
  }
}
```

The key `extends` names a built-in theme. That theme supplies each token that your file does not set. A value is any color that Ink accepts. A value is `"red"`. A value is `"#d55e00"`. A value is `"rgb(215,95,0)"`.

The `Theme` interface has the full token list. The interface is in `packages/tui/src/themes/tokens.ts`. Each token there describes what it colors.

> **NOTE**: A broken theme file does not stop the session. Use `/doctor` to see which file failed and why.

## Output styles

An output style is a Markdown file that changes the voice of the session. Put your styles in `~/.labunbun/output-styles/`. Put the styles of one project in `<project>/.labunbun/output-styles/`. The file name without `.md` is the name of the style.

The tool loads the user styles always. It loads the project styles only after `/agents approve`. The command asks for a restart, because the prompt was built at startup. When a user style and a project style have the same name, the project style wins.

Set `outputStyle` in the settings file to the name of a style. The tool adds the body of the file to the system prompt as the `# Output style` section. The section is an addition. It does not replace the instructions of the agent.

A name that matches no file adds nothing and reports no error. Use `/doctor` to see the `Output style` row. The row warns when the name matches no loaded style.

Set `language` in the settings file to set the language of the answers. The tool adds `Answer in <language>.` to the system prompt. The value is free text. Examples are `Chinese` and `zh-CN`.
