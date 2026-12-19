# src

TypeScript source modules executed directly by Node >= 26 with built-in type stripping.

## Files

- `cli.ts`: CLI entry point for `init`, `upgrade`, `run`, `report`, and `ui`.
- `config.ts`: Loads and validates `config/bedbug.yaml` and `config/.env`.
- `contracts.ts`: Zod step contracts, finding keys, and boundary parsing.
- `db.ts`: SQLite schema (`runs`, `findings`, `actions`, `reports`) and prepared statements.
- `daemon.ts`: `runNight` loop over targets and resume of unfinished runs from checkpoints.
- `runlog.ts`: Append-only JSONL run logger writing to `runs/`.
- `pod.ts`: Rootless Podman image build, pod lifecycle, and log capture.
- `prober.ts`: Live API probes and documentation verification checks.
- `fetch.ts`: Restricted-egress HTTP client for documentation links.
- `agents.ts`: Omega workflow definition, steps, and handoff schemas.
- `fixer.ts`: Fix step orchestrating Tirion, pull requests, and the SonarQube gate.
- `reporter.ts`: Report step, Morning Report builder, Markdown renderer, and Discord delivery.
- `server.ts`: Hono web UI bound to `127.0.0.1`.

## Rules

- No comments in code; use strict TypeScript types and clear names.
- Parse untrusted input and step handoffs with zod at every boundary.
- Never log secrets, tokens, or the Discord webhook URL.
- Run `pnpm typecheck` after changes; do not add tests.
