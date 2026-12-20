import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type AgentWorkflowRunInput, type ModelProvider, SqliteWorkflowRunStore, createProviderFromModel } from "@future-agi/omega-core";
import { type FixStep, type Operations, type ReportStep, buildWorkflow, operations, readCheckpoint } from "./agents.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { errorMessage, type Target, workspaceDir } from "./pod.ts";
import { createRunLog, type RunLog } from "./runlog.ts";

type NightOptions = {
  config: Config;
  db: Db;
  fix: FixStep;
  report: ReportStep;
  provider?: ModelProvider;
  operations?: Partial<Operations>;
  home?: string;
};
export type TargetResult = { target: string; runId: string; status: "finished" | "failed" | "skipped" };

const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
const pad = (value: number): string => String(value).padStart(2, "0");

const nightStartHours = 12;

const newRunId = (): string => Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join("");
export const nightOf = (now: Date): string => {
  const evening = new Date(now);
  evening.setHours(evening.getHours() - nightStartHours);
  return `${evening.getFullYear()}-${pad(evening.getMonth() + 1)}-${pad(evening.getDate())}`;
};

export async function runNight(options: NightOptions, now = new Date()): Promise<TargetResult[]> {
  const { config, db, home = "." } = options;
  const ops = { ...operations, ...options.operations };
  const night = nightOf(now);
  const runsDir = join(home, "runs");
  const podsDir = join(home, "pods");
  const checkpointsDir = join(home, "db", "checkpoints");
  const nightLog = createRunLog("night", night, runsDir);
  try {
    nightLog.write("podman", { summary: await ops.checkPodman() });
  } catch (error) {
    nightLog.write("podman.failed", { error: errorMessage(error).slice(0, 500) });
    throw error;
  }
  const provider = options.provider ?? createProviderFromModel(config.model);
  mkdirSync(checkpointsDir, { recursive: true });
  const store = await SqliteWorkflowRunStore.open(join(home, "db", "workflow-runs.sqlite"));

  const runTarget = async (target: Target, runId: string, resume: boolean, log: RunLog): Promise<void> => {
    const checkpointFile = join(checkpointsDir, `${runId}.json`);
    const budgetMs = config.limits.targetMinutes * 60_000;
    const deadline = Date.now() + budgetMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`target ran longer than ${config.limits.targetMinutes} min`)), budgetMs);
    const { signal } = controller;
    try {
      db.startRun(runId, night, target.name);
      const workspace = resume ? workspaceDir(target.name, podsDir) : await ops.checkout(target, podsDir, signal);
      const { workflow, runner, settled } = buildWorkflow({
        ...options,
        runId,
        night,
        target,
        workspace,
        log,
        provider,
        checkpointFile,
        operations: ops,
        signal,
        deadline,
      });
      const input: AgentWorkflowRunInput = { input: { runId, night, target: target.name } };
      const limited = { ...input, signal };
      let output;
      try {
        if (resume) {
          const checkpoint = readCheckpoint(checkpointFile);
          log.write("resumed", { checkpoint: checkpoint.id, completed: checkpoint.completedNodeIds });
          output = await runner.resume(workflow, limited, { checkpoint });
        } else {
          log.write("started", { target: target.name });
          output = await runner.run(workflow, limited);
        }
      } finally {
        await settled();
      }
      if (output.status !== "succeeded") throw new Error(`Workflow ${output.status}: ${JSON.stringify(output.output).slice(0, 500)}`);
      await store.save({ workflow, input, run: output });
      db.finishRun(runId, "finished");
      rmSync(checkpointFile, { force: true });
      log.write("finished");
    } finally {
      clearTimeout(timer);
    }
  };

  const results: TargetResult[] = [];
  try {
    for (const target of config.targets) {
      const existing = db.runFor(night, target.name);
      if (existing?.status === "finished") {
        nightLog.write("skipped", { target: target.name, runId: existing.id });
        results.push({ target: target.name, runId: existing.id, status: "skipped" });
        continue;
      }
      const resume = existing !== undefined && existsSync(join(checkpointsDir, `${existing.id}.json`));
      const runId = resume ? existing.id : newRunId();
      const log = createRunLog(runId, night, runsDir);
      try {
        await runTarget(target, runId, resume, log);
        results.push({ target: target.name, runId, status: "finished" });
      } catch (error) {
        db.finishRun(runId, "failed");
        log.write("failed", { error: errorMessage(error).slice(0, 500) });
        results.push({ target: target.name, runId, status: "failed" });
      }
    }
  } finally {
    store.close();
  }
  return results;
}
