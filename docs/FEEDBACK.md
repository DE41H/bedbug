# Feedback

Running notes for the hackathon feedback form.

## Omega

### What worked

- `defineWorkflow` fan-out and join, and `AgentWorkflowRunner` checkpoints, fit a nightly pipeline.
- The agent `output` option accepts zod schemas.
- Cookbook recipes 39, 41 and 52 map directly onto crash recovery, scheduling and supervising a CLI agent.

### What broke

- Cookbook recipes import from `@omega/core`, while the npm package is `@future-agi/omega-core`, and the README warns that the `@omega/*` npm scope belongs to a third party.
- The durable-runs page does not show how to import `SqliteDurableRunStore`.
- Crash-safe workflows need a hand-written checkpoint saver, and tool calls re-run on resume without a journal (`OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`).

### What's missing

- Typed handoffs between team agents: teams pass text only, and `omega_handoff` takes only `agent` and `reason`.

## Tirion

### What worked

- Headless `--prompt @file --format jsonl` with `--prompt-permission-mode` is easy to supervise.
- `tirion doctor` and the offline `tirion help <topic>` guides answer setup questions without the web.

### What broke

- Its shell sandbox needs unprivileged user namespaces, so inside rootless containers it falls back to best-effort.

### What's missing

- A command to open a pull request (`tirion pr` only has `watch`).

Append notes here as you hit them.
