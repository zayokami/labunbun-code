---
name: fix-ci
description: Diagnose and fix a failing GitHub Actions run on this repository. Use when CI is red — fetches the failed job logs, tells a real regression from a runner flake or environment wave, and fixes the cause instead of the symptom. Trigger words: CI red, Actions failing, check failed, rerun.
---

Fix a failing CI run on this repository. The workflow in `.github/workflows/ci.yml` has
ten jobs: `lint`, `typecheck`, `test` on ubuntu/windows/macos, a Linux `coverage` leg, a
`bwrap on PATH` sandbox leg, and `build` on all three platforms.

## Read the logs, not the job names

1. Identify the run: `gh run list --branch main -L 5`, or take the run id from the args.
2. Fetch the failure itself: `gh run view <run-id> --log-failed`. If that is truncated or a
   job's output is missing, fetch that job directly with
   `gh run view <run-id> --job <job-id> --log` (get the id from
   `gh run view <run-id> --json jobs`). Never classify a failure from the job name or the
   red X — the assertion text in the log is the evidence.
3. Quote the failing assertion and the test name in your report before saying anything about cause. Check every failed job, not only the first one: matrix jobs often fail for different platform-specific reasons in one run.

## Classify before touching code

**Our change.** The failure names a file, symbol, or behaviour in the diff. Reproduce it locally with the same command the job runs, then fix the cause. Platform-specific failures are usually real platform bugs: compare the failing OS with the passing jobs, and check path case/separators, shell/process-group cleanup, TTY/raw stdout behavior, and platform-gated tests.

**A known flake.** These have been seen on this repo's CI and are environment-shaped, not code-shaped:

- macOS sandbox-wiring: one test at ~5000 ms while the shell spawn next to it takes 14 ms — the runner paused, not the code.
- ubuntu cache-prefix: an assertion races a rewrite registration (`UNREGISTERED` read before the rewrite exists).
- macOS walk-ratio: a ratio assertion swings 648 ms / 1887 ms between adjacent runs.
- Windows marginal timeouts: a test killed past 5 s while adjacent tests ran several times their normal cost, and a docs-only control run also went red.

**An environment wave.** Four signatures, in the order to check them: (1) the same test passes when run alone locally; (2) a control run that only touched docs also failed; (3) adjacent tests in the same run cost multiples of their usual time; (4) the log ends with no summary line and process-spawn errors (`Resource temporarily unavailable`, `cygheap read copy failed`, `0xC0000142`) — machine exhaustion, not the change. Measure resources before suspecting code.

**A rerun going green proves intermittence, not a fix.** Say exactly that in the report; never call a flake "fixed" because the rerun passed.

## Fix rules

- Reproduce first: run the failing test file locally (`bun test packages/<pkg>/test/<file>.ts`), then the gate the job runs. On Windows, ensure bun is on `PATH` (see the `verify` skill) rather than hardcoding a path.
- Never widen a timeout to hide a marginal failure. A budget may only be raised when both signatures hold — a decay wave (later tests in the same run recovering) AND a docs-only control run that also failed — and the commit message has to name both.
- Cross-platform test bugs: use real temporary directories instead of drive letters that only exist on one machine, use `path.resolve` for sibling checkouts, and remember that mock stdout receives raw terminal control writes from Ink that can overwrite `lastFrame` if not filtered.
- After the fix: run the affected test files locally, then the gates (`bun run typecheck`, `bun run lint`, and the relevant test suites) and report the counts, not "green". Do not edit or commit while the full coding-agent suite is running.

## Output

One short section: root cause in one sentence, the fix, and the evidence (log line, local reproduction, gate counts). If it is a flake and not a defect, say which kind and why, and do not "fix" it.
