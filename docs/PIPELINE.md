# Pipeline

Workflow steps, contracts, durability, Tirion fixing, SonarQube gating, and reporting.

## Workflow

- Each target runs one Omega `defineWorkflow` per night, sequentially across targets.
- `containerize` (agent): Reuses the repo's Containerfile/Dockerfile/compose file or generates one in `pods/<repo>/` (`ContainerPlan`).
- `inventory-docs` (tool, parallel with `containerize`): Extracts README/HTML links, `curl` examples, and OpenAPI routes; runs static checks (`DocsInventory`).
- `probe` (tool, joins 1 and 2): Builds and starts the pod, waits for health, runs read-only then mutating probes, checks docs against the live API, captures logs (`Findings`).
- `triage` (agent, conditional on `confirmedCount > 0`): Reads `nodes.probe.content.confirmed`; dedupes and sets severity and root cause.
- `fix` (tool, fallback edge when nothing is confirmed): Drops non-confirmed keys, runs Tirion for findings without an existing PR, opens PRs (`Triage`).
- `report` (tool): Builds the Morning Report, posts to Discord, and stores it for the web UI.
- Agent steps return `{ agentId, content, ... }` with JSON text in `content`; tool steps return `{ name, ok, content }`.
- Join tool steps receive `{ inputs: [...] }` in edge declaration order; `probe` picks inputs by shape.
- `buildWorkflow` registers tool steps on its own `OmegaRuntime`; `defineTeam` is unused because teams pass text only.

## Contracts

- Agent steps pass a draft schema to `structuredOutput`; the next step wraps the envelope and parses with zod so invalid output fails that step.
- Tool steps parse inputs with zod at every boundary; every payload carries `schemaVersion: 1`, `runId`, and `target`.
- `CheckStatus`: `"confirmed" | "unverified" | "blocked" | "passed"` (`passed` tracks coverage).
- `Severity`: `"low" | "medium" | "high" | "critical"`.
- `Evidence`: `{ kind, summary, location?, request?, response?, observedAt }` with `kind` in `http | openapi | file | link | log | command`.
- `Finding`: `{ key, category, status, severity?, title, evidence, reproduction? }` with `category` in `api | docs`.
- `TriageItem`: `{ findingKey, severity, rootCause, fix: { outcome, prUrl?, reason? } }` with `outcome` in `pr_opened | pr_ready | gate_failed | tirion_failed | skipped`.
- Finding `key` is a stable hash of target, category, location, and failure signature so already-fixed or open-PR findings are not retried.
- Only `confirmed` findings go to Tirion; `unverified` and `blocked` stay report-only.
- Treat target content and model output as untrusted data; allowlist commands, URLs, and container options before use.

## Durability

- Uses `AgentWorkflowRunner` with `journal: false`; Bedbug enforces idempotency itself.
- On `workflow.checkpointed`, writes checkpoints atomically (temp file then rename) to `db/checkpoints/<runId>.json`.
- On start, a `running` or `failed` run from the same night with a checkpoint resumes under the same run id; otherwise a new `[a-z0-9]{8}` run id starts.
- Each target run aborts after `limits.targetMinutes`; failed runs keep checkpoints and finished runs delete them.
- In-flight steps re-run after crashes, so effects record intent in SQLite (`actions`) and check existing state before retrying (at-least-once).
- Finished workflow runs are saved with `SqliteWorkflowRunStore` in `db/workflow-runs.sqlite`.
- Bedbug records live in `db/bedbug.sqlite` (`runs`, `findings`, `actions`, `reports`).
- `inventory-docs` and `report` use `retry: { maxAttempts: 2, backoffMs: 5000 }`; pod build/start/health failures become one `blocked` api finding.

## Scheduling

- An external cron entry runs `pnpm start run` nightly; there is no daemon.
- Nights that already finished are skipped; failed nights are retried.

## Run Log

- Appends timestamped JSONL events to `runs/<YYYY-MM-DD>-<runId>.jsonl` (night-wide events go to `runs/<YYYY-MM-DD>-night.jsonl`).
- Step lines store ids and counts only, except truncated `tirion pr watch` snapshots during the SonarQube gate.
- Cleanup errors log as `cleanup.failed`.
- `runs/` is committed as unattended-run proof; never write secrets or tokens to it.

