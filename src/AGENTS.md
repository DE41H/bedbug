# src

TypeScript source modules executed directly by Node >= 26 with built-in type stripping.

## Files

- `cli.ts`: CLI entry point for `init`, `upgrade`, `run` (holding the boot-aware `db/run.lock`), `report`, and `ui`; prints errors as one line.
- `config.ts`: Loads and validates `config/bedbug.yaml` (including GitHub target URLs and `repoSlug`); parses `config/.env` without putting Bedbug secrets in `process.env`.
- `contracts.ts`: Zod step contracts, finding keys, real-path workspace confinement, and boundary parsing.
- `db.ts`: SQLite schema (`runs`, `run_findings`, `actions`, `reports`) and prepared statements.
- `daemon.ts`: `runNight` loop over targets with a per-target abort signal and deadline, and resume of unfinished runs from checkpoints.
- `runlog.ts`: Append-only JSONL run logger writing to `runs/`.
- `pod.ts`: Rootless Podman image build, pod lifecycle, log capture, and label-filtered cleanup.
- `prober.ts`: Live API probes and documentation verification checks.
- `fetch.ts`: Restricted-egress `node:http`/`node:https` client for documentation links that checks the address it connects to.
- `agents.ts`: Omega workflow definition, steps, and handoff schemas.
- `fixer.ts`: Fix step orchestrating Tirion, pull requests, and the SonarQube gate.
- `reporter.ts`: Report step, Morning Report builder, Markdown renderer, and Discord delivery.
- `server.ts`: Hono web UI bound to `127.0.0.1` that rejects unknown `Host` headers.

## Rules

- No comments in code; use strict TypeScript types and clear names.
- Parse untrusted input and step handoffs with zod at every boundary.
- Never log secrets, tokens, or the Discord webhook URL.
- Run `pnpm typecheck` after changes; do not add tests.
