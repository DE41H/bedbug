import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import {
  type AgentWorkflowCheckpoint,
  AgentWorkflowRunner,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type OmegaToolWorkflowStepOptions,
  OmegaRuntime,
  ProviderRegistry,
  agent,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  structuredOutput,
  tool,
  toolStep,
  workflowEdge,
} from "@future-agi/omega-core";
import { z } from "zod";
import type { Config } from "./config.ts";
import { ContainerPlan, DocsInventory, type Finding, Findings, Triage, TriageItem, findingKey, isRealWithin, parse } from "./contracts.ts";
import type { Db } from "./db.ts";
import {
  buildImage,
  checkPodman,
  checkout,
  cleanup,
  errorMessage,
  generatedDir,
  podArgs,
  podLogs,
  runLabel,
  startPod,
  type Target,
  targetLabel,
  waitHealthy,
} from "./pod.ts";
import { inventoryDocs, probeApi } from "./prober.ts";
import type { RunLog } from "./runlog.ts";

export const operations = { checkPodman, checkout, inventoryDocs, buildImage, startPod, waitHealthy, probeApi, podLogs, cleanup };
export type Operations = typeof operations;

export const TriageDraftItem = TriageItem.omit({ fix: true }).describe("TriageDraftItem");
export type TriageDraftItem = z.infer<typeof TriageDraftItem>;
export type TriageDraft = { schemaVersion: 1; runId: string; target: string; items: TriageDraftItem[] };

export type StepContext = {
  runId: string;
  night: string;
  target: Target;
  workspace: string;
  db: Db;
  log: RunLog;
  signal: AbortSignal;
  deadline: number;
};
export type FixStep = (triage: TriageDraft, context: StepContext) => Promise<Triage>;
export type ReportInput = { findings: Findings; triage: Triage };
export type ReportStep = (results: ReportInput, context: StepContext) => Promise<JsonObject>;

export type WorkflowDeps = StepContext & {
  config: Config;
  provider: ModelProvider;
  checkpointFile: string;
  fix: FixStep;
  report: ReportStep;
  operations?: Partial<Operations>;
};

const ContainerDraft = ContainerPlan.omit({ schemaVersion: true, runId: true, target: true }).describe("ContainerPlan");
const TriageAnswer = z.object({ items: z.array(TriageDraftItem) }).describe("Triage");
const AgentAnswer = z.object({ agentId: z.string(), content: z.string() }).describe("agent answer");
const ToolAnswer = z.object({ name: z.string(), content: z.unknown() }).describe("tool answer");
const Joined = z.object({ inputs: z.array(z.unknown()) }).describe("joined inputs");
const SavedCheckpoint = z
  .object({ checkpoint: z.custom<AgentWorkflowCheckpoint>((value) => typeof value === "object" && value !== null) })
  .describe("checkpoint file");

const maxToolOutput = 20_000;
const healthTimeoutMs = 120_000;
const hiddenName = (name: string): boolean => name === ".git" || name === "node_modules" || name.startsWith(".env");
const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value));

const containerizeInstructions = (target: Target): string => `You prepare the API repository "${target.name}" to run in a rootless Podman container.
Inspect it with list_files and read_file; paths are relative to the repository root.
If it has a Containerfile or Dockerfile, reuse it: set source "existing" and containerfile to its path.
If it has only a compose file, read it: when the API service has build.context and dockerfile, set source "existing", containerfile to that dockerfile and buildContext to that context, both relative to the repository root.
Otherwise write a Containerfile with write_generated_file, set source "generated" and containerfile to the path it returns.
containerfile must never point at a compose file.
buildContext is the repository-relative build directory, usually ".".
Find the port the API listens on and a health path that answers GET without authentication.
env holds only non-secret settings the API needs to start; never put secrets, tokens or passwords in it.
List backing services such as databases in services, and anything that may stop the API from starting in risks.`;

const triageInstructions = (target: Target): string => `You triage confirmed findings from automated checks of the API repository "${target.name}".
The input is a JSON list of findings. Return one item per distinct problem: the findingKey of a finding from the input,
a severity (low, medium, high or critical) and a one-sentence rootCause based only on its evidence.
When several findings share a root cause, return only the most representative one.`;

function confined(root: string, path: string): string {
  const absolute = resolve(root, path);
  if (!isRealWithin(root, absolute) || relative(root, absolute).split(sep).some(hiddenName)) throw new Error(`Path not allowed: ${path}`);
  return absolute;
}

