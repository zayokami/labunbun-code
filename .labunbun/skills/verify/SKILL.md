---
name: verify
description: Prove a change works by building and running it — runs this repo's gates (typecheck, lint, tests) plus a real-surface exercise, and refuses to accept a check that only parses as proof. Use before committing any change, and before claiming a fix works.
---

Verify a change on this repository. The claim this skill exists to prevent: reporting work as done because the compiler was happy.

## Find bun without assuming a path

Use `bun` from `PATH` when available. Otherwise locate the installed binary or add its
directory to the current shell's `PATH` — never hardcode a user-specific path in the
repo or in notes:

```bash
# POSIX shells
command -v bun || export PATH="$HOME/.bun/bin:$PATH"
# PowerShell
Get-Command bun -ErrorAction SilentlyContinue
$env:Path = "$env:USERPROFILE\.bun\bin;$env:Path"
```

If bun still cannot be found, report that as the blocker instead of skipping the gates.

## The gates

1. `bun run typecheck` — `tsc -p tsconfig.check.json` is an independent gate. Green tests
   do not imply it (it covers files no test imports), and it does not cover
   `packages/coding-agent/bin/`.
2. `bun run lint` — `biome check --error-on-warnings .`. If a CRLF finding appears only in
   a file you did not touch, treat it as pre-existing noise for that change and do not
   "fix" it by rewriting line endings.
3. Tests — `bun test --timeout=30000 <path>` for the affected file and its neighbours;
   the full suite for changes to the agent loop, tool pipeline, or `packages/ai`. The
   suite is zero-network by design; a test that needs a key is broken. On Windows and
   other large runs, expect the coding-agent package alone to take several minutes.
   **Do not commit or change `HEAD` while the full `packages/coding-agent` suite is
   running** — a test asserts `HEAD` is unchanged.
4. Build gate when the binary or bundled skills can change: `bun run bin:build` (it also
   regenerates bundled skills and writes `dist/labunbun-x64.exe`). After editing
   `.labunbun/skills`, run `bun run skills:bundle` and check
   `packages/coding-agent/test/bundled-skills.test.ts` as well.

When in doubt, run the three commands as the user would, not paraphrases of them.

## The real surface

A gate that only proves the code parses is not proof:

- Model/provider/wire changes: exercise through the faux provider (`packages/ai/src/providers/faux.ts`), which scripts model behaviour with no network. Real paid models are never called in this repo.
- CLI behaviour: run the real binary as a subprocess with a temporary `HOME`/`USERPROFILE` and a fake key pointing at a local `Bun.serve` stub — never the real home.
- Interactive behaviour: `ink-testing-library` with `connectSessionToStore`, following `packages/tui/test/repl-interrupt.test.tsx`.
- A `-p` run and an interactive run must behave the same; check both when the change is in shared code.
- Skill changes: verify `bun run skills:bundle` updated `packages/coding-agent/src/bundled-skills.generated.ts`, and run the skill loader/freshness tests. Supporting scripts in a skill should be run on a tiny sample when possible.

## Rules

- Report the gate counts exactly (pass / skip / fail / expect / files), not "all green".
- If a real check cannot run, name the one you did not run and why, in the same breath as the claim.
- Two known-fragile spots, so a red is not misread: `repl-interrupt.test.tsx` has a 250 ms debounce that can miss under full load (it passes alone), and a promise that never settles does not die at the per-test timeout — it spins the whole run. When either happens, re-run the file alone before investigating code.
- The numbers belong in the commit message; that is what makes a verification claim checkable later.
