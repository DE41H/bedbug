# db

Runtime SQLite databases and crash-recovery checkpoints (gitignored).

## Files

- `bedbug.sqlite`: Main WAL-mode SQLite database opened by `src/db.ts`.
- `bedbug.sqlite-wal`: Write-Ahead Log with recent writes not yet checkpointed.
- `bedbug.sqlite-shm`: Shared Memory index coordinating concurrent `-wal` access.
- `workflow-runs.sqlite`: Omega store for finished workflow runs.
- `checkpoints/<runId>.json`: Atomic Omega checkpoints for crash recovery; deleted on finish.
- `.gitkeep`: Keeps `db/` tracked in git.

## Tables

- `runs`: One row per `(night, target)` with status and timestamps.
- `run_findings`: Findings per `(run_id, key)` with target, status, severity, title, body, and `seen_at`; indexed by `key` (an older `findings` table is left unused).
- `run.lock`: Holds `<pid> <boot id>` of the running `bb run`, hard-linked from `run.lock.<pid>`; removed when it ends, replaced when that pid is dead or the boot id differs.
- `actions`: Idempotency log for external effects (`pr:<key>`, `discord:<night>` holding the night's Discord message id).
- `reports`: Per-run `{ findings, triage }` payload for the Morning Report and web UI.

## Rules

- Do not edit or commit runtime database or checkpoint files.
- Keep `bedbug.sqlite`, `-wal`, and `-shm` together when inspecting or backing up.
