# Pipeline

Workflow steps, contracts, durability, Tirion fixing, SonarQube gating, and reporting.

## Workflow

- Each target runs one Omega `defineWorkflow` per night, sequentially across targets.
- `containerize` (agent): Reuses the repo's Containerfile/Dockerfile, uses a compose API service's `build.context` and `dockerfile`, or generates a Containerfile in `pods/<repo>/` (`ContainerPlan`); `containerfile` never points at a compose file and `buildImage` rejects `.yml`/`.yaml`.
- `inventory-docs` (tool, parallel with `containerize`): Extracts README/HTML links, `curl` examples, and OpenAPI routes; runs static checks (`DocsInventory`). OpenAPI `$ref`s resolve only to files inside the repository, never URLs; an escaping `$ref` makes the spec a `blocked` finding.
- `probe` (tool, joins 1 and 2): Removes resources labelled for the target, builds the image with the CPU and memory limits, starts the pod, waits for health, runs read-only then mutating probes, checks docs against the live API, captures logs, removes the run's resources (`Findings`). A startup failure's `blocked` finding lists `ContainerPlan.services` and `risks` as evidence, since Bedbug does not start backing services.
- `triage` (agent, conditional on `confirmedCount > 0`): Reads `nodes.probe.content.confirmed`; dedupes and sets severity and root cause.
- `fix` (tool, fallback edge when nothing is confirmed): Drops non-confirmed keys, runs Tirion for findings without an existing PR, opens PRs (`Triage`).
- `report` (tool): Saves the target's report for the Morning Report and web UI; the CLI posts or updates the night's Discord message after all targets.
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
- A night runs from noon to noon: `nightOf` takes the local date of the start time minus 12 hours, so a 01:00 run on 2026-12-21 belongs to night `2026-12-20` and a run restarted after midnight resumes the same night.
- On start, a `running` or `failed` run from the same night with a checkpoint resumes under the same run id; otherwise a new `[a-z0-9]{8}` run id starts.
- Each target run has one `AbortController` that aborts after `limits.targetMinutes`; its signal and deadline reach every step through `StepContext` and kill Podman, `git`, `gh` and Tirion children, gate sleeps and SonarCloud requests. `runNight` waits for every running step (`settled()`) before marking the run and moving on. Failed runs keep checkpoints and finished runs delete them.
- In-flight steps re-run after crashes, so effects record intent in SQLite (`actions`) and check existing state before retrying (at-least-once).
- Finished workflow runs are saved with `SqliteWorkflowRunStore` in `db/workflow-runs.sqlite`.
- Bedbug records live in `db/bedbug.sqlite` (`runs`, `run_findings`, `actions`, `reports`); `run_findings` keeps each run's findings by `(run_id, key)`, and `findingByKey` returns the most recent row.
- `bb run` holds `db/run.lock` (`<pid> <boot id>`, hard-linked from `db/run.lock.<pid>`) so two runs never share `pods/<target>/`; a lock from another boot or a dead pid is stale.
- `inventory-docs` and `report` use `retry: { maxAttempts: 2, backoffMs: 5000 }`; pod build/start/health failures become one `blocked` api finding.

## Scheduling

- An external cron entry runs `bb run` nightly; there is no daemon. The crontab sets `PATH` and `XDG_RUNTIME_DIR` (see README).
- Nights are named after the evening they start (noon to noon, local time).
- Nights that already finished are skipped; failed nights are retried.

## Run Log

- Appends timestamped JSONL events to `runs/<YYYY-MM-DD>-<runId>.jsonl` (night-wide events go to `runs/<YYYY-MM-DD>-night.jsonl`).
- Lines store ids, counts and truncated error messages, plus truncated `tirion pr watch` snapshots during the SonarQube gate; never secrets.
- Cleanup errors log as `cleanup.failed`.
- `runs/` is committed as unattended-run proof; never write secrets or tokens to it.

## Tirion

- `createFix` in `src/fixer.ts` runs the fix step; its prompts live in `src/prompts.ts`.
- Processes triage items highest severity first; only new PR attempts count against `limits.maxFixes` (later new items are `skipped`), while items with an existing PR always go through the gate.
- Skips a new Tirion fix with `not enough time left in this target's budget` when less than `tirionMinutes + gateMinutes` remains before the target's deadline.
- Verifies `findingByKey` is `confirmed`; non-confirmed items are `skipped`.
- Action key `pr:<key>`: reuses a `done` PR URL or checks `gh pr list --repo <owner/repo> --head bedbug/<key> --state all` (reuses open, skips merged/closed), then records intent.
- Creates worktree `git -C pods/<target>/repo worktree add -B bedbug/<key> pods/<target>/worktrees/<key> origin/<branch>` and writes prompt outside it at `<key>.prompt.md`.
- Runs `tirion -C <worktree> --prompt @<prompt-file> --format jsonl --access workspace --prompt-permission-mode fail-on-ask` with `limits.tirionMinutes`.
- Runs via `createShellSubagentProfile` and `CommandSubagentRunner` on `LocalSandbox` with `inheritEnv: false`, passing only `PATH`, `HOME`, `USER`, `LANG`, `TERM`, and `XDG_*`.
- Caps each Tirion timeout at the time left in the target's budget; appends stdout to `runs/tirion/<runId>-<key>.jsonl`; retries once on timeout only when a full `tirionMinutes` remains; failure or clean `git status` yields `tirion_failed`.
- Commits `"Fix <title>"`, pushes `--force-with-lease -u origin bedbug/<key>`, runs `gh pr create --draft --base <branch> --head bedbug/<key>`, and saves URL with `completeAction("pr:<key>", "done", url)`.
- Cleans up with `git worktree remove --force` and deletes the prompt file after the SonarQube gate.
- Unexpected errors before PR creation yield `skipped`; after PR creation they yield `pr_opened`.
- `gh` receives `GITHUB_TOKEN` as `GH_TOKEN`; `git` uses host credentials; `owner/repo` is parsed by `repoSlug` in `src/config.ts` with the same regex that validates target URLs at config load.

