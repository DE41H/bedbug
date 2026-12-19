# Task: the Omega workflow, checkpoints, resume and the nightly runner

Work in this worktree on branch `task/workflow`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md`, `docs/PIPELINE.md`, and the existing `src/contracts.ts`, `src/config.ts`, `src/db.ts`, `src/runlog.ts`, `src/pod.ts`, `src/prober.ts` first, and reuse them. Same rules as before: no comments in code, strict types, erasable TypeScript only, `.ts` import extensions, DRY, minimal code. Do not run `pnpm add` (the registry is unreachable from your sandbox); everything you need is installed.

## Omega facts (verified against `@future-agi/omega-core` 1.5.0; read the declarations before using anything else)

- Root exports used here: `AgentWorkflowRunner`, `defineWorkflow`, `inputStep`, `agentStep`, `toolStep`, `outputStep`, `workflowEdge`, `agent`, `tool`, `structuredOutput`, `createProviderFromModel`, `OmegaRuntime`, `SqliteWorkflowRunStore`, `workflowRunCheckpoint`. Test helpers come from `@future-agi/omega-core/testing` (`scriptedModel`, `functionModel`, `echoModel`).
- Declarations: `node_modules/@future-agi/omega-core/dist/framework.d.ts` (`DefineWorkflowOptions` ~line 744, step options `OmegaWorkflowStepOptions`/`OmegaAgentWorkflowStepOptions`/`OmegaToolWorkflowStepOptions` ~1064-1140 including `input`, `inputFrom`, `reduce`, `retry`, `arguments`, `failOnError`; builders ~1932; `tool()` with a zod `schema` ~1888; `structuredOutput` for a zod schema), `dist/workflow.d.ts` (`AgentWorkflowRunInput` ~222, `AgentWorkflowRunnerOptions` ~423 including `runtime`, `agents`, `journal`, `onEvent`, `maxConcurrency`; `AgentWorkflowRunner.run`/`resume` ~622-700), `dist/sqlite.d.ts` (`SqliteWorkflowRunStore.open(path)` and `save`).
- Steps run in supersteps; several edges out of one step fan out, several into one step join. The runner checkpoints after each superstep and emits a `workflow.checkpointed` event; `runner.resume(workflow, { input }, { checkpoint })` restores finished outputs and continues at `nextNodeIds`. The step in flight at a crash re-runs. A checkpoint holds data, not code, so the workflow must be rebuilt with identical step ids before resuming.
- `journal`: with none, tool nodes re-run on resume and the runner warns. Pass `journal: false` explicitly; Bedbug makes its own side effects idempotent instead.
- Cookbook recipe 39's checkpoint saver, which you should mirror:
  ```js
  (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeFileSync(`${file}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    renameSync(`${file}.tmp`, file);
  }
  ```
- Agent model strings are `vendor:model` passed to `createProviderFromModel`; the runtime model needs the provider's API key in the environment. Tests must never call a real model: use `scriptedModel`/`functionModel`.

Verify how a tool step receives the outputs of the steps it joins (`reduce`, `inputFrom`, or the run state) with a small test before building on it, and use whatever actually works.

## `src/agents.ts`

`buildWorkflow(deps)` returns the Omega workflow for one target, with these step ids and edges: `input` → `containerize` and `inventory-docs` (parallel) → `probe` (joins both) → `triage` → `fix` → `report` → `output`. Workflow input is `{ runId, night, target }`. `deps` carries the config, the target, the workspace path, the db, the run log, the model provider, and two injected functions `fix(triage, context)` and `report(results, context)` whose types you define here (they are implemented in later tasks; tests pass fakes). Keep each step a thin wrapper around the existing modules:

- `containerize`: an agent step. The agent gets three tools built with `tool()` and zod schemas: `list_files(dir)` and `read_file(path)` (both confined to the workspace with `isWithin`, skipping `.git`/`node_modules`, output capped at ~20 KB), and `write_generated_file(name, content)` confined to `pods/<target>/generated/`. Instructions: reuse an existing Containerfile/Dockerfile/compose file if present, else write one into the generated folder; find the port and a health path; never put secrets in `env`. Output via `structuredOutput` of a zod "draft" schema (the `ContainerPlan` fields without the envelope). The step after it adds the envelope and validates with `parse(ContainerPlan, ...)`; model output is untrusted.
- `inventory-docs`: tool step calling `inventoryDocs`.
- `probe`: tool step: `cleanup(runId)` first (so a re-run after a crash starts clean), then `buildImage`, `startPod`, `waitHealthy`, `probeApi`, and finally `cleanup(runId)` again in a `finally`. If build, start or health fails, return a `Findings` with one `blocked` api finding carrying the error and pod logs instead of failing the whole run. Persist findings with `db.upsertFinding`.
- `triage`: an agent step over the `confirmed` findings only, outputting a zod draft list of `{ findingKey, severity, rootCause }`; skip the model call entirely when there are no confirmed findings. Validate that every returned `findingKey` exists; drop unknown ones.
- `fix`: tool step calling `deps.fix`.
- `report`: tool step calling `deps.report`.
- Write `step.started`, `step.finished`, `step.failed`, `checkpointed` and `resumed` lines to the run log from `onEvent`, with step ids and short summaries only (never full payloads or secrets).

## `src/daemon.ts`

- `runNight({ config, db, ... }, now = new Date())`: `night` is the local date `YYYY-MM-DD`. Call `checkPodman()` once and log its summary. Then for each target in order:
  - if `db.runFor(night, target)` is finished, skip it and log `skipped`;
  - if it is `running` and `db/checkpoints/<runId>.json` exists, resume from that checkpoint (log `resumed`);
  - otherwise create a new short lowercase run id (`[a-z0-9]{8}`), `db.startRun`, `checkout(target)`, and run the workflow.
  - Save checkpoints atomically per recipe 39 to `db/checkpoints/<runId>.json`; after a successful run save it with `SqliteWorkflowRunStore` in `db/workflow-runs.sqlite`, `db.finishRun(runId, "finished")` and delete the checkpoint file. A failed run is marked `failed` and its checkpoint kept, so the next night (or a manual rerun) can resume it.
  - One target failing never stops the others.
- Keep the exported API to `runNight` plus whatever the CLI will need.

## Tests

- `agents.test.ts`: the full workflow with fake `fix`/`report`, a `scriptedModel` (or `functionModel`) returning valid JSON for `containerize` and `triage`, and the probe step's Podman calls injected/faked (make `buildWorkflow` accept the pod functions through `deps` so tests do not need Podman). Assert the step order, that `containerize` and `inventory-docs` ran in the same superstep, that triage is skipped when nothing is confirmed, and that invalid model output fails validation.
- `daemon.test.ts`: the **pull-the-plug test**, following recipe 39: spawn a child Node process that runs a workflow built by `buildWorkflow` with fakes where the `fix` step blocks forever; wait until the checkpoint file shows `probe` finished; `SIGKILL` the child; then resume in the parent and assert, via counter files written by the fakes, that `containerize`, `inventory-docs` and `probe` ran exactly once, `fix` ran twice (killed attempt + resume), `report` once, and the run ends finished in the db. Also test that a finished night is skipped.
- Keep `pnpm test` fully offline and Podman-free.

## Docs

Update `docs/PIPELINE.md` where the real Omega API differs from what it says (for example how joined inputs reach a tool step, `journal: false`, the checkpoint and run-store paths). Keep it short.

## Done when

`pnpm typecheck` and `pnpm test` pass. Print a short summary with the test count, the exact Omega mechanism you used for joins, and anything you could not verify.
