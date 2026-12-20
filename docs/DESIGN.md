# Design

Architecture, configuration, isolation, and key decisions for Bedbug.

## Scope

- Runs overnight against the user's own API repositories, booting each in rootless Podman.
- Probes the API, checks docs against the live API, and has Tirion open PRs for confirmed findings.
- Marks PRs ready only after SonarQube passes; posts a Morning Report to Discord and the local web UI.
- Packages the host-side CLI as the `bb` binary for the `@de41h/bedbug` npm release.
- Out of scope: Slack, email, standalone HTML files, hostile targets, VM workers, Redis/queues, blind fuzzing.

## Layout

- `config/`: `bedbug.example.yaml` and `.env.example` (local `bedbug.yaml` and `.env` are gitignored).
- `bb init`: Copies the packaged config and secrets examples into `config/` under the current working directory without overwriting existing files, and creates `runs/`.
- `db/`: Gitignored SQLite databases and crash-recovery checkpoints.
- `pods/<repo>/`: Gitignored target checkouts, generated container files, and fix worktrees.
- `runs/`: Committed JSONL run logs and Tirion transcripts (`runs/tirion/`).
- `docs/`: Project documentation and `AGENTS.md` index.
- `tirion-sessions/`: Prompts given to Tirion as build evidence.
- `src/cli.ts`: CLI entry point for `init`, `upgrade`, `run`, `report`, and `ui`.
- `src/lock.ts`: Boot-aware `db/run.lock` for `bb run`.
- `src/config.ts`: Loads and validates `config/bedbug.yaml` and `config/.env`.
- `src/contracts.ts`: Zod step contracts, finding keys and builders, boundary parsing, and small shared helpers.
- `src/db.ts`: SQLite schema and prepared statements.
- `src/night.ts`: `runNight` loop over all targets and resume of unfinished runs.
- `src/runlog.ts`: Append-only JSONL run logger writing to `runs/`.
- `src/exec.ts`: Subprocess runner and command errors.
- `src/pod.ts`: Checkout, Podman build, pod lifecycle, and logs.
- `src/docs.ts`: Docs inventory: links, anchors, `curl` examples, and link checks.
- `src/prober.ts`: OpenAPI loading and live API probes.
- `src/fetch.ts`: Restricted-egress HTTP client for documentation links.
- `src/agents.ts`: Omega workflow, steps, and schemas.
- `src/prompts.ts`: Model instructions and Tirion prompts.
- `src/fixer.ts`: Fix step orchestrating Tirion, pull requests, and the SonarQube gate.
- `src/reporter.ts`: Report step, Morning Report builder, and Markdown.
- `src/discord.ts`: Discord message and webhook delivery.
- `src/server.ts`: Hono web UI bound to `127.0.0.1`.

## Configuration

- `config/bedbug.yaml` defines `targets`, `model`, optional `uiUrl`, and `limits`; scheduling is an external cron entry.
- `targets`: `name`, GitHub git URL (`https://github.com/owner/repo`, `git@github.com:owner/repo` or `ssh://git@github.com/owner/repo`, validated at load), `branch`, optional `openapi` path, optional `sonarProject`, optional `egress` (default `false`).
- `model`: Model identifier used by agent steps.
- `uiUrl`: Web UI address used for the Discord report link (default `http://127.0.0.1:4848`).
- `limits`: CPU, memory, pids, `targetMinutes` (the whole budget of one target; example 120), `maxFixes` (new PR attempts per run, default 3), `tirionMinutes` (default 20), and `gateMinutes` (default 20).
- Secrets live only in `config/.env`: `DISCORD_WEBHOOK_URL`, `GITHUB_TOKEN`, `SONAR_TOKEN`, and the model provider key.
- `config/.env` is parsed with `parseEnv`; the three Bedbug secrets are returned to the CLI and removed from `process.env`, so `git`, `gh` and Tirion never inherit them; other variables are copied into `process.env` when unset.
- `GITHUB_TOKEN` is passed only to `gh` as `GH_TOKEN`; `SONAR_TOKEN` is passed only to the SonarCloud API; neither reaches Tirion or logs.

## Dependencies

