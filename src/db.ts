import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ActionKind, type ActionStatus, type Finding, type Findings, now, type RunStatus, type Triage } from "./contracts.ts";

type ReportBody = { findings: Findings; triage: Triage };

type RunRow = {
  id: string;
  night: string;
  target: string;
  status: RunStatus;
  started_at: string;
  finished_at: string | null;
};

type ActionRow = {
  key: string;
  kind: ActionKind;
  status: ActionStatus;
  result: string | null;
  updated_at: string;
};

type BodyRow = { body: string };

type HistoryRow = { key: string; first_night: string; nights: number };
export type FindingHistory = { firstSeen: string; seenNights: number };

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
CREATE TABLE IF NOT EXISTS run_findings (
  run_id TEXT NOT NULL,
  key TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  severity TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
);
CREATE INDEX IF NOT EXISTS run_findings_key ON run_findings (key);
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

const dbPath = "db/bedbug.sqlite";

export function openDb() {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(schema);

  const insertRun = db.prepare(
    `INSERT INTO runs (id, night, target, status, started_at) VALUES (?, ?, ?, 'running', ?)
     ON CONFLICT (night, target) DO UPDATE SET id = excluded.id, status = 'running', started_at = excluded.started_at, finished_at = NULL`,
  );
  const updateRun = db.prepare("UPDATE runs SET status = ?, finished_at = ? WHERE id = ?");
  const selectRun = db.prepare("SELECT * FROM runs WHERE night = ? AND target = ?");
  const insertFinding = db.prepare(
    `INSERT INTO run_findings (run_id, key, target, status, severity, title, body, seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (run_id, key) DO UPDATE SET status = excluded.status, severity = excluded.severity,
       title = excluded.title, body = excluded.body, seen_at = excluded.seen_at`,
  );
  const selectFindings = db.prepare("SELECT body FROM run_findings WHERE run_id = ? ORDER BY key");
  const selectFinding = db.prepare("SELECT body FROM run_findings WHERE key = ? ORDER BY seen_at DESC LIMIT 1");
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
  const selectHistory = db.prepare(
    `SELECT f.key AS key, MIN(r.night) AS first_night, COUNT(DISTINCT r.night) AS nights
     FROM run_findings f JOIN runs r ON r.id = f.run_id
     WHERE f.status = 'confirmed' AND r.night <= ? AND f.key IN (
       SELECT tonight.key FROM run_findings tonight JOIN runs tonight_run ON tonight_run.id = tonight.run_id
       WHERE tonight_run.night = ? AND tonight.status = 'confirmed')
     GROUP BY f.key`,
  );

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
    upsertFinding(runId: string, target: string, finding: Finding): void {
      insertFinding.run(
        runId,
        finding.key,
        target,
        finding.status,
        finding.severity ?? null,
        finding.title,
        JSON.stringify(finding),
        now(),
      );
    },
    findingsForRun(runId: string): Finding[] {
      return (selectFindings.all(runId) as BodyRow[]).map((row) => JSON.parse(row.body) as Finding);
    },
    findingByKey(key: string): Finding | undefined {
      const row = selectFinding.get(key) as BodyRow | undefined;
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
      const row = selectReport.get(runId) as BodyRow | undefined;
      return row ? (JSON.parse(row.body) as ReportBody) : undefined;
    },
    confirmedHistory(night: string): Map<string, FindingHistory> {
      return new Map(
        (selectHistory.all(night, night) as HistoryRow[]).map((row) => [row.key, { firstSeen: row.first_night, seenNights: Number(row.nights) }]),
      );
    },
    close(): void {
      db.close();
    },
  };
}

export type Db = ReturnType<typeof openDb>;
