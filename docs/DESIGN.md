# Design

## Scope

Bedbug runs overnight against a list of the user's own API repositories. For each target it boots the API in a rootless Podman pod, probes it, checks its docs against the running API, has Tirion fix confirmed findings in pull requests that only become mergeable once SonarQube passes, and writes a Morning Report to Discord and a local web UI.

Out of scope: npm or container-registry publishing, Slack, email, a standalone HTML report file, hostile or untrusted targets, VM workers, Redis or job queues, blind fuzzing.

## Layout

```text
bedbug/
├── config/
│   ├── bedbug.example.yaml  # example config; local bedbug.yaml is ignored
│   └── .env.example         # secret names; local .env is ignored
├── db/                      # ignored SQLite files and checkpoints
├── pods/<repo>/             # ignored target checkouts, generated container files and fix worktrees
├── runs/                    # committed run logs and Tirion transcripts (runs/tirion/), see PIPELINE.md
├── docs/
├── src/
│   ├── cli.ts               # command entry point: run, report, ui
│   ├── config.ts            # load and validate bedbug.yaml and .env
│   ├── contracts.ts         # zod step contracts, finding keys, boundary parsing
│   ├── db.ts                # SQLite schema and prepared statements
│   ├── daemon.ts            # runNight: one night over all targets, resume of unfinished runs
│   ├── runlog.ts            # append-only JSONL run log in runs/
│   ├── pod.ts               # Podman build, pod lifecycle, logs
│   ├── prober.ts            # API probes and docs checks
│   ├── fetch.ts             # restricted egress client for documentation links
│   ├── agents.ts            # Omega workflow, steps and schemas
│   ├── fixer.ts             # fix step: Tirion, pull requests, SonarQube gate
│   ├── fakes.ts             # offline fakes and a seeded night for tests
│   ├── reporter.ts          # report step, Morning Report, Markdown and Discord delivery
│   └── server.ts            # Hono web UI on 127.0.0.1
└── tirion-sessions/         # prompts given to Tirion, kept as build evidence
```

## Configuration

One YAML file, `config/bedbug.yaml`:

- `targets`: name, GitHub git URL (https or ssh), branch, optional OpenAPI path, optional docs pages to crawl, optional SonarCloud `sonarProject` key.
- `schedule`: cron expression for the nightly run.
- `model`: model used by agent steps.
- `limits`: CPU, memory, pids and time per target (`targetMinutes`), plus optional fix limits: `maxFixes` per run (default 3), `tirionMinutes` per Tirion run (default 20) and `gateMinutes` to wait for SonarQube (default 20).

Secrets live only in `config/.env`: `DISCORD_WEBHOOK_URL`, `GITHUB_TOKEN`, `SONAR_TOKEN` and the model provider key. There is no per-target config file. The fix step gets secrets through `createFix` options: `GITHUB_TOKEN` goes to `gh` as `GH_TOKEN` and `SONAR_TOKEN` only to the SonarCloud API. Neither reaches Tirion or the run log.

## Dependencies

Node >= 22.18 runs `src/*.ts` directly with built-in type stripping; `tsc` only typechecks.

Runtime packages:

- `@future-agi/omega-core`: agent workflow and runner.
- `zod`: handoff schemas.
- `yaml`: config.
- `markdown-it`, `cheerio`: README and HTML parsing.
- `@apidevtools/swagger-parser`: OpenAPI parsing.
- `hono`, `@hono/node-server`: web UI and its Node HTTP server.

Node built-ins cover HTTP (`fetch`), SQLite (`node:sqlite`), subprocesses for Podman, Tirion and `gh` (`node:child_process`), and CLI arguments (`node:util` `parseArgs`).

Add each package only when the feature using it lands. Never install anything from the `@omega/*` npm scope: it belongs to an unrelated third party, even though Omega's cookbook uses that name internally.

## Commands

Run with `pnpm start <command>` (`node src/cli.ts`):

- `run`: run tonight's workflow for every target, build the Morning Report, post it to Discord when `DISCORD_WEBHOOK_URL` is set (a delivery failure is logged and does not stop the run) and print it as Markdown. Exits 0 when every target finished or was skipped, 1 otherwise.
- `report [--night YYYY-MM-DD] [--send]`: rebuild and print a night's report, by default the latest night with runs; `--send` posts it to Discord, still at most once per night.
- `ui [--port 4848]`: serve the web UI on `127.0.0.1`.

Anything else prints usage. There is no daemon: scheduling is an external cron entry.

## Isolation

Targets are the user's own repositories, so rootless Podman is defense in depth, not a boundary against hostile code.

- Fail if Podman is running as root.
- One pod and network per target, never shared with Bedbug.
- No privileged mode, host namespaces, devices, Podman socket or host environment passthrough.
- Drop capabilities, keep seccomp and SELinux, set `no-new-privileges`.
- No volume mounts: the code is baked into the image; generated container files live in `pods/<repo>/generated/`.
- Set CPU, memory, pids and time limits.
- Publish the API on `127.0.0.1` only, on an ephemeral port.
- Use an internal network unless the target config allows egress.
- Documentation URL checks reject loopback, private, link-local and metadata addresses after DNS resolution and on each redirect.
- `.env` files and credentials never enter build contexts.
- Remove only resources labelled for the run.
- Stop pods before removing them.

Tirion runs on the host in a git worktree of the target repo with its own shell sandbox. Inside containers without user namespaces it needs `--shell-sandbox best-effort`.

## Decisions

- **Omega for orchestration, SQLite for records.** Omega runs the workflow and recovers it after a crash. SQLite holds Bedbug's own targets, runs, findings and actions.
- **Deterministic checks first.** Links, files, anchors, HTTP status and OpenAPI comparisons are checked in code. Models are used only where judgement is needed: containerizing and triage.
- **Only confirmed findings reach Tirion.** `unverified` and `blocked` checks are reported, never fixed.
- **Bedbug never merges.** It marks a PR ready for review only after the SonarQube gate passes.
- **Two outputs.** A Discord webhook message and the local web UI.
- **License.** Apache-2.0.
