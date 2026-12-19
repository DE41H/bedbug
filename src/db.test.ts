import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { Finding } from "./contracts.ts";
import { openDb } from "./db.ts";
import { tempDir } from "./testing.ts";

const finding: Finding = {
  key: "abc123",
  category: "api",
  status: "confirmed",
  severity: "high",
  title: "GET /users returns 500",
  evidence: [{ kind: "http", summary: "500", observedAt: "2026-12-19T01:00:00.000Z" }],
};

test("runs survive reopening and unfinished runs are listed", () => {
  const path = join(tempDir(), "nested", "bedbug.sqlite");
  const first = openDb(path);
  first.startRun("run-1", "2026-12-19", "api");
  first.startRun("run-2", "2026-12-19", "web");
  first.finishRun("run-2", "finished");
  first.close();

  const second = openDb(path);
  assert.deepEqual(second.unfinishedRuns().map((run) => run.id), ["run-1"]);
  assert.equal(second.runFor("2026-12-19", "web")?.status, "finished");
  assert.equal(second.runFor("2026-12-20", "web"), undefined);
  second.close();
});

test("a failed night restarts under a new run id", () => {
  const db = openDb(join(tempDir(), "bedbug.sqlite"));
  db.startRun("run-1", "2026-12-19", "api");
  db.finishRun("run-1", "failed");
  db.startRun("run-2", "2026-12-19", "api");
  const run = db.runFor("2026-12-19", "api");
  assert.equal(run?.id, "run-2");
  assert.equal(run?.status, "running");
  assert.equal(run?.finished_at, null);
  db.close();
});

test("upsertFinding keeps first_seen and moves the finding to the latest run", () => {
  const path = join(tempDir(), "bedbug.sqlite");
  const db = openDb(path);
  db.upsertFinding("run-1", "api", finding);
  const { severity, ...unrated } = finding;
  db.upsertFinding("run-2", "api", { ...unrated, status: "unverified" });
  assert.deepEqual(db.findingsForRun("run-1"), []);
  assert.equal(db.findingsForRun("run-2")[0]?.status, "unverified");
  db.close();

  const reopened = openDb(path);
  assert.equal(reopened.findingsForRun("run-2").length, 1);
  reopened.close();
});

test("recordIntent is idempotent and does not reset a completed action", () => {
  const path = join(tempDir(), "bedbug.sqlite");
  const db = openDb(path);
  db.recordIntent("pr:abc123", "pr");
  db.recordIntent("pr:abc123", "pr");
  assert.equal(db.getAction("pr:abc123")?.status, "intent");
  db.completeAction("pr:abc123", "done", "https://github.com/o/r/pull/1");
  db.close();

  const reopened = openDb(path);
  reopened.recordIntent("pr:abc123", "pr");
  const action = reopened.getAction("pr:abc123");
  assert.equal(action?.status, "done");
  assert.equal(action?.result, "https://github.com/o/r/pull/1");
  assert.equal(reopened.getAction("discord:none"), undefined);
  reopened.close();
});
