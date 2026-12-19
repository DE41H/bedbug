# Task: the fix step (Tirion, pull requests, SonarQube gate)

Work in this worktree on branch `task/fixer`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md`, `docs/PIPELINE.md` (Tirion and SonarQube gate sections), and `src/agents.ts` (`FixStep`, `TriageDraft`, `StepContext`), `src/contracts.ts`, `src/config.ts`, `src/db.ts`, `src/pod.ts` (reuse its `execFile` helper pattern; export and share it rather than duplicating it). Same rules: no comments in code, strict types, erasable TypeScript, `.ts` imports, DRY, minimal. Do not run `pnpm add`. Tests must stay offline: never call real `git push`, `gh`, `tirion`, SonarCloud or a model in tests.

## Build `src/fixer.ts`

Export `createFix(options)` returning a `FixStep`. Inject the command runner and `fetch` through `options` so tests can fake them. For the triage items, highest severity first, capped at `config.limits.maxFixes`:

1. Load the finding with `db` (add a `findingByKey` statement in `db.ts` if needed). Only `confirmed` findings are fixed; anything else → outcome `skipped` with a reason.
2. **Idempotency** (the step may re-run after a crash, and the same finding can return on later nights). Action key `pr:<findingKey>`. Before anything else: if `db.getAction` says `done`, reuse its stored result. Otherwise look for an existing PR with `gh pr list --repo <owner/repo> --head bedbug/<findingKey> --state all --json url,state,isDraft`: an open PR is reused (go to the gate check), a merged one → `skipped` "already fixed". Then `db.recordIntent(key, "pr")` before creating anything.
3. Worktree: `git -C <repo> worktree add -B bedbug/<findingKey> pods/<target>/worktrees/<findingKey> origin/<branch>` (remove a stale one first). The Tirion prompt file goes in `pods/<target>/worktrees/<findingKey>.prompt.md`, outside the worktree. Prompt content: finding title, evidence, reproduction, root cause and severity, plus instructions: make the smallest fix, add or update a test if the repo has tests, touch nothing unrelated, do not commit.
4. Run Tirion as a supervised CLI worker following Omega cookbook recipe 52 (`createShellSubagentProfile` + `CommandSubagentRunner` from `@future-agi/omega-core`, read their declarations first). If they cannot pass Tirion's arguments and the environment it needs for its own sign-in (`HOME`, `PATH`, `XDG_*`), fall back to the shared `execFile` helper and say so in `docs/PIPELINE.md`. Command: `tirion -C <worktree> --prompt @<prompt-file> --format jsonl --access workspace --prompt-permission-mode fail-on-ask`, timeout `config.limits.tirionMinutes`. Write its JSONL stdout to `runs/tirion/<runId>-<findingKey>.jsonl`. Retry once only on timeout. If the worktree has no changes afterwards → `tirion_failed` "no changes".
5. Commit with `git -C <worktree> add -A` and `git commit -m "Fix <short finding title>"`, push with `git push --force-with-lease -u origin bedbug/<findingKey>`, open with `gh pr create --draft --repo <owner/repo> --base <branch> --head bedbug/<findingKey> --title "bedbug: <title>" --body <body>`; the body has the evidence, reproduction, root cause, a link-free note that Bedbug opened it and will mark it ready only after the SonarQube quality gate passes. Store the URL with `db.completeAction(key, "done", url)` immediately. Parse `owner/repo` from the target's git URL (https or ssh form).
6. **SonarQube gate.** Poll `gh pr checks <url> --json name,state,bucket,link` every 30 s up to `config.limits.gateMinutes` for a check whose name matches `/sonar/i`. Each poll also records `tirion pr watch --pr <url> --once --full --json` to the run log as a best-effort snapshot (log and continue if it fails; do not depend on its schema). Gate passed (`bucket` `pass`) → `gh pr ready <url>` → `pr_ready`. Gate failed → if `target.sonarProject` and the Sonar token are set, fetch open issues from `https://sonarcloud.io/api/issues/search?componentKeys=<project>&pullRequest=<number>&resolved=false` (bearer token, through the injected `fetch`), give them to Tirion once in the same worktree, commit, push, and wait again; still failing → `gate_failed` with the Sonar link. No Sonar check within the time limit → `pr_opened` with reason "no SonarQube check reported".
7. Always remove the worktree at the end (`git worktree remove --force`), and return a `Triage` validated with `parse`, one item per triage draft item, including the skipped ones. One finding failing never stops the others; record the reason.

## Config

Add to `config.ts` and `config/bedbug.example.yaml`: per target optional `sonarProject`; in `limits`, `maxFixes` (default 3), `tirionMinutes` (default 20) and `gateMinutes` (default 20) as optional with defaults. Keep the existing config tests passing and add cases for the defaults. Use the `sonarToken` from `loadSecrets`; pass secrets in through `createFix` options, never through the environment of the Tirion process, and never write them to logs.

## Tests (`src/fixer.test.ts`)

With a fake command runner keyed by command and a fake `fetch`: happy path to `pr_ready`; gate failure fed back once then `gate_failed`; existing open PR reused without a second `gh pr create`; a `done` action reused after a simulated crash (no new PR); Tirion timeout retried once then `tirion_failed`; no changes → `tirion_failed`; non-confirmed finding skipped; `maxFixes` cap respected; assert the exact Tirion argument list including `--prompt-permission-mode fail-on-ask`, and that no secret appears in any recorded command or log line.

## Docs

Update `docs/PIPELINE.md` (Tirion and SonarQube gate sections) to match exactly what you built, including `gh pr checks` as the gate source and the new limits; update `docs/DESIGN.md` layout and configuration.

## Done when

`pnpm typecheck` and `pnpm test` pass. Print a short summary with the test count and anything unverified.
