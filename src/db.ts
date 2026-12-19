import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ActionKind, ActionStatus, CheckStatus, Finding, Findings, RunStatus, Severity, Triage } from "./contracts.ts";

export type ReportBody = { findings: Findings; triage: Triage };

export type RunRow = {
  id: string;
  night: string;
  target: string;
  status: RunStatus;
  started_at: string;
  finished_at: string | null;
};

export type ActionRow = {
  key: string;
  kind: ActionKind;
  status: ActionStatus;
  result: string | null;
  updated_at: string;
};

export type FindingRow = {
  key: string;
  target: string;
  run_id: string;
  status: CheckStatus;
  severity: Severity | null;
  title: string;
  body: string;
  first_seen: string;
  last_seen: string;
};

const schema = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  night TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS runs_night_target ON runs (night, target);
CREATE TABLE IF NOT EXISTS findings (
  key TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL,
  severity TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_run_id ON findings (run_id);
CREATE TABLE IF NOT EXISTS actions (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  run_id TEXT PRIMARY KEY,
  night TEXT NOT NULL,
  target TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();

export function openDb(path = "db/bedbug.sqlite") {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(schema);

  const insertRun = db.prepare(
    `INSERT INTO runs (id, night, target, status, started_at) VALUES (?, ?, ?, 'running', ?)
     ON CONFLICT (night, target) DO UPDATE SET id = excluded.id, status = 'running', started_at = excluded.started_at, finished_at = NULL`,
  );
  const updateRun = db.prepare("UPDATE runs SET status = ?, finished_at = ? WHERE id = ?");
  const selectRun = db.prepare("SELECT * FROM runs WHERE night = ? AND target = ?");
  const selectUnfinished = db.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY started_at");
  const insertFinding = db.prepare(
    `INSERT INTO findings (key, target, run_id, status, severity, title, body, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET run_id = excluded.run_id, status = excluded.status, severity = excluded.severity,
       title = excluded.title, body = excluded.body, last_seen = excluded.last_seen`,
  );
  const selectFindings = db.prepare("SELECT body FROM findings WHERE run_id = ? ORDER BY key");
  const selectFinding = db.prepare("SELECT body FROM findings WHERE key = ?");
  const insertIntent = db.prepare(
    "INSERT INTO actions (key, kind, status, updated_at) VALUES (?, ?, 'intent', ?) ON CONFLICT (key) DO NOTHING",
  );
  const updateAction = db.prepare("UPDATE actions SET status = ?, result = ?, updated_at = ? WHERE key = ?");
  const selectAction = db.prepare("SELECT * FROM actions WHERE key = ?");
  const selectNightRuns = db.prepare("SELECT * FROM runs WHERE night = ? ORDER BY started_at, target");
  const selectNights = db.prepare("SELECT DISTINCT night FROM runs ORDER BY night DESC");
  const insertReport = db.prepare(
    `INSERT INTO reports (run_id, night, target, body, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (run_id) DO UPDATE SET body = excluded.body, created_at = excluded.created_at`,
  );
  const selectReport = db.prepare("SELECT body FROM reports WHERE run_id = ?");

  return {
    startRun(id: string, night: string, target: string): void {
      insertRun.run(id, night, target, now());
    },
    finishRun(id: string, status: Exclude<RunStatus, "running">): void {
      updateRun.run(status, now(), id);
    },
    runFor(night: string, target: string): RunRow | undefined {
      return selectRun.get(night, target) as RunRow | undefined;
    },
    unfinishedRuns(): RunRow[] {
      return selectUnfinished.all() as RunRow[];
    },
    upsertFinding(runId: string, target: string, finding: Finding): void {
      const seenAt = now();
      insertFinding.run(
        finding.key,
        target,
        runId,
        finding.status,
        finding.severity ?? null,
        finding.title,
        JSON.stringify(finding),
        seenAt,
        seenAt,
      );
    },
    findingsForRun(runId: string): Finding[] {
      return (selectFindings.all(runId) as Pick<FindingRow, "body">[]).map((row) => JSON.parse(row.body) as Finding);
    },
    findingByKey(key: string): Finding | undefined {
      const row = selectFinding.get(key) as Pick<FindingRow, "body"> | undefined;
      return row ? (JSON.parse(row.body) as Finding) : undefined;
    },
    recordIntent(key: string, kind: ActionKind): void {
      insertIntent.run(key, kind, now());
    },
    completeAction(key: string, status: Exclude<ActionStatus, "intent">, result: string): void {
      updateAction.run(status, result, now(), key);
    },
    getAction(key: string): ActionRow | undefined {
      return selectAction.get(key) as ActionRow | undefined;
    },
    runsForNight(night: string): RunRow[] {
      return selectNightRuns.all(night) as RunRow[];
    },
    nights(): string[] {
      return (selectNights.all() as Pick<RunRow, "night">[]).map((row) => row.night);
    },
    saveReport(runId: string, night: string, target: string, body: ReportBody): void {
      insertReport.run(runId, night, target, JSON.stringify(body), now());
    },
    reportFor(runId: string): ReportBody | undefined {
      const row = selectReport.get(runId) as { body: string } | undefined;
      return row ? (JSON.parse(row.body) as ReportBody) : undefined;
    },
    close(): void {
      db.close();
    },
  };
}

export type Db = ReturnType<typeof openDb>;
