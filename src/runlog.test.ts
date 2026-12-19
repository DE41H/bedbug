import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createRunLog } from "./runlog.ts";
import { tempDir } from "./testing.ts";

test("two writers append lines to the same run log", () => {
  const dir = join(tempDir(), "runs");
  createRunLog("run-1", "2026-12-19", dir).write("step.start", { step: "probe" });
  createRunLog("run-1", "2026-12-19", dir).write("resume");

  const lines = readFileSync(join(dir, "2026-12-19-run-1.jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.deepEqual(
    lines.map(({ runId, event, step }) => ({ runId, event, step })),
    [
      { runId: "run-1", event: "step.start", step: "probe" },
      { runId: "run-1", event: "resume", step: undefined },
    ],
  );
  assert.ok(lines.every((line) => !Number.isNaN(Date.parse(line.at))));
});
