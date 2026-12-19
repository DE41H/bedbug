# Task: fix thirteen audit findings

Work in this worktree on branch `task/audit-fixes`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md`, `docs/PIPELINE.md` and every file in `src/` first. Rules: no comments in code, strict types, erasable TypeScript, `.ts` imports, DRY, minimal, clear names. Do not add tests. Do not run `pnpm add`; use only Node built-ins and installed packages. `pnpm typecheck` must pass at the end.

Every finding below was verified against the code. Fix each one at its root, in the shared code, with the smallest complete change.

## 1. A target timeout must actually stop the target's work

Omega settles a step on abort even when the step ignores cancellation, so today a timed-out `probe` or `fix` keeps running (Podman builds, Tirion, git pushes) while `runNight` moves on to the next target.

- In `src/daemon.ts`, create one `AbortController` per target run that aborts after `limits.targetMinutes`; pass its signal to the runner as now and also into `buildWorkflow` (add `signal: AbortSignal` to `StepContext`).
- Thread that signal to every long operation: `execute` in `src/pod.ts` takes an optional `signal` and passes it to `execFile` so the child is killed; `checkout`, `buildImage`, `startPod`, `waitHealthy`, `probeApi` (combine with each request timeout using `AbortSignal.any`), `podLogs`, and in `src/fixer.ts` every `git`/`gh` call, the Tirion run (`CommandSubagentRunner.run` accepts `signal`), the gate `sleep` and the SonarCloud `fetch`. Add `signal?: AbortSignal` to `RunOptions`.
- Podman cleanup must never receive the signal: it has to run after an abort.
- In the `step` helper of `src/agents.ts`, keep every running step promise in a set; `buildWorkflow` returns a `settled()` function that waits for all of them (`Promise.allSettled`). `runNight` awaits `settled()` in a `finally` after `runner.run`/`runner.resume`, before marking the run and moving to the next target, so no work from one target overlaps the next.

## 2. The fix step must fit the target's time budget

With defaults the fix step can need about 360 minutes against `targetMinutes: 60`.

- Add `deadline: number` (epoch ms, the moment the target's abort fires) to `StepContext`.
- In `createFix`, before starting a new Tirion fix, skip with reason `not enough time left in this target's budget` when less than `tirionMinutes + gateMinutes` remains. Cap every Tirion timeout and the gate wait at the time remaining. Only retry a Tirion timeout when a full `tirionMinutes` still remains.
- Set `targetMinutes: 120` in `config/bedbug.example.yaml`.

## 3. Secrets must not reach every subprocess

`loadSecrets` calls `process.loadEnvFile`, so `GITHUB_TOKEN`, `SONAR_TOKEN` and `DISCORD_WEBHOOK_URL` end up in `process.env` and are inherited by every `git` and `gh` child.

- In `src/config.ts`, read `config/.env` with `parseEnv` from `node:util`. Return the three Bedbug secrets from the file (falling back to `process.env`), delete those three names from `process.env`, and copy only the other variables (such as the model provider key) into `process.env` when not already set.
- `gh` keeps getting the token only as `GH_TOKEN` through its own `env` option.

## 4. Symlinks must not escape workspace confinement

`confined` in `src/agents.ts` and `resolveInside` in `src/pod.ts` check paths lexically; a repository symlink to `/etc/...` passes and is read or used as a build context.

- Add one shared helper in `src/contracts.ts` that resolves real paths (`realpathSync`; for a path that does not exist yet, the real path of its nearest existing parent plus the rest) for both the root and the candidate, then applies `isWithin`.
- Use it in `confined` (read, list and write tools), `resolveInside`, `findOpenapi`/`loadSpec` and `checkLocalLink` in `src/prober.ts` (a link that resolves outside is `blocked`, as today).

## 5. Findings history must not be overwritten

The `findings` table keys on `key` alone and the upsert moves `run_id`, so an earlier run loses its findings when one comes back.

- Replace it in `src/db.ts` with a new table `run_findings (run_id, key, target, status, severity, title, body, seen_at, PRIMARY KEY (run_id, key))` plus an index on `key`. `upsertFinding` writes per run, `findingsForRun` reads by run, `findingByKey` returns the most recent row by `seen_at`. Drop the unused `FindingRow` fields that no longer exist. Leave an old `findings` table alone if present; just stop using it.

