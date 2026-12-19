import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorkflow } from "./agents.ts";
import { openDb } from "./db.ts";
import { apiFinding, count, fakeNight, type FakeOptions, night } from "./fakes.ts";
import { createRunLog } from "./runlog.ts";
import { tempDir } from "./testing.ts";

async function runWorkflow(options: FakeOptions = {}) {
  const dir = tempDir();
  const db = openDb(join(dir, "db", "bedbug.sqlite"));
  const fake = fakeNight(dir, db, options);
  const [target] = fake.config.targets;
  assert.ok(target);
  const runId = "run00001";
  const log = createRunLog(runId, night, join(dir, "runs"));
  const workspace = join(dir, "pods", "demo", "repo");
  const { workflow, runner } = buildWorkflow({ ...fake, runId, night, target, workspace, log, checkpointFile: join(dir, "checkpoint.json") });
  const output = await runner.run(workflow, { input: { runId, night, target: target.name } });
  const supersteps = new Map<number, string[]>();
  for (const step of output.steps) supersteps.set(step.superstep, [...(supersteps.get(step.superstep) ?? []), step.nodeId]);
  const lines = readFileSync(join(dir, "runs", `${night}-${runId}.jsonl`), "utf8").trimEnd().split("\n");
  return { dir, db, output, provider: fake.provider, order: [...supersteps.values()].map((ids) => ids.sort()), log: lines.map((line) => JSON.parse(line)) };
}

test("the workflow runs every step in order and drops unknown triage keys", async () => {
  const { dir, db, output, provider, order, log } = await runWorkflow();
  const triagePrompt = JSON.stringify(provider.requests.at(-1)?.messages.at(-1));
  assert.ok(triagePrompt.includes("api500") && !triagePrompt.includes("docsok"));
  assert.equal(output.status, "succeeded");
  assert.deepEqual(order, [["input"], ["containerize", "inventory-docs"], ["probe"], ["triage"], ["fix"], ["report"], ["output"]]);
  assert.deepEqual((output.output as { content: unknown }).content, { findings: ["api500", "docsok"], fixed: [apiFinding.key] });
  assert.equal(count(dir, "cleanup"), 2);
  assert.deepEqual(db.findingsForRun("run00001").map((finding) => finding.key), ["api500", "docsok"]);
  const events = new Set(log.map((line) => line.event));
  for (const event of ["step.started", "step.finished", "checkpointed"]) assert.ok(events.has(event), event);
  assert.ok(log.some((line) => line.step === "probe" && line.summary?.includes("2 findings")));
});

test("triage is skipped when nothing is confirmed", async () => {
  const { dir, output, order } = await runWorkflow({ confirmed: false });
  assert.equal(output.status, "succeeded");
  assert.ok(!order.flat().includes("triage"));
  assert.equal(count(dir, "triage"), 0);
  assert.deepEqual((output.output as { content: unknown }).content, { findings: ["docsok"], fixed: [] });
});

test("invalid containerize output fails validation", async () => {
  for (const containerize of [JSON.stringify({ port: "x" }), "not json"]) {
    const { dir, output, log } = await runWorkflow({ containerize });
    assert.equal(output.status, "failed");
    assert.match(JSON.stringify(output.output), /Invalid ContainerPlan/);
    assert.equal(count(dir, "fix"), 0);
    assert.ok(log.some((line) => line.event === "step.failed" && line.step === "probe"));
  }
});

test("a pod that never gets healthy becomes a blocked finding with logs", async () => {
  const { dir, db, output, order } = await runWorkflow({ failHealth: true });
  assert.equal(output.status, "succeeded");
  assert.ok(!order.flat().includes("triage"));
  assert.equal(count(dir, "probe"), 0);
  assert.equal(count(dir, "cleanup"), 2);
  const blocked = db.findingsForRun("run00001").find((finding) => finding.status === "blocked");
  assert.ok(blocked);
  assert.match(blocked.evidence[0]?.summary ?? "", /not healthy/);
  assert.equal(blocked.evidence[1]?.summary, "listening on 3000");
});
