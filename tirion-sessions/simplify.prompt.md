# Task: simplify and modularise the codebase without changing behaviour

Work in this worktree on branch `task/simplify`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md`, `docs/PIPELINE.md`, `src/AGENTS.md` and every file in `src/` first. Rules from `AGENTS.md`: no comments in code, DRY, clear self-explanatory names, minimal and performant code, strict TypeScript. Do not add tests. Do not run `pnpm add`. `pnpm typecheck` and `pnpm build` must pass at the end (delete `dist/` afterwards).

This run cannot answer permission prompts. Use only plain shell commands: no `$(...)` or backtick substitution, no `for`/`while` loops, no `eval`, no `node -e` or other inline interpreters, and never write outside this worktree. Prefer your file tools. Use `git mv` for renames.

The CLI behaviour, the on-disk formats (SQLite schema, run logs, checkpoints, lock file), the Morning Report text, the Discord message, the web UI and every safety check must stay exactly the same. This is a refactor.

## 1. Delete test-only injection points (the project has no tests)

Nothing in `src/cli.ts` passes these, so they are dead options. Remove them and use the real dependency directly:

- `NightOptions`: `provider`, `operations`, `home` (paths become `runs`, `pods`, `db/...` relative to the working directory as today).
- `agents.ts`: the exported `operations` object, `Operations` type and `WorkflowDeps.operations`; call the imported functions directly.
- `FixOptions`: `run`, `fetch`, `sleep`, `runsDir` (keep the real `defaultRunner` logic, `fetch`, timers `setTimeout` with `signal`, and `runs`).
- `DiscordOptions.fetch`.
- Parameters that are only ever passed their default: e.g. `runsDir` of `buildMorningReport` and `createServer`, `lines` of `podLogs`, `root` of `checkout`/`workspaceDir` if every caller uses `pods`, `checkLink` of `inventoryDocs`, `path` of `openDb`/`loadConfig`/`loadSecrets` if no caller passes one. Grep every caller before removing a parameter.
- Any other export, type, field or branch that nothing uses after this. `noUnusedLocals` catches locals; check exports and object fields by grep.

## 2. One home for each shared helper

These are duplicated today; keep one each:

- `truncate` (fixer.ts) and `clip` (reporter.ts) are identical: keep one `clip(text, length)`.
- `now = () => new Date().toISOString()` in db.ts and prober.ts (and inline in agents.ts): one `now`.
- Severity ranking `Severity.options.indexOf` in fixer.ts and reporter.ts: one `severityRank(severity?: Severity)` returning -1 for undefined.
- `text = z.string().min(1)` in config.ts and contracts.ts: one.
- The id pattern `/^[a-z0-9][a-z0-9-]*$/` in config.ts (target name), pod.ts (`idPattern`) and inside `cleanupLabelPattern`: one exported pattern, with the label pattern built from it.
- `parseJson` in fixer.ts versus ad-hoc `JSON.parse` try/catch elsewhere: one safe parse helper where it is used more than once.

Put these small shared helpers in `src/contracts.ts` (it already holds `parse`, `findingKey` and confinement).

## 3. Split modules by job

- `src/exec.ts` (new): `execute`, `CommandError`, `Output` and `errorMessage` move out of `pod.ts`, which keeps only Podman and checkout code. Update every import.
- `src/lock.ts` (new): the run lock (`acquireLock`, release, boot id, pid liveness) moves out of `cli.ts`; `cli.ts` keeps argument parsing and the commands.
- `src/docs.ts` (new): `inventoryDocs` and everything only it uses (doc file walk, Markdown/HTML scanning, anchors, link classification and checks, curl extraction and `parseCurl`) move out of `prober.ts`. `prober.ts` keeps `probeApi`, OpenAPI loading, probe building and verdicts. Shared finding builders (`finding`, `docsFinding`, `at`) go to `contracts.ts` or stay in whichever module is the only user.
- `src/discord.ts` (new): `discordMessage` and `deliverDiscord` move out of `reporter.ts`; `reporter.ts` keeps `createReport`, `buildMorningReport`, `headline` and `renderMarkdown`. Export from `reporter.ts` only what `discord.ts` and `server.ts` need.
- `src/prompts.ts` (new): all model and Tirion prompt text (`containerizeInstructions`, `triageInstructions` from agents.ts; `fixPrompt`, `gatePrompt`, `prBody`, `details`, `instructions` from fixer.ts).
- Rename `src/daemon.ts` to `src/night.ts` (there is no daemon; it runs one night).

## 4. Smaller simplifications

- `RunStatus`, `ActionKind` and `ActionStatus` in contracts.ts are zod enums that are never parsed: make them plain TypeScript union types.
- `db.ts`: `FindingRow` is only used as `Pick<FindingRow, "body">`; replace it with `{ body: string }` and drop unused row types.
- `server.ts`: derive the `tags` set from `Severity.options`, `CheckStatus.options` and the run status and mishap kind lists instead of repeating the strings, if that needs no new exports beyond one list from reporter.ts; otherwise leave it.
- Collapse wrappers that only forward a call, and inline single-use helpers whose name adds nothing.

## 5. Docs

Update `docs/DESIGN.md` (Layout lists every file in `src/`), `docs/PIPELINE.md` (remove "injects the command runner and fetch for offline tests"; fix file references), `src/AGENTS.md` (file list) and any other doc naming moved code.

## Done when

`pnpm typecheck` and `pnpm build` pass, `grep -rn "daemon.ts\|operations?:" src docs` finds nothing stale, and you print a short per-item summary with line counts before/after (`wc -l src/*.ts`).