## 6. Compose files are not Containerfiles

The containerize prompt tells the agent to reuse a compose file as `containerfile`, but `buildImage` runs `podman build -f` on it, so compose-only repositories always end up `blocked`.

- Change the instructions: reuse a Containerfile or Dockerfile; when there is only a compose file, read it, and use the API service's `build.context` and `dockerfile` if it has them, otherwise write a Containerfile. `containerfile` must never point at a compose file.
- In `buildImage`, reject a `containerfile` whose name ends in `.yml` or `.yaml` with a clear error (it then becomes the existing `blocked` startup finding).

## 7. Existing pull requests must not use up `maxFixes`

Recurring findings that already have a PR rank first, take the slots, and keep new findings from ever being fixed.

- Count only new PR attempts (calls that reach `openPr`) against `maxFixes`. Items that reuse an existing PR always go through the gate and do not take a slot. An item over the limit is `skipped` with the same reason as today.
- `waitForSonar` checks once before its first sleep, so an already finished gate returns at once.

## 8. Two runs must not overlap

Nothing stops two `bb run` processes from sharing `pods/<target>/repo` and its worktrees.

- In `src/cli.ts` `run`, take a lock file `db/run.lock` with `openSync(path, "wx")` holding the pid. If it exists and that pid is alive (`process.kill(pid, 0)`), print `another bb run is already running (pid N)` and exit 1. If the pid is dead, replace the stale lock. Remove the lock in a `finally`.

## 9. Close the DNS-rebinding gap in the link checker

`safeFetch` in `src/fetch.ts` checks addresses with `lookup()` and then `fetch()` resolves the name again.

- Reimplement the request with `node:http` / `node:https` `request`, passing a `lookup` option that resolves all addresses, refuses the connection if any is blocked, and otherwise hands the checked address to the socket, so the address checked is the address connected to. Keep the same exported types, `isBlockedAddress`, the scheme check, manual redirects (each hop checked), `maxRedirects`, the timeout via `signal`, the `refused`/`failed`/`timeout` reasons, and never read the body. IP-literal hosts are checked before connecting.

## 10. Remove or wire dead configuration

- Remove `schedule` and `targets[].docsPages` from the config schema, `config/bedbug.example.yaml` and the docs (scheduling is an external cron entry).
- Add an optional per-target `egress: boolean` (default `false`) and pass it to `startPod`/`podArgs` instead of the hard-coded `false`.
- `ContainerPlan.services` and `risks`: when startup fails, add them to the `blocked` finding's evidence (one `command` evidence line such as `needs backing services: postgres; risks: ...`), since Bedbug does not start backing services.
- Delete the unused `unfinishedRuns` statement and method from `src/db.ts`.
- Remove the two finished entries (`docsPages`, `ContainerPlan.services`) from `docs/TODO.md`.

## 11. Make the docs match the code

- `docs/PIPELINE.md`: the `report` step saves the report; the CLI posts the Discord message once per night after all targets. Run log lines store ids, counts and truncated error messages (plus truncated `tirion pr watch` snapshots), never secrets.
- `docs/DESIGN.md`: egress only for targets with `egress: true`.
- Update `docs/DESIGN.md`, `docs/PIPELINE.md`, `README.md` and `src/AGENTS.md` for every behaviour, configuration and schema change in this task (budget, lock, `run_findings`, `uiUrl`, cleanup by target, secrets loading, link checker).

## 12. The Discord link must point where the UI really is

The Discord message always links to `http://127.0.0.1:4848`.

- Add optional top-level config `uiUrl` (a URL, default `http://127.0.0.1:4848`). `bb run` and `bb report --send` use it for the Discord link (`bb report` loads the config for this). Document it.

## 13. Clean up resources left by crashed runs

Cleanup only removes resources labelled with the current run id, so a crash followed by a new run id leaks pods, containers, networks and images.

- Generalise `cleanup` in `src/pod.ts` to take a label filter. Before building, `probe` removes everything labelled `bedbug.target=<target>`; after probing it removes the current run's resources as today. The run lock (8) makes this safe.

## Done when

`pnpm typecheck` passes. Print a short summary of what changed per finding and anything you could not do.