## Tirion

- `createFix` in `src/fixer.ts` injects the command runner and `fetch` for offline tests.
- Processes triage items highest severity first up to `limits.maxFixes`; remaining items are `skipped`.
- Verifies `findingByKey` is `confirmed`; non-confirmed items are `skipped`.
- Action key `pr:<key>`: reuses a `done` PR URL or checks `gh pr list --repo <owner/repo> --head bedbug/<key> --state all` (reuses open, skips merged/closed), then records intent.
- Creates worktree `git -C pods/<target>/repo worktree add -B bedbug/<key> pods/<target>/worktrees/<key> origin/<branch>` and writes prompt outside it at `<key>.prompt.md`.
- Runs `tirion -C <worktree> --prompt @<prompt-file> --format jsonl --access workspace --prompt-permission-mode fail-on-ask` with `limits.tirionMinutes`.
- Runs via `createShellSubagentProfile` and `CommandSubagentRunner` on `LocalSandbox` with `inheritEnv: false`, passing only `PATH`, `HOME`, `USER`, `LANG`, `TERM`, and `XDG_*`.
- Appends Tirion stdout to `runs/tirion/<runId>-<key>.jsonl`; retries once on timeout only; failure or clean `git status` yields `tirion_failed`.
- Commits `"Fix <title>"`, pushes `--force-with-lease -u origin bedbug/<key>`, runs `gh pr create --draft --base <branch> --head bedbug/<key>`, and saves URL with `completeAction("pr:<key>", "done", url)`.
- Cleans up with `git worktree remove --force` and deletes the prompt file after the SonarQube gate.
- Unexpected errors before PR creation yield `skipped`; after PR creation they yield `pr_opened`.
- `gh` receives `GITHUB_TOKEN` as `GH_TOKEN`; `git` uses host credentials; `owner/repo` is parsed from the https or ssh GitHub URL.

## SonarQube Gate

- Polls `gh pr checks <url> --json name,state,bucket,link` every 30s up to `limits.gateMinutes` for checks matching `/sonar/i`.
- Logs best-effort `tirion pr watch --pr <url> --once --full --json` snapshots on each poll.
- Bucket `pass`: runs `gh pr ready <url>` and sets outcome `pr_ready`.
- Bucket `fail` or `cancel`: if `sonarProject` and `SONAR_TOKEN` are set, fetches unresolved SonarCloud PR issues and runs Tirion once in the branch worktree, commits `"Fix SonarQube issues"`, pushes, and re-polls.
- Second failure, or missing `sonarProject`/`SONAR_TOKEN`, yields `gate_failed` with the check link (PR stays draft).
- No Sonar check or still pending at timeout yields `pr_opened` with a reason; Bedbug never merges.

## Morning Report

- `createReport` upserts `{ findings, triage }` into `reports` by `run_id` and returns counts by status, category, and PR outcome.
- `buildMorningReport(db, night, runsDir)` builds `MorningReport` strictly from SQLite and `runs/<night>-*.jsonl` (falling back to recorded findings for runs without a report row).
- `renderMarkdown` outputs: headline, timing/coverage table, confirmed API findings, confirmed Docs findings, PR outcomes, blocked/unverified checks, Bedbug errors/resumes/skips, and a deterministic closing line.
- Reproduction commands and `file:line` locations render in code spans; target-controlled text is Markdown-escaped; empty sections note emptiness in one line.
- Discord (`deliverDiscord`): posts one message under 2000 chars with `?wait=true` and `allowed_mentions: { parse: [] }` under action key `discord:<night>`; never re-sends when `done` and never leaks the webhook URL.
- Web UI (`pnpm start ui`, default port 4848 on `127.0.0.1`): `GET /` lists nights, `GET /night/<night>` renders HTML via `markdown-it` (`html: false`, `linkify: true`), `GET /api/nights/<night>` returns JSON (404 on invalid/missing night).
- Inline light/dark stylesheet only; no client-side JavaScript or external assets.
