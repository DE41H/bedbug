import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import type { Finding } from "./contracts.ts";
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
