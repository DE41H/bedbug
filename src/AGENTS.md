# src

TypeScript source modules executed directly by Node >= 26 with built-in type stripping.

## Files

- `cli.ts`: CLI entry point for `init`, `upgrade`, `run`, `report`, and `ui`; prints errors as one line.
- `lock.ts`: Boot-aware `db/run.lock` held by `bb run`; `runningPid` and `lockTakenAt` for the web UI.
- `config.ts`: Loads, validates and atomically saves `config/bedbug.yaml` (including GitHub target URLs and `repoSlug`); parses `config/.env` without putting Bedbug secrets in `process.env`; `saveSecrets` edits allowed secret names.
- `contracts.ts`: Zod step contracts, finding keys and builders, real-path workspace confinement, boundary parsing, and shared helpers (`now`, `clip`, `severityRank`, `parseJson`, `idPattern`).
- `db.ts`: SQLite schema (`runs`, `run_findings`, `actions`, `reports`) and prepared statements.
- `night.ts`: `runNight` loop over targets with a per-target abort signal and deadline, and resume of unfinished runs from checkpoints.
- `runlog.ts`: Append-only JSONL run logger writing to `runs/`.
- `exec.ts`: `execute` subprocess runner, `CommandError`, and `errorMessage`.
- `pod.ts`: Target checkout, rootless Podman image build, pod lifecycle, log capture, and label-filtered cleanup.
- `docs.ts`: Docs inventory: README/HTML links, anchors, `curl` examples, and local and external link checks.
- `prober.ts`: OpenAPI loading and live API probes with verdicts.
- `fetch.ts`: Restricted-egress `node:http`/`node:https` client for documentation links that checks the address it connects to.
- `agents.ts`: Omega workflow definition, steps, and handoff schemas.
- `prompts.ts`: Containerize and triage instructions, Tirion fix and gate prompts, and the PR body.
- `fixer.ts`: Fix step orchestrating Tirion, pull requests, and the SonarQube gate.
- `reporter.ts`: Report step, Morning Report builder, and Markdown renderer.
- `discord.ts`: Discord message builder and webhook delivery.
- `server.ts`: Hono control panel routes bound to `127.0.0.1` that reject unknown `Host` headers and cross-site POSTs.
- `ui.ts`: Control panel layout, stylesheet, `escapeHtml`, and form/report view helpers.

## Rules

- No comments in code; use strict TypeScript types and clear names.
- Parse untrusted input and step handoffs with zod at every boundary.
- Never log secrets, tokens, or the Discord webhook URL.
- Run `pnpm typecheck` after changes; do not add tests.
