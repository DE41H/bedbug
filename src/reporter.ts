import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ReportStep } from "./agents.ts";
import { type CheckStatus, CheckStatus as CheckStatuses, clip, type Finding, parseJson, type Severity, severityRank, type TriageItem } from "./contracts.ts";
import type { Db } from "./db.ts";

type Outcome = TriageItem["fix"]["outcome"];
type TargetStatus = "finished" | "failed" | "unfinished";
export const mishapKinds = ["failed", "step failed", "resumed", "unfinished", "podman", "cleanup", "skipped"] as const;
type MishapKind = (typeof mishapKinds)[number];

type ReportFinding = {
  target: string;
  key: string;
  category: Finding["category"];
  status: CheckStatus;
  title: string;
  severity?: Severity;
  detail?: string;
  where?: string;
};

type ReportPr = {
  target: string;
  findingKey: string;
  title: string;
  severity: Severity;
  rootCause: string;
  outcome: Outcome;
  prUrl?: string;
  reason?: string;
};

type TargetSummary = {
  target: string;
  runId: string;
  status: TargetStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  counts: Record<CheckStatus, number>;
};

type Mishap = { kind: MishapKind; message: string; at?: string };

export type MorningReport = {
  night: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  targets: TargetSummary[];
  findings: { api: ReportFinding[]; docs: ReportFinding[] };
  prs: Record<Outcome, ReportPr[]>;
  checks: ReportFinding[];
  mishaps: Mishap[];
};

const LogLine = z
  .looseObject({
    at: z.string(),
    event: z.string(),
    runId: z.string(),
    target: z.string().optional(),
    step: z.string().optional(),
    error: z.string().optional(),
    completed: z.array(z.string()).optional(),
    errors: z.array(z.string()).optional(),
  })
  .describe("run log line");
type LogLine = z.infer<typeof LogLine>;

const runsDir = "runs";

export const prLabels: Record<Outcome, string> = {
  pr_ready: "Ready for review",
  gate_failed: "SonarQube gate failed",
  tirion_failed: "Tirion could not fix",
  pr_opened: "Opened, still a draft",
  skipped: "Skipped",
};
const outcomes = Object.keys(prLabels) as Outcome[];

const noError = "no error recorded";
const mishapMessages: Record<string, [MishapKind, (line: LogLine, who: string) => string]> = {
  failed: ["failed", (line, who) => `${who} failed: ${line.error ?? noError}`],
  "step.failed": ["step failed", (line, who) => `${who}: step ${line.step ?? "unknown"} failed: ${line.error ?? noError}`],
  resumed: ["resumed", (line, who) => `${who} resumed after an interruption, keeping finished steps: ${line.completed?.join(", ") || "none"}`],
  "cleanup.failed": ["cleanup", (line, who) => `${who}: Podman cleanup reported errors: ${line.errors?.join("; ") ?? noError}`],
  "podman.failed": ["podman", (line) => `Podman check failed, so no target ran: ${line.error ?? noError}`],
  skipped: ["skipped", (line) => `${line.target ?? "a target"} was already finished for this night, so a later run skipped it`],
};

const closings = [
  "That's the night. Coffee is your department.",
  "No bugs were harmed in the making of this report. Several were reported.",
  "Bedbug is going back to sleep. Poke it if anything above looks wrong.",
  "Every line above has evidence behind it. Feel free to check our work.",
  "The night shift is over. Over to you.",
];

export const plural = (count: number, word: string, pluralWord = `${word}s`): string => `${count} ${count === 1 ? word : pluralWord}`;
const flat = (text: string): string => text.replace(/\\\r?\n/g, " ").replace(/\s+/g, " ").trim();
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" });
const clock = (iso: string): string => clockFormat.format(new Date(iso));
const span = (from: string | undefined, to: string | undefined): number | undefined =>
  from && to ? Date.parse(to) - Date.parse(from) : undefined;

