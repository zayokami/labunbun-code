# Import with yoshi

The command `yoshi` copies the setup of another agent tool. The tool reads the other setup. The tool never changes it.

The tool reads these values for `--from`:

```text
one source: claude-code | codex | zcode | agents | deepseek-harness | grok-build | kimi-code | minimax-code | step-code | opencode | cursor | trae | t3-code | antigravity | qoder | codewhale | mimocode-code | openclaw | alma | command-code | cindy | all
```

The value `all` reads every source that the tool finds.

The tool copies these categories:

- `settings`: the model, the environment variables, the MCP servers, the permission rules
- `assets`: the skills, the agents, the rules
- `history`: the sessions and the prompts

## Procedure

1. See what the tool does. This step writes nothing.

   ```bash
   bun run dev yoshi
   ```

2. Choose the sources.

   ```bash
   bun run dev yoshi --from codex
   ```

3. Choose the categories.

   ```bash
   bun run dev yoshi --only settings
   ```

4. Write the changes.

   ```bash
   bun run dev yoshi --apply
   ```

5. Write the changes over the values that already exist.

   ```bash
   bun run dev yoshi --apply --force
   ```

| Option | Values | Default |
|--------|--------|---------|
| `--from` | A list of source names, or `all` | `all` |
| `--only` | A list of categories, or `all` | `all` |
| `--history-scope` | `cwd`, `all`, `none` | `cwd` |
| `--history-limit` | The number of sessions per source. Use 0 for none. | 20 |
| `--apply` | Write the changes | Dry run |
| `--force` | Write over values that exist | Keep them |

Use `/yoshi` in the terminal to run a wizard. The wizard asks which sources and which categories to use. Use `--yoshi` to run the same command as the subcommand.


## What the tool copies

The tool copies the model names, the environment variables, the MCP servers, the permission rules, the skills, the agents, and the rules. The tool copies a skill directory as a whole. The tool reports each file that it did not copy.

The tool turns the slash commands of another tool into skills. The tool expands `$ARGUMENTS`.

> **NOTE**: The rules files of Codex become permission rules. Codex matches part of a command. LaBunbun Code matches the whole command.

The tool imports the sessions under `~/.labunbun/projects/<dir>/`. The tool then imports the prompts into `~/.labunbun/history.jsonl`. Use `--continue` to find a session. Press ↑ to find a prompt.

The tool drops a tool call that has no result. The tool does not write a conversation that the messages API refuses.

> **NOTE**: The tool reports each value that it did not copy. The tool does not report the value of a key.


## Credentials

> **WARNING**: No credential comes across. The tool never writes a credential from another setup into your settings.

The tool removes these keys. It reports each one by name. `api_key`, `webhook_token`, `sandbox_api_key`, `headers`, `env`, `env_headers`.

> **WARNING**: The tool cannot remove a credential from a URL. A URL that has `user:password@` in it keeps no meaning without it. The tool does not copy a server with such a URL.

The tool also does not copy a server whose URL has a parameter that names a credential. Use `/mcp approve` to add such a server.

The report names each file that ends with a credential in it.

