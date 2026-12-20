# Task: harden Bedbug into a working MVP

Work in this worktree on branch `task/mvp-hardening`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md`, `docs/PIPELINE.md`, `README.md` and every file in `src/` first. Rules: no comments in code, strict types, erasable TypeScript, `.ts` imports, DRY, minimal, clear names. Do not add tests. Do not run `pnpm add`; use only Node built-ins and installed packages. `pnpm typecheck` and `pnpm build` must pass at the end (delete `dist/` afterwards).

This run cannot answer permission prompts. Use only plain shell commands: no `$(...)` or backtick substitution, no `for`/`while` loops, no `eval`, no `node -e` or other inline interpreters. Run one simple `grep -rnw <name> src` per symbol, and prefer your file tools for reading and editing.

Every finding below was verified against the code. Fix each one at its root with the smallest complete change.

## 1. OpenAPI `$ref` must not read files outside the repository or URLs

`loadSpec` in `src/prober.ts` confines the spec file, but `SwaggerParser.dereference` then follows `$ref` to any file path or http URL. A spec with `example: { $ref: "../../../config/.env" }` puts Bedbug's secrets into a probe body, the evidence, the Tirion prompt, a PR body and Discord.

- Call `SwaggerParser.dereference(path, { resolve: { http: false, file: { canRead: (file) => isRealWithin(root, file.url) } } })`. `file.url` is an absolute path. In-repository `$ref`s keep working; an escaping `$ref` makes the load fail, which already becomes the `blocked` "OpenAPI file could not be loaded" finding.

## 2. Target git URLs are validated at config load

`repoSlug(context.target.git)` in `src/fixer.ts` runs while building the job, outside the `try`, so a non-GitHub URL fails the whole `fix` step instead of one item.

- In `src/config.ts`, validate `targets[].git` with one shared regex for GitHub https or ssh URLs (the one `repoSlug` uses: `github\.com[:/]owner/repo(.git)?`, anchored to the whole string, allowing `https://github.com/...` and `git@github.com:...` and `ssh://git@github.com/...`). Move `repoSlug` next to it in `src/config.ts` and import it in `src/fixer.ts`, so one regex serves both. Error text: `must be a GitHub https or ssh URL`.

## 3. Cron must work on the first night

The README line `cd ... && bb run >> runs/cron.log 2>&1` fails when `runs/` does not exist yet (the shell opens the file before `bb` starts), and cron's `PATH` (`/usr/bin:/bin`) does not contain the mise-installed `node`, `bb`, `tirion` or `gh`, nor `XDG_RUNTIME_DIR` for rootless Podman.

- `bb init` also creates `runs/` (`mkdirSync`, recursive) in the current directory.
- README Scheduling: show a crontab with `PATH=` and `XDG_RUNTIME_DIR=/run/user/<uid>` lines above `0 1 * * * cd /path/to/bedbug-project && mkdir -p runs && bb run >> runs/cron.log 2>&1`, and one sentence telling the user to put the directories of `node`, `bb`, `tirion`, `gh`, `git` and `podman` (see `command -v`) on that `PATH`.

## 4. The run lock must survive a power cut

`db/run.lock` stores only a pid. After a reboot that pid often belongs to another process, so `isAlive` is true and every later `bb run` exits with "already running". A reader can also see the file empty (between `openSync` and `writeSync`), read pid `0`, and delete a live lock.

- Store `<pid> <boot id>` where boot id is `/proc/sys/kernel/random/boot_id` trimmed (empty string when the file does not exist).
- Write the content to `db/run.lock.<pid>` first, then `linkSync` it to `db/run.lock` (atomic; `EEXIST` when held), then remove the temp file, so the lock is never seen empty.
- The lock is stale when its boot id differs from the current one, or its pid is not alive. Keep the message `another bb run is already running (pid N)`.

## 5. A night runs from noon to noon

`nightOf` uses the local date when `bb run` starts, so a run started at 23:50 that is killed and restarted at 00:10 becomes a new night: every target starts over and the checkpoint is orphaned.

