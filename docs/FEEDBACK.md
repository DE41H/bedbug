# Feedback

Running notes for the hackathon feedback form.

## Omega Worked

- `defineWorkflow` fan-out/join and `AgentWorkflowRunner` checkpoints fit a nightly pipeline.
- Agent `output` accepts zod schemas.
- Cookbook recipes 39, 41, and 52 map directly to crash recovery, scheduling, and CLI agent supervision.

## Omega Broke

- Cookbook imports `@omega/core`, while the npm package is `@future-agi/omega-core` (`@omega/*` belongs to a third party).
- The durable-runs page does not show how to import `SqliteDurableRunStore`.
- Crash-safe workflows need a hand-written checkpoint saver, and tool calls re-run on resume without a journal (`OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`).

## Omega Missing

- Typed handoffs between team agents: teams pass text only, and `omega_handoff` takes only `agent` and `reason`.

## Tirion Worked

- Headless `--prompt @file --format jsonl` with `--prompt-permission-mode` is easy to supervise.
- `tirion doctor` and offline `tirion help <topic>` answer setup questions without the web.

## Tirion Broke

- Shell sandbox needs unprivileged user namespaces; inside rootless containers it falls back to best-effort.

## Tirion Missing

- A command to open a pull request (`tirion pr` only has `watch`).
