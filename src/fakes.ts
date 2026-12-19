import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import type { Finding, Triage } from "./contracts.ts";
import { createRunLog } from "./runlog.ts";
import type { NightOptions } from "./daemon.ts";
import type { Db } from "./db.ts";
import type { Operations } from "./agents.ts";

export type FakeOptions = { blockFix?: boolean; confirmed?: boolean; containerize?: string; failHealth?: boolean };

export const night = "2026-12-19";
export const nightTime = new Date(2026, 11, 19, 3);

const observedAt = "2026-12-19T03:00:00.000Z";
export const apiFinding: Finding = {
  key: "api500",
  category: "api",
  status: "confirmed",
  severity: "high",
  title: "GET /users returns 500",
  evidence: [{ kind: "http", summary: "500", observedAt }],
};
const docsFinding: Finding = { key: "docsok", category: "docs", status: "passed", title: "README links resolve", evidence: [] };
const plan = { source: "existing", containerfile: "Containerfile", buildContext: ".", port: 3000, healthPath: "/health", env: {}, services: [], risks: [] };

export const count = (dir: string, name: string): number => {
  const file = join(dir, "counts", name);
  return existsSync(file) ? readFileSync(file, "utf8").length : 0;
};

const shopFindings: Finding[] = [
  {
    ...apiFinding,
    reproduction: "curl -i http://127.0.0.1:8080/users",
    evidence: [{ kind: "http", summary: "GET /users answered 500 Internal Server Error", request: { method: "GET", url: "/users" }, response: { status: 500 }, observedAt }],
  },
  {
    key: "docsmissing",
    category: "docs",
    status: "confirmed",
    severity: "low",
    title: "README links to docs/setup_guide.md, which does not exist",
    evidence: [{ kind: "file", summary: "docs/setup_guide.md is missing", location: "README.md:14", observedAt }],
    reproduction: "README.md:14",
  },
  {
    key: "linkdown",
    category: "docs",
    status: "unverified",
    title: "Link <script>alert(1)</script> @everyone timed out",
    evidence: [{ kind: "link", summary: "https://status.example.com timed out after 10 s", location: "README.md:30", observedAt }],
    reproduction: "README.md:30",
  },
  ...["GET /health", "GET /users/1", "README anchors"].map((title, index): Finding => ({ key: `pass${index}`, category: "api", status: "passed", title, evidence: [] })),
];

const shopTriage: Triage = {
  schemaVersion: 1,
  runId: "shoprun1",
  target: "shop-api",
  items: [
    { findingKey: "api500", severity: "high", rootCause: "The users handler throws on an empty table.", fix: { outcome: "pr_ready", prUrl: "https://github.com/acme/shop-api/pull/7" } },
    {
      findingKey: "docsmissing",
      severity: "low",
      rootCause: "The setup guide was renamed without updating the README.",
      fix: { outcome: "gate_failed", prUrl: "https://github.com/acme/shop-api/pull/8", reason: "SonarQube quality gate failed (still failing after one round of fixes)" },
    },
  ],
};

export function seedNight(dir: string, db: Db): string {
  const runsDir = join(dir, "runs");
  const runLog = (runId: string, target: string, events: [string, Record<string, unknown>?][]): void => {
    const log = createRunLog(runId, night, runsDir);
    db.startRun(runId, night, target);
    log.write("started", { target });
    for (const [event, data] of events) log.write(event, data);
  };
  createRunLog("night", night, runsDir).write("podman", { summary: "podman 5.4 rootless" });

  runLog("shoprun1", "shop-api", [["finished"]]);
  for (const finding of shopFindings) db.upsertFinding("shoprun1", "shop-api", finding);
  db.saveReport("shoprun1", night, "shop-api", { findings: { schemaVersion: 1, runId: "shoprun1", target: "shop-api", findings: shopFindings }, triage: shopTriage });
  db.finishRun("shoprun1", "finished");

  runLog("blogrun2", "blog-api", [["failed", { error: "git clone failed: repository not found" }]]);
  db.finishRun("blogrun2", "failed");

  runLog("authrun3", "auth-api", [["resumed", { checkpoint: "cp1", completed: ["input", "containerize", "inventory-docs", "probe"] }], ["finished"]]);
  const passed: Finding = { key: "authok", category: "api", status: "passed", title: "POST /login", evidence: [] };
  db.upsertFinding("authrun3", "auth-api", passed);
  db.saveReport("authrun3", night, "auth-api", {
    findings: { schemaVersion: 1, runId: "authrun3", target: "auth-api", findings: [passed] },
    triage: { schemaVersion: 1, runId: "authrun3", target: "auth-api", items: [] },
  });
  db.finishRun("authrun3", "finished");
  return runsDir;
}

export function fakeNight(dir: string, db: Db, options: FakeOptions = {}) {
  mkdirSync(join(dir, "counts"), { recursive: true });
  const hit = (name: string): void => appendFileSync(join(dir, "counts", name), "x");
  const workspace = join(dir, "pods", "demo", "repo");
  mkdirSync(workspace, { recursive: true });
  const provider = functionModel({
    id: "fake:model",
    respond: (request) => {
      if (JSON.stringify(request.messages).includes("Podman")) {
        hit("containerize");
        return options.containerize ?? JSON.stringify(plan);
      }
      hit("triage");
      const rootCause = "The handler throws on an empty table.";
      return JSON.stringify({
        items: [apiFinding.key, apiFinding.key, "unknown"].map((findingKey) => ({ findingKey, severity: "high", rootCause })),
      });
    },
  });
  const operations: Partial<Operations> = {
    checkPodman: async () => "podman fake",
    checkout: async () => {
      hit("checkout");
      return workspace;
    },
    inventoryDocs: async (_workspace, runId, target) => {
      hit("inventory-docs");
      return { schemaVersion: 1, runId, target, links: [], examples: [], checks: [docsFinding] };
    },
    buildImage: async () => "bedbug-demo:fake",
    startPod: async () => ({ pod: "p", container: "c", network: "n", baseUrl: "http://127.0.0.1:9" }),
    waitHealthy: async () => {
      if (options.failHealth) throw new Error("http://127.0.0.1:9/health not healthy");
      return 200;
    },
    probeApi: async ({ runId, target, inventory }) => {
      hit("probe");
      return { schemaVersion: 1, runId, target, findings: [...inventory.checks, ...(options.confirmed === false ? [] : [apiFinding])] };
    },
    podLogs: async () => "listening on 3000",
    cleanup: async () => {
      hit("cleanup");
      return [];
    },
  };
  return {
    home: dir,
    db,
    provider,
    operations,
    config: {
      schedule: "0 2 * * *",
      model: "fake:model",
      limits: { cpus: 1, memory: "1g", pids: 64, targetMinutes: 5, maxFixes: 3, tirionMinutes: 20, gateMinutes: 20 },
      targets: [{ name: "demo", git: "https://example.invalid/demo.git", branch: "main" }],
    },
    fix: async (triage) => {
      hit("fix");
      if (options.blockFix) await new Promise(() => setInterval(() => {}, 1 << 30));
      return { ...triage, items: triage.items.map((item) => ({ ...item, fix: { outcome: "skipped", reason: "fake" } })) };
    },
    report: async ({ findings, triage }) => {
      hit("report");
      return { findings: findings.findings.map((finding) => finding.key), fixed: triage.items.map((item) => item.findingKey) };
    },
  } satisfies NightOptions;
}
