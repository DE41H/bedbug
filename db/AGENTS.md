# db

Runtime SQLite databases and crash-recovery checkpoints for Bedbug. These files are gitignored (`.gitignore` ignores `db/*.sqlite*` and `db/checkpoints/`).

## Files

- `bedbug.sqlite`: Main SQLite database opened by `src/db.ts` (`openDb`). Uses WAL mode and holds four tables:
  - `runs`: one row per `(night, target)` with status and timestamps.
  - `findings`: findings keyed by stable hash, with status, severity, title, JSON body, and `first_seen`/`last_seen`.
  - `actions`: idempotency log for external effects (`pr:<key>`, `discord:<night>`).
  - `reports`: per-run `{ findings, triage }` payload used for the Morning Report and web UI.
- `bedbug.sqlite-wal`: SQLite Write-Ahead Log containing recent writes not yet checkpointed into `bedbug.sqlite`.
- `bedbug.sqlite-shm`: SQLite Shared Memory index coordinating concurrent access to the `-wal` file.
- `workflow-runs.sqlite`: Omega `SqliteWorkflowRunStore` for finished workflow runs.
- `checkpoints/<runId>.json`: Atomic Omega checkpoints written during in-flight runs for crash recovery; deleted when a run finishes.
- `.gitkeep`: Keeps this directory tracked in git.

## Notes

- Do not edit or commit runtime database or checkpoint files.
- Keep `bedbug.sqlite`, `-wal`, and `-shm` together when inspecting or backing up the database.
