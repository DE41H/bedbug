# Task: Morning Report, Discord delivery, web UI and the CLI

Work in this worktree on branch `task/report-ui-cli`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md`, `docs/PIPELINE.md` (Morning Report section), then `src/agents.ts` (`ReportStep`, `ReportInput`, `StepContext`), `src/daemon.ts` (`runNight`), `src/fixer.ts` (`createFix`), `src/config.ts`, `src/db.ts`, `src/runlog.ts`. Same rules: no comments in code, strict types, erasable TypeScript, `.ts` imports, DRY, minimal. `hono` and `@hono/node-server` are installed; do not run `pnpm add`. Tests stay offline: no real Discord, model, Podman or network.

The project is aiming for the hackathon's **Best Morning Report** prize, judged as "clear, useful, honest about what went wrong and fun to read". Take care over the wording and layout; the report never invents, upgrades or hides findings.

## `src/reporter.ts`

1. `createReport()` returns a `ReportStep` that stores the target's `{ findings, triage }` in a new `reports(run_id PRIMARY KEY, night, target, body, created_at)` table in `db.ts` (upsert, so a re-run after a crash is harmless) and returns a small JSON summary (counts by status and category, PR outcomes).
2. `buildMorningReport(db, night, nightLogPath?)` → a typed `MorningReport` object built only from SQLite and the run logs: per target the run status (finished, failed, skipped), findings grouped by API and docs with severity, PRs grouped as ready / gate failed / Tirion failed / opened / skipped with links and reasons, blocked and unverified checks, coverage (`passed` counts), and **"What went wrong with Bedbug"**: failed runs with their error lines, resumes after a crash (from `resumed` events in `runs/`), Podman check failures, cleanup errors, skipped targets. Include start/finish times and duration.
3. `renderMarkdown(report)`: one headline sentence at the top that states the night plainly (e.g. how many targets, what broke, what got fixed), then the sections in that order, each item with its copy-paste reproduction command in a code span or its `file:line`. Empty sections say so in a short line instead of disappearing. The tone is calm and a little playful: a short closing line picked deterministically from a small list (seeded by the night string) is enough. No emoji walls, no marketing.
4. `deliverDiscord(report, { webhookUrl, db, fetch, uiUrl })`: action key `discord:<night>`. If `db.getAction` says `done`, do nothing. Otherwise `recordIntent`, then POST to the webhook with `?wait=true` so the message id comes back, store it with `completeAction`. The message fits Discord's limits (2000-character `content`, or embeds within their limits): headline, the top findings and PRs, counts, and a pointer to the full report at the local web UI URL. Escape Discord markdown in untrusted text (finding titles come from target repos), and send `allowed_mentions: { parse: [] }` so a target can never ping anyone. Never log the webhook URL.

## `src/server.ts`

`createServer(db)` returns a Hono app; `serve(app, port)` binds **127.0.0.1 only** with `@hono/node-server`. Routes: `GET /` lists nights (newest first) with a one-line summary each; `GET /night/:night` renders the full Morning Report as HTML; `GET /api/nights/:night` returns the `MorningReport` JSON. Render with `markdown-it` configured with `html: false` and `linkify: true`, so target-controlled text cannot inject HTML; validate the `:night` parameter as `YYYY-MM-DD`. One small inline stylesheet: readable, calm, works in light and dark (`prefers-color-scheme`), clear status colours with text labels (not colour alone), good on a phone. No client-side JavaScript, no external assets.

## `src/cli.ts`

Use `node:util` `parseArgs`. Commands:
- `run`: `loadConfig`, `loadSecrets`, `openDb`, then `runNight` with `createFix({ ... })` and `createReport()`, then `buildMorningReport` and `deliverDiscord` when a webhook is configured (log and continue if delivery fails), and print the Markdown report to stdout. Exit code 0 when every target finished or was skipped, 1 otherwise.
- `report [--night YYYY-MM-DD] [--send]`: rebuild and print the report (default: last night that has runs); `--send` delivers to Discord (still idempotent).
- `ui [--port 4848]`: start the web UI and print its URL.
- A short usage text for anything else.
Keep the `#!/usr/bin/env node`-free style: it runs as `node src/cli.ts` via `pnpm start <command>`.

## Tests

- `reporter.test.ts`: build a report from a temp db seeded with a finished run (API 500 finding with a PR ready, a docs finding with gate failed, an unverified link, passed checks), a failed run and a resumed run; snapshot-style asserts on the Markdown (headline, every section present, reproduction commands, the "what went wrong" section mentions the failure and the resume); Discord payload under 2000 characters, mentions disabled, markdown escaped, second delivery is a no-op, a crash between intent and completion re-sends at most once and records the id.
- `server.test.ts`: `app.request()` for `/`, a night page (assert untrusted `<script>` in a finding title is escaped), the JSON route, and a 404 for a bad night.
- `cli.test.ts`: argument parsing and usage only.

## Docs

Update `docs/PIPELINE.md` Morning Report section and `docs/DESIGN.md` (layout, the `reports` table, `@hono/node-server` in dependencies, CLI commands; remove `bedbug daemon` everywhere if you don't build it, since scheduling is an external cron entry). Update `README.md` quick start to the real commands, and add a cron example line: `0 1 * * * cd /path/to/bedbug && pnpm start run >> runs/cron.log 2>&1`.

## Done when

`pnpm typecheck` and `pnpm test` pass, `pnpm start` with no arguments prints usage. Print a short summary with the test count and a sample of the rendered Markdown report from the test fixture.