## SonarQube Gate

- Checks `gh pr checks <url> --json name,state,bucket,link` at once (after a fix push, only after waiting 30s so the old check is not read), then every 30s up to `limits.gateMinutes` (capped at the target's remaining budget) for checks matching `/sonar/i`.
- Logs best-effort `tirion pr watch --pr <url> --once --full --json` snapshots on each poll.
- Bucket `pass`: runs `gh pr ready <url>` and sets outcome `pr_ready`.
- Bucket `fail` or `cancel`: if `sonarProject` and `SONAR_TOKEN` are set, fetches unresolved SonarCloud PR issues and runs Tirion once in the branch worktree, commits `"Fix SonarQube issues"`, pushes, and re-polls.
- Second failure, or missing `sonarProject`/`SONAR_TOKEN`, yields `gate_failed` with the check link (PR stays draft).
- No Sonar check or still pending at timeout yields `pr_opened` with a reason; Bedbug never merges.

## Morning Report

- `createReport` upserts `{ findings, triage }` into `reports` by `run_id` and returns counts by status, category, and PR outcome.
- `buildMorningReport(db, night)` builds `MorningReport` strictly from SQLite and `runs/<night>-*.jsonl` (falling back to recorded findings for runs without a report row).
- Each confirmed finding carries `firstSeen` (earliest night it was confirmed) and `seenNights` (distinct nights confirmed), from one `confirmedHistory` query joining `run_findings` with `runs`.
- `resolved` lists findings confirmed on the previous night with runs, for targets that finished tonight, whose key has no non-`passed` finding in tonight's run for that target (a key still `blocked` or `unverified` is not fixed); `previousNight` names that night, and the headline adds `N problems from last night are fixed` when it is non-empty.
- `renderMarkdown` reads like GitHub release notes: `# 🌙 Night of <night>`, the headline as a quote, a bold summary line (targets, time window, duration, checks passed), then only non-empty sections: 🚀 Ready for review, 🐛 Bugs found, 📚 Docs drift (tagged `**new**` or `still here since <night>, seen N nights`), ✅ Fixed since last night, 🧪 Needs a human (gate failed, Tirion failed, drafts, with reasons), ⏭️ Saved for another night (skipped fixes with their reason), 🚧 Couldn't check, 🧰 Under the hood (Bedbug mishaps), 📊 Scoreboard (per-target table), the night log path and a deterministic closing line picked from 12.
- Times render in the host's local time zone; reproduction commands and `file:line` locations render in code spans; target-controlled text is Markdown-escaped; empty sections are left out, and a night where targets ran but nothing was found shows one quiet-night line; bold severity and status words stay exact lowercase words for the web UI pills.
- Discord (`deliverDiscord` in `src/discord.ts`): `🌙 **Bedbug · Night of <night>**`, the headline, a one-line count summary (zero counts left out, passed always shown), top items under 🚀 Ready, 🐛 Bugs, 📚 Docs and ✅ Fixed, and a link to `uiUrl`; one message per night under 2000 chars with `allowed_mentions: { parse: [] }` under action key `discord:<night>`: posted once with `?wait=true`, then edited by later runs or `bb report --send` with `PATCH <webhook>/messages/<id>` (keeping the webhook query); a second message is posted only when the edit returns 404 (first message deleted); other edit failures throw without marking the action failed; never leaks the webhook URL.
- Web UI (`bb ui`, default port 4848 on `127.0.0.1`): rejects requests whose `Host` is not allowed and cross-site POSTs with 403; `GET /nights` lists nights (headlines for the 30 most recent, plain links for older ones), `GET /night/<night>` renders a release-style card via `markdown-it` (`html: false`, `linkify: true`) with severity/status words as coloured pills, `POST /night/<night>/send` posts or edits the Discord message, `GET /api/nights/<night>` returns JSON (404 on invalid/missing night); control routes are in `DESIGN.md` (`Commands`).
- Inline light/dark stylesheet only; plain HTML forms with POST/redirect/GET; no client-side JavaScript or external assets.