- Node >= 26 runs the compiled npm package; `prepack` builds JavaScript and the package exposes the `bb` executable.
- `pnpm dev <command>` runs the TypeScript source during development; npm installs the compiled CLI package.
- `@future-agi/omega-core`: Agent workflow and runner (never install `@omega/*`, which is an unrelated third party).
- `zod`: Step handoff schemas and boundary validation.
- `yaml`: Config parsing.
- `markdown-it` and `cheerio`: README and HTML parsing.
- `@apidevtools/swagger-parser`: OpenAPI parsing.
- `hono` and `@hono/node-server`: Web UI and HTTP server.
- Node built-ins handle `fetch`, SQLite (`node:sqlite`), subprocesses (`node:child_process`), and CLI flags (`node:util` `parseArgs`).
- Add packages only when the feature using them lands.

## Commands

- `bb init`: Creates `config/bedbug.yaml` and `config/.env` in the current directory when absent, and `runs/`.
- `bb upgrade`: Runs `npm install --global @de41h/bedbug@latest`; only upgrades an npm-global installation.
- `bb run`: Takes `db/run.lock` holding `<pid> <boot id>` (written to `db/run.lock.<pid>` and hard-linked into place, so it is never seen empty; exits 1 with `another bb run is already running (pid N)` while that pid is alive in the current boot, replaces a stale lock), runs tonight's workflow, prints Markdown report, posts or updates the night's Discord message after all targets if configured (delivery failure does not stop the run), exits 0 if all targets finished or skipped.
- `bb report [--night YYYY-MM-DD] [--send]`: Rebuilds and prints a night's report (default latest night); `--send` posts the night's Discord message or edits the existing one, linking to `uiUrl` from the config; a night with no runs prints `No runs recorded for <night>.` to stderr and exits 1 without sending.
- A missing `config/bedbug.yaml` fails with `config/bedbug.yaml not found; run bb init first`.
- `bb ui [--port 4848]`: Serves the web UI on `127.0.0.1`, accepting only the `Host` values `127.0.0.1:<port>`, `localhost:<port>` and the host of `uiUrl` (others get 403); loads the config.
- Errors print one line to stderr and exit 1.
- Configuration, database, run logs, and target workspaces are resolved relative to the current working directory, not the global npm installation.
- No daemon exists; scheduling uses an external cron entry.

## Isolation

- Fail if Podman is running as root; rootless Podman is defense in depth, not a boundary against hostile code.
- One pod and internal network per target (egress only for targets with `egress: true`), never shared with Bedbug.
- No privileged mode, host namespaces, devices, Podman socket, or host env passthrough.
- Drop capabilities, keep seccomp and SELinux, set `no-new-privileges`.
- No volume mounts; code is baked into the image and generated files live in `pods/<repo>/generated/`.
- Enforce CPU, memory, pids, and time limits (image builds get the CPU and memory limits too); publish the API only on `127.0.0.1` with an ephemeral port.
- Doc URL checks reject loopback, private, link-local, and metadata addresses on each redirect; the request's own `lookup` refuses a name if any resolved address is blocked and connects only to a checked address, and IP-literal hosts are checked before connecting.
- Workspace confinement (agent file tools, build files and contexts, OpenAPI files and their `$ref`s, local doc links) compares real paths, so symlinks cannot escape the repository; OpenAPI `$ref`s never fetch URLs.
- The web UI rejects requests whose `Host` is not an allowed host, blocking DNS rebinding.
- `.env` files and credentials never enter build contexts.
- Stop pods before removing them; before building, remove everything labelled `bedbug.target=<target>` (leftovers of crashed runs; safe because of the run lock), and after probing remove the run's own resources. Cleanup never receives the target's abort signal.
- Tirion runs on the host in a git worktree with its own shell sandbox (`--shell-sandbox best-effort` inside containers without user namespaces).

## Decisions

- Omega orchestrates workflows and crash recovery; SQLite stores runs, per-run findings (`run_findings`), actions, and reports.
- Deterministic code checks run first; models handle only containerizing and triage.
- Only `confirmed` findings reach Tirion; `unverified` and `blocked` checks are report-only.
- Bedbug never merges; PRs are marked ready only after SonarQube passes.
- Two outputs only: Discord webhook message and local web UI.
- Licensed under Apache-2.0.
