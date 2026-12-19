import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { readCheckpoint } from "./agents.ts";
import { nightOf, runNight } from "./daemon.ts";
import { openDb } from "./db.ts";
import { count, fakeNight, night, nightTime } from "./fakes.ts";
import { tempDir } from "./testing.ts";

const moduleUrl = (name: string): string => new URL(name, import.meta.url).href;
const childScript = `
import { openDb } from "${moduleUrl("./db.ts")}";
import { runNight } from "${moduleUrl("./daemon.ts")}";
import { fakeNight, nightTime } from "${moduleUrl("./fakes.ts")}";
const dir = process.env.BEDBUG_TEST_DIR;
await runNight(fakeNight(dir, openDb(dir + "/db/bedbug.sqlite"), { blockFix: true }), nightTime);
`;

async function waitFor(check: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(50);
  }
}

test("nightOf uses the local date", () => {
  assert.equal(nightOf(nightTime), night);
});

test("pulling the plug mid-fix resumes without re-running finished steps", async () => {
  const dir = tempDir();
  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
    env: { ...process.env, BEDBUG_TEST_DIR: dir },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(child, "exit");
  await waitFor(() => count(dir, "fix") === 1);
  const checkpoints = join(dir, "db", "checkpoints");
  const [file] = readdirSync(checkpoints).filter((name) => name.endsWith(".json"));
  assert.ok(file);
  assert.ok(readCheckpoint(join(checkpoints, file)).completedNodeIds.includes("probe"));
  child.kill("SIGKILL");
  const [, signal] = await exited;
  assert.equal(signal, "SIGKILL");

  const db = openDb(join(dir, "db", "bedbug.sqlite"));
  const runId = file.replace(/\.json$/, "");
  assert.match(runId, /^[a-z0-9]{8}$/);
  assert.equal(db.runFor(night, "demo")?.status, "running");
  assert.deepEqual(await runNight(fakeNight(dir, db), nightTime), [{ target: "demo", runId, status: "finished" }]);

  const runs = Object.fromEntries(
    ["checkout", "containerize", "inventory-docs", "probe", "triage", "fix", "report"].map((name) => [name, count(dir, name)]),
  );
  assert.deepEqual(runs, { checkout: 1, containerize: 1, "inventory-docs": 1, probe: 1, triage: 1, fix: 2, report: 1 });
  assert.equal(db.runFor(night, "demo")?.status, "finished");
  assert.ok(!existsSync(join(checkpoints, file)));
  assert.ok(existsSync(join(dir, "db", "workflow-runs.sqlite")));
  const events = readFileSync(join(dir, "runs", `${night}-${runId}.jsonl`), "utf8");
  assert.match(events, /"event":"resumed"/);
  assert.match(events, /"event":"finished"/);
  db.close();
});

test("a finished night is skipped and a failed target does not stop the next", async () => {
  const dir = tempDir();
  const db = openDb(join(dir, "db", "bedbug.sqlite"));
  const fake = fakeNight(dir, db);
  const [demo] = fake.config.targets;
  assert.ok(demo);
  const config = { ...fake.config, targets: [{ ...demo, name: "broken" }, demo] };
  const operations = {
    ...fake.operations,
    checkout: async (target: { name: string }) => {
      if (target.name === "broken") throw new Error("clone failed");
      return join(dir, "pods", "demo", "repo");
    },
  };
  const first = await runNight({ ...fake, config, operations }, nightTime);
  assert.deepEqual(first.map(({ target, status }) => [target, status]), [["broken", "failed"], ["demo", "finished"]]);
  const second = await runNight({ ...fake, config, operations }, nightTime);
  assert.deepEqual(second.map(({ target, status }) => [target, status]), [["broken", "failed"], ["demo", "skipped"]]);
  assert.equal(count(dir, "containerize"), 1);
  assert.equal(count(dir, "report"), 1);
  assert.match(readFileSync(join(dir, "runs", `${night}-night.jsonl`), "utf8"), /"event":"skipped"/);
  db.close();
});
