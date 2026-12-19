# docs

Index of Bedbug documentation.

## Files

- `DESIGN.md`: Scope, repository layout, configuration, dependencies, CLI commands, isolation rules, and architectural decisions.
- `PIPELINE.md`: Omega workflow steps, zod contracts, crash durability, scheduling, run logs, Tirion fixing, SonarQube gate, and Morning Report delivery.
- `DEMO.md`: 3-minute demo shot list and hackathon submission checklist.
- `FEEDBACK.md`: Running hackathon feedback notes for Omega and Tirion.
- `TODO.md`: Prioritized product, distribution, web UI, and workflow follow-ups.

## Where to Find What

- Runtime config and secrets: `DESIGN.md` (`Configuration`) and `../config/AGENTS.md`.
- SQLite tables, WAL files, and checkpoints: `PIPELINE.md` (`Durability`) and `../db/AGENTS.md`.
- Podman isolation rules: `DESIGN.md` (`Isolation`).
- Step handoffs and schemas: `PIPELINE.md` (`Workflow`, `Contracts`).
- Tirion PR flow and SonarQube gate: `PIPELINE.md` (`Tirion`, `SonarQube gate`).
- Discord and web UI reporting: `PIPELINE.md` (`Morning Report`).