- `nightOf(now)` returns the local date of `now` minus 12 hours. A night is named after the evening it starts, so a 01:00 cron run on 2026-12-21 belongs to night `2026-12-20`. Update the docs (`docs/PIPELINE.md` Durability and Scheduling, README) to say so.

## 6. The SonarQube gate must not read the old check after a fix push

In `src/fixer.ts` `gate`, after `feedBack` pushes "Fix SonarQube issues", round 2 polls at once; GitHub may still report the previous commit's failed check, so the PR becomes `gate_failed` without Sonar re-running.

- From the second round on, wait `pollMs` (through the injected `sleep` with the target signal) before `waitForSonar`.

## 7. The web UI must reject DNS-rebinding requests

`src/server.ts` binds to `127.0.0.1` but accepts any `Host`, so a web page can rebind its domain to 127.0.0.1 and read `/api/nights/*`.

- `createServer(db, allowedHosts, runsDir = "runs")` adds a Hono middleware that answers 403 `Forbidden` when the `Host` header is not in `allowedHosts`.
- `bb ui` passes `127.0.0.1:<port>`, `localhost:<port>` and the host of `uiUrl` from the config (so a reverse proxy named in `uiUrl` keeps working); `bb ui` therefore loads the config.

## 8. Discord shows the latest state of the night

`deliverDiscord` sends once per night; when a later `bb run` the same night retries a failed target, Discord keeps the first, wrong report.

- When the `discord:<night>` action is `done` with a message id, edit that message: `PATCH <webhook>/messages/<id>` (append to the URL path, keep the webhook's query such as `thread_id`, no `wait`), same JSON body. If the edit returns 404 (message deleted), post a new message as today. Do not mark the action `failed` when an edit fails for another reason; throw.
- Return `{ messageId, action: "posted" | "edited" }`; the CLI prints `Posted the Morning Report to Discord.` or `Updated this night's Morning Report on Discord.`
- Update docs: one Discord message per night, posted once and edited by later runs or `bb report --send`; never a second message unless the first was deleted.

## 9. Image builds get resource limits

`podman build` in `src/pod.ts` has no limits, so a heavy build can starve the host.

- `buildArgs` adds `--memory <limits.memory>`, `--cpu-period 100000` and `--cpu-quota <Math.round(limits.cpus * 100000)>`; pass `limits` through `buildImage` (verified to work on rootless Podman 5.7 with cgroups v2). Removing the tagged image already removes its intermediate layers, so nothing else is needed.

## 10. Report times use the host's local time

`clock` in `src/reporter.ts` prints UTC while nights are local dates, so a 01:00 IST run shows `19:30 UTC` under the next night.

- Format with `Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" })` (create the formatter once).

## 11. The UI home page must not rebuild every night's report

`GET /` calls `buildMorningReport` for every night, each reading the run logs.

- Show the headline only for the 30 most recent nights; older nights are listed as plain links.

## 12. Remove needless exports

These are only used inside their own file: `cleanupSteps`, `buildArgs`, `assertPodmanInfo` (pod.ts); `parseCurl`, `checkExternalLink` (prober.ts); `discordMessage`, `codeSpan` (reporter.ts); `usage`, `parseCli` (cli.ts); `newRunId` (daemon.ts); `defaultRunner` (fixer.ts); `isBlockedAddress` (fetch.ts); `RunningPod` (pod.ts). Grep each before removing `export`; also remove any other export you find that nothing imports.

## 13. Docs and ignore files

- `docs/TODO.md`: remove items already done (the `bb` command name; report-date format validation is done, keep only "clear error when no run exists for that night" if it is still missing).
- `.gitignore`: add `db/run.lock` and `db/run.lock.*`.

## 14. Errors print one line, not a stack trace

`main` in `src/cli.ts` lets errors such as a missing `config/bedbug.yaml` escape as an unhandled rejection with a stack trace.

- Catch at the top: print `errorMessage(error)` to stderr and exit 1.

## Done when

`pnpm typecheck` and `pnpm build` pass and every doc (`README.md`, `docs/DESIGN.md`, `docs/PIPELINE.md`, `src/AGENTS.md`, `config/AGENTS.md`, `db/AGENTS.md`) matches the new behaviour. Print a short summary per finding and anything you could not do.
