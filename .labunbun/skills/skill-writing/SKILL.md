---
name: skill-writing
description: How to write or edit a SKILL.md for this repo — frontmatter rules, bundled-skill generation, discovery budget, supporting files, and how the freshness tests check your citations.
---

## Where skills live

`.labunbun/skills/<name>/SKILL.md`, under either `~/.labunbun/skills/` (user) or `<project>/.labunbun/skills/` (project — wins on a name collision). The repository's own built-ins live in `.labunbun/skills/` and are bundled into the binary.

Built-ins are embedded at build time: after adding, removing, or editing any file under
`.labunbun/skills/`, run `bun run skills:bundle`. It rewrites
`packages/coding-agent/src/bundled-skills.generated.ts`, and
`packages/coding-agent/test/bundled-skills.test.ts` fails if that generated file is stale.
The binary materializes the embedded files under `~/.labunbun/bundled-skills/<version>/`;
user skills override built-ins by name.

Each skill becomes a `/skill-<name>` command; invoking it expands to the body plus whatever the user typed after the command name.

## Frontmatter is flat — there's no nested YAML

The loader (`packages/coding-agent/src/skills.ts`) parses the `---` block with a per-line
`key: value` split. It also supports a single-line block scalar introduced by `>` or `|` for
a long description, with continuation lines indented underneath. It does not support nested
maps or `- item` lists; those are read back as literal strings.

- Only flat `key: value` pairs and the block-scalar form work. Extra keys are ignored — don't invent a key and expect the loader to act on it without adding that support first.
- `name` and `description` are read by the loader, and so is `disable-model-invocation`. **This applies to existing skills too:** `disable-model-invocation: true` keeps a skill out of discovery while leaving it callable as `/skill-<name>`.
- `description` is what shows up in autocomplete AND in the discovery block the model reads, so write it in the third person with concrete triggers ("Create, read, or edit Word documents (.docx)") rather than a vague label. Keep it under 1024 characters; shorter is better because it shares the budget below.
- The directory name is the skill's identity: lowercase letters, digits, and single hyphens, at most 64 characters, and the frontmatter `name` must match it. A folder that fails this is held back at load and named in a startup notice — it is never silently loaded under a different name.

## Two ways a skill reaches the model, and the cost of each

**Discovery** (`skillDiscoveryBlock`): the `name — description` line goes into the system prompt of every session, inside a shared 8000-character budget. That line is the whole Level-1 cost; nothing else about the skill is in the prompt until the model invokes it. When the budget is tight, descriptions are shortened, then skills are dropped from the end with a count — so keep every description concrete and avoid long tails.

**Invocation** (`skillsAsCommands`): invoking `/skill-<name>` sends the *entire* `SKILL.md` body to the model in one shot (wrapped in a `<skill>` tag). There is no automatic paging of supporting files.

That means:

- Keep the body lean — it is a fixed cost paid on every invocation.
- Put long reference material in `references/NAME.md` and scripts in `scripts/`, then tell the model to `Read` or run the specific file when needed. Refer to files by paths relative to the skill directory (for example `scripts/read_docx.py`), not by absolute machine paths.
- Treat third-party files as untrusted: never tell the model to execute embedded macros or extract archives with a symlink-restoring tool.

## Writing the body

- State what to do and in what order — the model reading this has full tool access (Read/Bash/Grep/Task/etc.) but no memory of why this skill exists.
- Name concrete files, schemas, or commands from this repo instead of generic advice — "check `SettingsSchema` in `packages/coding-agent/src/settings.ts`" is checkable; "validate the configuration" is not.
- If the skill should fan out to subagents, say explicitly how many, what each one is told, and whether they run concurrently (see the `code-review` skill for a worked example).
- Include a verification step and say what is unverified when a tool is missing. Never claim a visual or runtime check that was not performed.
- Do not restate in the body what the description already said.
- Never include local user names, absolute home paths, hostnames, tokens, or credentials. Use repo-relative or temp paths and placeholders such as `~/.labunbun`.

## Keeping citations alive

`packages/coding-agent/test/skills-freshness.test.ts` scans every `SKILL.md` for backticked
tokens: `packages/...` paths must exist, and bare identifiers longer than 8 characters
(unless all-lowercase) must appear somewhere under `packages/`. Watch for false positives
when mentioning external libraries or API names in prose — those are checked against this
repository's source, not the world:

- Put external code symbols and commands inside fenced code blocks or in `references/`
  files (the freshness scan reads only `SKILL.md`).
- Prefer repo-relative paths in backticks; if you must cite a package file, make sure it exists.
- Run the freshness test and a bundling check after editing:

```bash
bun run skills:bundle
bun test packages/coding-agent/test/skills-freshness.test.ts packages/coding-agent/test/bundled-skills.test.ts
```

Test new supporting scripts on a small synthetic sample before shipping them; a script
that has never run is not a feature.
