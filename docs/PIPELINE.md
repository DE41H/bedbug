# Pipeline

## Workflow

Each target gets one Omega workflow per night, built with `defineWorkflow` from `@future-agi/omega-core`. Steps are `inputStep`, `agentStep`, `toolStep` and `outputStep`; edges fan out and join, and steps run in supersteps. Targets run one after another.

1. `containerize` (agent step, model): reuse the repo's Containerfile, Dockerfile or compose file, else generate one into `pods/<repo>/`. Output: `ContainerPlan`.
2. `inventory-docs` (tool step, no model, parallel with 1): extract README and HTML links, `curl` examples and OpenAPI routes; run static checks (missing local files, broken anchors, external link status). Output: `DocsInventory`.
3. `probe` (tool step, joins 1 and 2): build the image, start the pod, wait for health, run read-only probes before mutating ones, verify docs examples against the live API and OpenAPI, capture logs. Output: `Findings`.
4. `triage` (agent step, model): dedupe, set severity and root cause for confirmed findings only. Skipped when nothing is confirmed. Output: draft `{ findingKey, severity, rootCause }` items.
5. `fix` (tool step): drop triage items whose key is not a confirmed finding of the run; for each remaining one without an existing PR, run Tirion and open a PR. Output: `Triage`.
6. `report` (tool step): build the Morning Report, post it to Discord, store it for the web UI.

How data moves between steps in Omega 1.5:

- A step's output is the raw step result: an agent step gives `{ agentId, content, ... }` with its answer as a JSON string in `content`, a tool step gives `{ name, ok, content }`.
- A tool step with several incoming edges receives `{ inputs: [...] }`, one raw result per edge in declaration order. `probe` picks the agent answer and the `inventory-docs` result out of it by shape.
- `probe` → `triage` is conditional (`output.content.confirmedCount > 0`) and `probe` → `fix` is a `fallback` edge, so triage and its model call are skipped when nothing is confirmed.
- `triage` reads only the confirmed findings with `inputFrom: "nodes.probe.content.confirmed"`.
- Agent and tool steps are inline in the workflow; `buildWorkflow` registers the tool steps on its own `OmegaRuntime`.

`defineTeam` is not used. Omega teams are strictly sequential and pass only text between agents, and the `omega_handoff` tool carries only `agent` and `reason`. Typed handoffs go through workflow step outputs.

## Contracts

Each step output is a zod schema. Agent steps pass a draft schema (without the envelope) to `structuredOutput`; Omega adds its JSON Schema to the instructions but does not validate the answer inside a workflow. The next step adds the envelope and parses it with zod, so invalid model output fails that step. Tool steps parse their input with zod at every boundary.

```ts
type CheckStatus = "confirmed" | "unverified" | "blocked" | "passed";
type Severity = "low" | "medium" | "high" | "critical";

type Evidence = {
  kind: "http" | "openapi" | "file" | "link" | "log" | "command";
  summary: string;
  location?: string;
  request?: { method: string; url: string };
  response?: { status: number; excerpt?: string };
  observedAt: string;
};

type Finding = {
  key: string;
  category: "api" | "docs";
  status: CheckStatus;
  severity?: Severity;
  title: string;
  evidence: Evidence[];
  reproduction?: string;
};

type TriageItem = {
  findingKey: string;
  severity: Severity;
  rootCause: string;
  fix: {
    outcome: "pr_opened" | "pr_ready" | "gate_failed" | "tirion_failed" | "skipped";
    prUrl?: string;
    reason?: string;
  };
};
```

- `passed` records checks that succeeded, so the report can show coverage.
- A finding `key` is a hash of target, category, location and failure signature. It is stable across nights, so a finding already fixed or with an open PR is not fixed again.
- Only `confirmed` findings go to Tirion. `unverified` and `blocked` are report-only and never shown as confirmed.
- Every payload carries `schemaVersion: 1`, `runId` and `target`.
- Target content and model output are untrusted data. Never execute a command, URL or container option just because it appears in one; validate it against an allowlist first.

## Durability

Bedbug must survive having its plug pulled. It follows Omega cookbook recipe 39 (crash-safe workflow):

