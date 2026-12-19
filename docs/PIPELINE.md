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

Every run appends timestamped JSONL lines (step start and finish, findings, effects, errors, resume events) to `runs/<YYYY-MM-DD>-<runId>.jsonl`. Night-wide events (the Podman check, skipped targets) go to `runs/<YYYY-MM-DD>-night.jsonl`. Step lines carry step ids and counts only, never payloads; the one exception is the truncated `tirion pr watch` snapshot the fix step records while it waits for the SonarQube gate. `runs/` is committed: it is the hackathon's proof of a 6-hour unattended run. Never write secrets or tokens to it.

## Tirion

`createFix` in `src/fixer.ts` builds the `fix` step. Its command runner and `fetch` are injectable, so tests run offline. It takes the triage items highest severity first, up to `limits.maxFixes`; the rest are `skipped`. Every draft item comes back in the `Triage` output, and one finding failing never stops the others.

For each item:

1. Load the finding from SQLite (`findingByKey`). Anything not `confirmed` is `skipped`.
2. Idempotency, under action key `pr:<key>`: a `done` action reuses its stored PR URL. Otherwise `gh pr list --repo <owner/repo> --head bedbug/<key> --state all` decides: an open PR is reused, a merged one is `skipped` ("already fixed"), and a closed one is `skipped` too. Only then is the intent recorded.
3. Remove any stale worktree, then run `git -C pods/<target>/repo worktree add -B bedbug/<key> pods/<target>/worktrees/<key> origin/<branch>`. The prompt (title, severity, root cause, evidence, reproduction, plus instructions to make the smallest fix, add or update a test, touch nothing unrelated and not commit) goes to `pods/<target>/worktrees/<key>.prompt.md`, outside the worktree.
4. Run Tirion with a `limits.tirionMinutes` timeout:

   ```sh
   tirion -C <worktree> --prompt @<prompt-file> --format jsonl --access workspace --prompt-permission-mode fail-on-ask
   ```

   It runs through `createShellSubagentProfile` and `CommandSubagentRunner` (cookbook recipe 52) on a `LocalSandbox` rooted at the worktree, with `inheritEnv: false`. The profile passes only `PATH`, `HOME`, `USER`, `LANG`, `TERM` and `XDG_*`, which is enough for Tirion's own sign-in and keeps Bedbug's secrets out. Stdout is appended to `runs/tirion/<runId>-<key>.jsonl`. Tirion is retried once, on timeout only. If it fails or leaves `git status` clean, the outcome is `tirion_failed`.
5. `git add -A`, `git commit -m "Fix <title>"`, `git push --force-with-lease -u origin bedbug/<key>`, then `gh pr create --draft --base <branch> --head bedbug/<key>`. The PR body holds the evidence, reproduction and root cause, plus a note that Bedbug marks the PR ready only after the SonarQube gate passes. The URL is stored at once with `completeAction("pr:<key>", "done", url)`.
6. Run the SonarQube gate (below).
7. Remove the worktree with `git worktree remove --force` and delete the prompt file.

`fail-on-ask` is required: an agent asking a question would stall the unattended run. Tirion does not open pull requests (`tirion pr` only has `watch`), so Bedbug commits, pushes and opens the PR itself. An unexpected error before a PR exists gives `skipped` with the error; after a PR exists it gives `pr_opened` with the error. `owner/repo` is parsed from the target's GitHub URL, in https or ssh form. `gh` gets `GITHUB_TOKEN` as `GH_TOKEN`, and git uses the host's credentials.

## SonarQube gate

SonarQube Cloud analyses target repos on every PR. The gate source is `gh pr checks <url> --json name,state,bucket,link`. Bedbug polls it every 30 s for up to `limits.gateMinutes`, looking for a check whose name matches `/sonar/i`. On each poll it also records `tirion pr watch --pr <url> --once --full --json` to the run log as a best-effort snapshot; a failed snapshot is logged and ignored.

- Bucket `pass`: `gh pr ready <url>`, outcome `pr_ready`.
- Bucket `fail` or `cancel`: if the target has a `sonarProject` and `SONAR_TOKEN` is set, Bedbug fetches `https://sonarcloud.io/api/issues/search?componentKeys=<project>&pullRequest=<number>&resolved=false` with a bearer token. It gives the issues to Tirion once in the same branch's worktree (recreated from `origin/bedbug/<key>` for a reused PR), commits "Fix SonarQube issues", pushes and waits again. A second failure, or no project or token, gives `gate_failed` with the check link, and the PR stays draft.
- No Sonar check within the limit gives `pr_opened` ("no SonarQube check reported"); a check still pending gives `pr_opened` with its state.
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