function parseAnswer<T extends z.ZodType>(schema: T, content: string): z.infer<T> {
  let value: unknown;
  try {
    value = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error(`Invalid ${schema.description}: not JSON`);
  }
  return parse(schema, value);
}

function fileTools(workspace: string) {
  return [
    tool({
      name: "list_files",
      description: "List a repository directory; directories end with /.",
      schema: z.object({ dir: z.string() }),
      execute: ({ dir }) =>
        readdirSync(confined(workspace, dir), { withFileTypes: true })
          .filter((entry) => !hiddenName(entry.name))
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          .sort()
          .join("\n")
          .slice(0, maxToolOutput),
    }),
    tool({
      name: "read_file",
      description: "Read a repository file, truncated to 20 KB.",
      schema: z.object({ path: z.string() }),
      execute: ({ path }) => readFileSync(confined(workspace, path), "utf8").slice(0, maxToolOutput),
    }),
    tool({
      name: "write_generated_file",
      description: "Write a generated container file and return the path to use in the plan.",
      schema: z.object({ name: z.string(), content: z.string() }),
      execute: ({ name, content }) => {
        const path = confined(generatedDir(workspace), name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
        return relative(workspace, path);
      },
    }),
  ];
}

function summarize(output: unknown): string | undefined {
  const content = ToolAnswer.or(AgentAnswer).safeParse(output).data?.content;
  if (typeof content === "string") return `${content.length} chars`;
  if (typeof content !== "object" || content === null) return undefined;
  const counts = Object.entries(content).flatMap(([key, value]) => (Array.isArray(value) ? [`${value.length} ${key}`] : []));
  return counts.join(", ") || undefined;
}

function record(event: AgentWorkflowStreamEvent, log: RunLog, checkpointFile: string): void {
  const step = event.nodeId;
  if (event.kind === "workflow.step.started") log.write("step.started", { step });
  else if (event.kind === "workflow.step.finished") log.write("step.finished", { step, summary: summarize(event.step?.output) });
  else if (event.kind === "workflow.step.failed") log.write("step.failed", { step, error: event.error?.slice(0, 500) });
  else if (event.kind === "workflow.checkpointed" && event.checkpoint) {
    mkdirSync(dirname(checkpointFile), { recursive: true });
    writeFileSync(`${checkpointFile}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    renameSync(`${checkpointFile}.tmp`, checkpointFile);
    log.write("checkpointed", { superstep: event.superstep, completed: event.checkpoint.completedNodeIds });
  }
}

export function readCheckpoint(file: string): AgentWorkflowCheckpoint {
  return parse(SavedCheckpoint, JSON.parse(readFileSync(file, "utf8"))).checkpoint;
}

export function buildWorkflow(deps: WorkflowDeps) {
  const { runId, target, workspace, db, log, config, provider } = deps;
  const ops = { ...operations, ...deps.operations };
  const envelope = { schemaVersion: 1, runId, target: target.name } as const;
  const { signal } = deps;
  const context: StepContext = { runId, night: deps.night, target, workspace, db, log, signal, deadline: deps.deadline };
  const retry = { maxAttempts: 2, backoffMs: 5_000 };
  const running = new Set<Promise<unknown>>();

  const track = <T>(work: Promise<T>): Promise<T> => {
    running.add(work);
    const forget = (): void => {
      running.delete(work);
    };
    work.then(forget, forget);
    return work;
  };

  const settled = async (): Promise<void> => {
    while (running.size) await Promise.allSettled([...running]);
  };

  const step = (id: string, run: (input: unknown) => Promise<unknown>, options: OmegaToolWorkflowStepOptions = {}) =>
    toolStep(id, tool({ name: id, description: id, schema: z.looseObject({}), execute: async (input) => toJson(await track(run(input))) }), options);

  const startupBlocked = (plan: ContainerPlan, inventory: DocsInventory, error: unknown, logs: string): Findings => {
    const observedAt = new Date().toISOString();
    const needs = [
      ...(plan.services.length ? [`needs backing services: ${plan.services.join(", ")}`] : []),
      ...(plan.risks.length ? [`risks: ${plan.risks.join("; ")}`] : []),
    ];
    const finding: Finding = {
      key: findingKey(target.name, "api", plan.containerfile, "startup"),
      category: "api",
      status: "blocked",
      title: `${target.name} did not start in its pod`,
      evidence: [
        { kind: "command", summary: errorMessage(error).slice(-2000) || "unknown error", location: plan.containerfile, observedAt },
        ...(needs.length ? [{ kind: "command" as const, summary: needs.join("; "), observedAt }] : []),
        ...(logs ? [{ kind: "log" as const, summary: logs.slice(-2000), observedAt }] : []),
      ],
    };
    return parse(Findings, { ...envelope, findings: [...inventory.checks, finding] });
  };

  const cleanUp = async (label: string): Promise<void> => {
    const errors = await ops.cleanup(label);
    if (errors.length) log.write("cleanup.failed", { step: "probe", errors: errors.map((error) => error.slice(0, 300)) });
  };

  const probe = async (plan: ContainerPlan, inventory: DocsInventory): Promise<Findings> => {
    const { container } = podArgs(plan, config.limits, runId, target.egress);
    await cleanUp(targetLabel(target.name));
    try {
      let baseUrl: string;
      try {
        await ops.buildImage(plan, workspace, runId, config.limits.targetMinutes * 60_000, signal);
        ({ baseUrl } = await ops.startPod(plan, config.limits, runId, target.egress, signal));
        await ops.waitHealthy(baseUrl, plan.healthPath, healthTimeoutMs, signal);
      } catch (error) {
        signal.throwIfAborted();
        return startupBlocked(plan, inventory, error, await ops.podLogs(container, signal).catch(() => ""));
      }
      return await ops.probeApi({ runId, target: target.name, baseUrl, workspace, inventory, logs: () => ops.podLogs(container, signal), signal });
    } finally {
      await cleanUp(runLabel(runId));
    }
  };

  const knownItems = (items: TriageDraftItem[]): TriageDraftItem[] => {
    const confirmed = new Set(db.findingsForRun(runId).flatMap((finding) => (finding.status === "confirmed" ? [finding.key] : [])));
    return items.filter((item) => confirmed.delete(item.findingKey));
  };

  const omegaWorkflow = defineWorkflow({
    name: `bedbug-${target.name}`,
    steps: [
      inputStep("input"),
      agentStep(
        "containerize",
        agent({
          id: "containerize",
          name: "containerize",
          instructions: containerizeInstructions(target),
          model: provider.id,
          tools: fileTools(workspace),
          output: structuredOutput(ContainerDraft),
        }),
        { inline: true },
      ),
      step("inventory-docs", () => ops.inventoryDocs(workspace, runId, target.name, target.openapi), { retry }),
      step("probe", async (input) => {
        const { inputs } = parse(Joined, input);
        const answer = parse(AgentAnswer, inputs.find((item) => AgentAnswer.safeParse(item).success));
        const plan = parse(ContainerPlan, { ...parseAnswer(ContainerDraft, answer.content), ...envelope });
        const inventory = parse(DocsInventory, parse(ToolAnswer, inputs.find((item) => ToolAnswer.safeParse(item).success)).content);
        const result = await probe(plan, inventory);
        for (const finding of result.findings) db.upsertFinding(runId, target.name, finding);
        const confirmed = result.findings.filter((finding) => finding.status === "confirmed");
        return { ...result, confirmed, confirmedCount: confirmed.length };
      }),
      agentStep(
        "triage",
        agent({ id: "triage", name: "triage", instructions: triageInstructions(target), model: provider.id, output: structuredOutput(TriageAnswer) }),
        { inline: true, inputFrom: "nodes.probe.content.confirmed" },
      ),
      step("fix", async (input) => {
        const answer = AgentAnswer.safeParse(input);
        const items = answer.success ? knownItems(parseAnswer(TriageAnswer, answer.data.content).items) : [];
        return parse(Triage, await deps.fix({ ...envelope, items }, context));
      }),
      step(
        "report",
        async (input) => {
          const triage = parse(Triage, parse(ToolAnswer, input).content);
          return deps.report({ findings: parse(Findings, { ...envelope, findings: db.findingsForRun(runId) }), triage }, context);
        },
        { retry },
      ),
      outputStep("output"),
    ],
    edges: [
      workflowEdge("input", "containerize"),
      workflowEdge("input", "inventory-docs"),
      workflowEdge("containerize", "probe"),
      workflowEdge("inventory-docs", "probe"),
      workflowEdge("probe", "triage", { condition: { path: "output.content.confirmedCount", gt: 0 } }),
      workflowEdge("probe", "fix", { kind: "fallback" }),
      workflowEdge("triage", "fix"),
      workflowEdge("fix", "report"),
      workflowEdge("report", "output"),
    ],
  });

  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  for (const definition of omegaWorkflow.tools) runtime.tools.register(definition);
  const runner = new AgentWorkflowRunner({ runtime, journal: false, onEvent: (event) => record(event, log, deps.checkpointFile) });
  return { workflow: omegaWorkflow.workflow, runner, settled };
}