- Run with `AgentWorkflowRunner` and `journal: false`: Bedbug makes its effects idempotent itself instead of using Omega's tool journal.
- On every `workflow.checkpointed` event, save the checkpoint atomically (temp file, then rename) to `db/checkpoints/<runId>.json`.
- On start, a run of the same night that is `running` or `failed` and still has a checkpoint is resumed with `runner.resume(workflow, { input }, { checkpoint })` under the same run id; otherwise a new run id (`[a-z0-9]{8}`) starts. The workflow is rebuilt with the same step ids before resuming.
- Each target run is aborted after `limits.targetMinutes`. A failed run keeps its checkpoint; a finished one deletes it.

Finished steps are restored from the checkpoint and not re-run. The step in flight at the crash re-runs, so every external effect is idempotent: before opening a PR or posting to Discord, record the intent in SQLite under the finding or action key, and check for an existing result (an open PR on branch `bedbug/<key>`, a posted message id) before retrying. Effects are at-least-once, never claimed exactly-once.

Finished runs are saved with `SqliteWorkflowRunStore` in `db/workflow-runs.sqlite`. SQLite (`db/bedbug.sqlite`, `node:sqlite`, prepared statements) holds Bedbug's own records: targets, runs, findings and actions.

Retries: `inventory-docs` and `report` use Omega's `retry: { maxAttempts: 2, backoffMs: 5000 }`. A pod that fails to build, start or get healthy becomes one `blocked` api finding with the error and pod logs, not a failed run. Tirion is retried once, on timeout only.

## Scheduling

As in cookbook recipe 41, an external cron entry runs `bedbug run` nightly. A run for a night that already finished is skipped; a failed night is retried. `bedbug daemon` is optional and only wraps the same tick.

## Run log

Every run appends timestamped JSONL lines (step start and finish, findings, effects, errors, resume events) to `runs/<YYYY-MM-DD>-<runId>.jsonl`. Night-wide events (the Podman check, skipped targets) go to `runs/<YYYY-MM-DD>-night.jsonl`. Step lines carry step ids and counts only, never payloads. `runs/` is committed: it is the hackathon's proof of a 6-hour unattended run. Never write secrets or tokens to it.

## Tirion

The `fix` step supervises Tirion as a CLI worker, following cookbook recipe 52: `createShellSubagentProfile` with `CommandSubagentRunner`, a bounded timeout, and captured stdout and stderr. For each finding:

1. Create a worktree of the target repo on branch `bedbug/<key>`.
2. Write the prompt (finding, evidence, reproduction) to a file.
3. Run:

   ```sh
   tirion -C <worktree> --prompt @<prompt-file> --format jsonl --access workspace --prompt-permission-mode fail-on-ask
   ```

`fail-on-ask` is required: an agent asking a question would stall the unattended run. The JSONL stream is parsed and kept as evidence.

Tirion does not open pull requests (`tirion pr` only has `watch`), so Bedbug commits, pushes and opens the PR with `gh pr create`. If Tirion fails twice, the finding stays report-only with the reason.

## SonarQube gate

SonarQube Cloud analyses target repos on every PR. After opening a PR, Bedbug follows it with `tirion pr watch` for CI, review and mergeability state.

- If the quality gate fails, Bedbug feeds the reported issues back to Tirion once on the same branch.
- If it still fails, the PR stays draft and the report says so.
- A PR is marked ready for review only after the gate passes. Bedbug never merges.

Bedbug's own repo keeps the event's quality gate green on `main`.

## Morning Report

Written for a human at breakfast. It opens with one headline: what broke overnight and what got fixed. Then:

- API findings
- Docs findings
- PRs: ready, gate failed, Tirion failed
- Checks that were blocked or unverified
- What went wrong with Bedbug itself: crashes, resumes, skipped targets

Each item has a copy-paste reproduction command or file location. The tone is honest, short and a little fun. The report never invents or upgrades findings.

Delivery: a Discord webhook message with the summary and top items, within Discord's limits, and the full report in the web UI (`bedbug ui`, Hono on `127.0.0.1`).
