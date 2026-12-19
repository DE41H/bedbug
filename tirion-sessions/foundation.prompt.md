# Task: pipeline foundation (contracts, config, database, run log)

Work in this worktree on branch `task/foundation`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md` and `docs/PIPELINE.md` first and follow them strictly (no comments in code, strict types, minimal code, DRY). Node >= 22.18 runs `src/*.ts` directly with type stripping, so use only erasable TypeScript syntax (no enums, namespaces or parameter properties) and import local files with the `.ts` extension.

## Build

1. Add runtime dependencies with `pnpm add zod@^4 yaml`. Nothing else.
2. `src/contracts.ts`: zod schemas plus inferred types (`z.infer`) for everything in the PIPELINE.md Contracts section: `CheckStatus`, `Severity`, `Evidence`, `Finding`, `TriageItem`. Also define the step outputs:
   - `ContainerPlan`: `target`, `source` (`"existing" | "generated"`), `containerfile` (path relative to the target workspace), `buildContext`, `port` (int), `healthPath`, `env` (record of non-secret strings), `services` (string array), `risks` (string array).
   - `DocsInventory`: `target`, `links` (url, source file, line, kind `"local" | "anchor" | "external"`), `examples` (method, path, optional body, source file, line, raw text), `openapiPath` (optional), `checks` (array of `Finding`).
   - `Findings`: `target`, `findings` (array of `Finding`).
   - `Triage`: `target`, `items` (array of `TriageItem`).
   Every step output carries `schemaVersion: z.literal(1)`, `runId` and `target`; share that envelope instead of repeating it. Export `findingKey(target, category, location, signature)` returning the first 16 hex chars of a sha256 (`node:crypto`). Export a `parse` helper that takes a schema and unknown input and throws an error naming the schema on failure, so every tool-step boundary uses one function.
3. `src/config.ts`: `loadConfig(path = "config/bedbug.yaml")` reads and validates the YAML with zod, matching `config/bedbug.example.yaml` exactly (`schedule`, `model`, `limits: { cpus, memory, pids, targetMinutes }`, `targets: [{ name, git, branch, openapi?, docsPages? }]`; target names must be unique and match `^[a-z0-9][a-z0-9-]*$` because they become directory and pod names). `loadSecrets(path = "config/.env")` uses `process.loadEnvFile` when the file exists and returns `{ discordWebhookUrl?, githubToken?, sonarToken? }` from the environment; it never logs values.
4. `src/db.ts`: `openDb(path = "db/bedbug.sqlite")` with `node:sqlite` `DatabaseSync`, creating the parent folder, enabling WAL and creating the schema if absent. Tables:
   - `runs(id TEXT PRIMARY KEY, night TEXT, target TEXT, status TEXT, started_at TEXT, finished_at TEXT)` with a unique index on `(night, target)`;
   - `findings(key TEXT PRIMARY KEY, target TEXT, run_id TEXT, status TEXT, severity TEXT, title TEXT, body TEXT, first_seen TEXT, last_seen TEXT)` where `body` is the finding JSON;
   - `actions(key TEXT PRIMARY KEY, kind TEXT, status TEXT, result TEXT, updated_at TEXT)` for at-least-once external effects (`kind` is `"pr" | "discord"`, `status` is `"intent" | "done" | "failed"`).
   Return a small typed object of functions built on prepared statements: `startRun`, `finishRun`, `runFor(night, target)`, `unfinishedRuns()`, `upsertFinding` (keeps `first_seen`, updates `last_seen`), `findingsForRun`, `recordIntent(key, kind)` (no-op if the row exists), `completeAction(key, status, result)`, `getAction(key)`. Status columns use the literal unions from contracts, not free strings.
5. `src/runlog.ts`: `createRunLog(runId, night, dir = "runs")` returns `{ write(event: string, data?: Record<string, unknown>): void }` that appends one JSON line `{ at: ISO timestamp, runId, event, ...data }` to `runs/<night>-<runId>.jsonl` synchronously, so a crash never loses an earlier line.
6. Tests with `node:test` and `node:assert/strict` next to the code as `src/*.test.ts`, using temporary directories (`fs.mkdtempSync` in `os.tmpdir()`): contracts round-trip and rejection, `findingKey` stability, config validation (good file, duplicate target names, bad name), db behaviour including reopening the same file and `recordIntent` idempotency, run log appending across two writers. Make sure `pnpm test` actually discovers and runs the `.ts` tests (adjust the `test` script glob if Node's default pattern misses them).
7. Update `docs/DESIGN.md` Layout to add `contracts.ts` and `runlog.ts` with one line each, and the Dependencies list if anything differs.

## Done when

`pnpm typecheck` and `pnpm test` both pass, and you have printed a short summary with the test count.
