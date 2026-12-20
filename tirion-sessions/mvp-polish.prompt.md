# Task: polish issues found in the end-to-end smoke run

Work in this worktree on branch `task/mvp-hardening`; the uncommitted changes from the previous task are intended, keep them. Do not commit. Read `AGENTS.md`, `src/cli.ts`, `src/config.ts`, `src/reporter.ts` and `docs/` first. Rules: no comments in code, strict types, DRY, minimal, clear names. Do not add tests. Use only plain shell commands (no `$(...)`, loops, `eval` or inline interpreters) and never write outside this worktree. `pnpm typecheck` and `pnpm build` must pass at the end (delete `dist/` afterwards).

These were seen in a real run against a demo API.

## 1. "2 fixs are ready for review"

`plural(count, word)` in `src/reporter.ts` appends `s`, so the headline and Discord message say `fixs`. Give `plural` an optional plural form (`plural(count, "fix", "fixes")`) and use it wherever `fix` is pluralised.

## 2. `bb report --night` for a night with no runs prints an empty report and exits 0

In `src/cli.ts`, when the requested night has no runs (`db.runsForNight(night)` is empty), print `No runs recorded for <night>.` to stderr and exit 1 without sending anything. Remove the matching item from `docs/TODO.md` and mention the behaviour in `docs/DESIGN.md` Commands.

## 3. Missing config prints a raw ENOENT

`loadConfig` throws `ENOENT: no such file or directory, open 'config/bedbug.yaml'`. When the file does not exist, throw `config/bedbug.yaml not found; run bb init first` instead (use the actual path argument in the message).

## Done when

`pnpm typecheck` and `pnpm build` pass and the docs match. Print a short summary.