export const escapeMarkdown = (text: string): string => flat(text).replace(/[\\`*_~|<>[\]#@]/g, "\\$&");

function codeSpan(text: string): string {
  const value = flat(text);
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

const tally = (values: string[]): Record<string, number> =>
  values.reduce<Record<string, number>>((counts, value) => ({ ...counts, [value]: (counts[value] ?? 0) + 1 }), {});

export function createReport(): ReportStep {
  return async (results, { db, runId, night, target }) => {
    db.saveReport(runId, night, target.name, results);
    return {
      statuses: tally(results.findings.findings.map((finding) => finding.status)),
      categories: tally(results.findings.findings.map((finding) => finding.category)),
      outcomes: tally(results.triage.items.map((item) => item.fix.outcome)),
    };
  };
}

function readLog(path: string): LogLine[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      const parsed = LogLine.safeParse(parseJson(line));
      return parsed.success ? [parsed.data] : [];
    });
}

function runLogs(night: string): Map<string, LogLine[]> {
  const pattern = new RegExp(`^${night}-([a-z0-9]+)\\.jsonl$`);
  return new Map(
    (existsSync(runsDir) ? readdirSync(runsDir) : []).flatMap((file) => {
      const runId = pattern.exec(file)?.[1];
      return runId ? [[runId, readLog(join(runsDir, file))] as const] : [];
    }),
  );
}

function toReportFinding(target: string, finding: Finding, severity = finding.severity): ReportFinding {
  const detail = finding.evidence[0]?.summary;
  const where = finding.reproduction ?? finding.evidence.find((entry) => entry.location)?.location;
  return {
    target,
    key: finding.key,
    category: finding.category,
    status: finding.status,
    title: finding.title,
    ...(severity ? { severity } : {}),
    ...(detail ? { detail: clip(flat(detail), 200) } : {}),
    ...(where ? { where } : {}),
  };
}

export function buildMorningReport(db: Db, night: string): MorningReport {
  const runs = db.runsForNight(night);
  const logs = runLogs(night);
  const targetOf = new Map(runs.map((run) => [run.id, run.target]));
  for (const [runId, lines] of logs) {
    const started = lines.find((line) => line.event === "started")?.target;
    if (started && !targetOf.has(runId)) targetOf.set(runId, started);
  }

  const targets: TargetSummary[] = [];
  const findings: ReportFinding[] = [];
  const prs: ReportPr[] = [];
  const mishaps: Mishap[] = [];

  for (const run of runs) {
    const body = db.reportFor(run.id);
    const runFindings = body?.findings.findings ?? db.findingsForRun(run.id);
    const triage = body?.triage.items ?? [];
    const firstLog = logs.get(run.id)?.[0]?.at;
    const startedAt = firstLog && firstLog < run.started_at ? firstLog : run.started_at;
    const status: TargetStatus = run.status === "running" ? "unfinished" : run.status;
    const durationMs = span(startedAt, run.finished_at ?? undefined);
    const counts = Object.fromEntries(CheckStatuses.options.map((name) => [name, 0])) as Record<CheckStatus, number>;
    for (const finding of runFindings) {
      counts[finding.status]++;
      const severity = triage.find((item) => item.findingKey === finding.key)?.severity;
      if (finding.status !== "passed") findings.push(toReportFinding(run.target, finding, severity));
    }
    for (const item of triage) {
      prs.push({
        target: run.target,
        findingKey: item.findingKey,
        title: runFindings.find((finding) => finding.key === item.findingKey)?.title ?? item.findingKey,
        severity: item.severity,
        rootCause: item.rootCause,
        outcome: item.fix.outcome,
        ...(item.fix.prUrl ? { prUrl: item.fix.prUrl } : {}),
        ...(item.fix.reason ? { reason: item.fix.reason } : {}),
      });
    }
    if (status === "unfinished")
      mishaps.push({ kind: "unfinished", message: `${run.target} (run ${run.id}) never finished: Bedbug was stopped mid-run or is still running. The next run resumes it.` });
    targets.push({
      target: run.target,
      runId: run.id,
      status,
      startedAt,
      ...(run.finished_at ? { finishedAt: run.finished_at } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
      counts,
    });
  }

  const events = [...logs.values()].flat().sort((a, b) => a.at.localeCompare(b.at));
  for (const line of events) {
    const entry = mishapMessages[line.event];
    if (entry) mishaps.push({ kind: entry[0], message: entry[1](line, `${targetOf.get(line.runId) ?? "unknown target"} (run ${line.runId})`), at: line.at });
  }

  const bySeverity = (a: ReportFinding, b: ReportFinding): number => severityRank(b.severity) - severityRank(a.severity) || a.target.localeCompare(b.target);
  const confirmed = findings.filter((finding) => finding.status === "confirmed").sort(bySeverity);
  const startedAt = [...targets.map((target) => target.startedAt), ...events.slice(0, 1).map((line) => line.at)].sort()[0];
  const finishedAt = targets.flatMap((target) => (target.finishedAt ? [target.finishedAt] : [])).sort().at(-1);
  const durationMs = span(startedAt, finishedAt);
  return {
    night,
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
    targets,
    findings: { api: confirmed.filter((finding) => finding.category === "api"), docs: confirmed.filter((finding) => finding.category === "docs") },
    prs: Object.fromEntries(outcomes.map((outcome) => [outcome, prs.filter((pr) => pr.outcome === outcome)])) as Record<Outcome, ReportPr[]>,
    checks: findings.filter((finding) => finding.status === "blocked" || finding.status === "unverified").sort(bySeverity),
    mishaps,
  };
}

const sentence = ([first, ...rest]: string[]): string => `${first ?? ""}${rest.length ? `; ${rest.join(", ")}` : ""}.`;

export function headline(report: MorningReport): string {
  const { api, docs } = report.findings;
  if (!report.targets.length)
    return report.mishaps.some((mishap) => mishap.kind === "podman")
      ? "Bedbug checked nothing last night: the Podman check failed."
      : "Bedbug has nothing to report for this night: no target ran.";
  const problems = [api.length ? plural(api.length, "API problem") : "", docs.length ? plural(docs.length, "docs problem") : ""].filter(Boolean);
  const ready = report.prs.pr_ready.length;
  const gated = report.prs.gate_failed.length;
  const unfinished = report.targets.filter((target) => target.status !== "finished").length;
  return sentence(
    [
      `Bedbug checked ${plural(report.targets.length, "target")} overnight and ${problems.length ? `confirmed ${problems.join(" and ")}` : "found nothing broken"}`,
      ready ? `${plural(ready, "fix", "fixes")} ${ready === 1 ? "is" : "are"} ready for review` : problems.length ? "no fix is ready for review yet" : "",
      gated ? `${plural(gated, "pull request")} failed the SonarQube gate` : "",
      unfinished ? `${plural(unfinished, "run")} did not finish` : "",
    ].filter(Boolean),
  );
}

const closing = (night: string): string =>
  closings[[...night].reduce((sum, char) => sum + char.charCodeAt(0), 0) % closings.length] ?? "";

const listItem = (lines: string[]): string => lines.join("  \n");

const findingLines = (finding: ReportFinding, label: string): string => listItem([
  `- **${label}** ${escapeMarkdown(finding.target)}: ${escapeMarkdown(finding.title)}${finding.where ? ` · ${codeSpan(finding.where)}` : ""}`,
  ...(finding.detail ? [`  ${escapeMarkdown(finding.detail)}`] : []),
]);

const prLines = (pr: ReportPr): string => listItem([
  `- **${pr.severity}** ${escapeMarkdown(pr.target)}: ${escapeMarkdown(pr.title)} · ${pr.prUrl ? `<${pr.prUrl}>` : "no pull request"}`,
  `  Root cause: ${escapeMarkdown(pr.rootCause)}`,
  ...(pr.reason ? [`  Why: ${escapeMarkdown(pr.reason)}`] : []),
]);

const section = (title: string, items: string[], empty: string): string[] => ["", `## ${title}`, "", ...(items.length ? items : [empty])];

export function renderMarkdown(report: MorningReport): string {
  const timing = [
    plural(report.targets.length, "target"),
    report.startedAt ? `started ${clock(report.startedAt)}` : "",
    report.finishedAt ? `finished ${clock(report.finishedAt)}` : "",
    report.durationMs === undefined ? "" : `took ${formatDuration(report.durationMs)}`,
  ].filter(Boolean);
  const table = report.targets.length
    ? [
        "",
        "| Target | Status | Started | Took | Confirmed | Unverified | Blocked | Passed |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ...report.targets.map(
          ({ target, status, startedAt, durationMs, counts }) =>
            `| ${escapeMarkdown(target)} | **${status}** | ${clock(startedAt)} | ${durationMs === undefined ? "–" : formatDuration(durationMs)} | ${counts.confirmed} | ${counts.unverified} | ${counts.blocked} | ${counts.passed} |`,
        ),
      ]
    : [];
  const prItems = outcomes.flatMap((outcome) =>
    report.prs[outcome].length ? ["", `### ${prLabels[outcome]}`, "", ...report.prs[outcome].map(prLines)] : [],
  );
  const severityLines = (finding: ReportFinding): string => findingLines(finding, finding.severity ?? "unrated");
  return [
    `# Morning Report for ${report.night}`,
    "",
    headline(report),
    "",
    timing.join(" · "),
    ...table,
    ...section("API findings", report.findings.api.map(severityLines), "No confirmed API problems. The endpoints behaved."),
    ...section("Docs findings", report.findings.docs.map(severityLines), "No confirmed docs problems. The docs match the API."),
    ...section("Pull requests", prItems.slice(1), "No pull requests this time."),
    ...section(
      "Blocked or unverified checks",
      report.checks.map((finding) => findingLines(finding, finding.status)),
      "Nothing blocked or unverified: every check reached a verdict.",
    ),
    ...section(
      "What went wrong with Bedbug",
      report.mishaps.map((mishap) => `- **${mishap.kind}** ${escapeMarkdown(mishap.message)}${mishap.at ? ` (${clock(mishap.at)})` : ""}`),
      "Nothing. Bedbug had an uneventful night.",
    ),
    "",
    "---",
    "",
    `_${closing(report.night)}_`,
    "",
  ].join("\n");
}

