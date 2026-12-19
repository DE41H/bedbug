import assert from "node:assert/strict";
import { test } from "node:test";
import { ContainerPlan, Findings, Triage, findingKey, parse } from "./contracts.ts";

const envelope = { schemaVersion: 1, runId: "run-1", target: "api" } as const;

test("step outputs round-trip through JSON", () => {
  const findings = {
    ...envelope,
    findings: [
      {
        key: findingKey("api", "api", "GET /users", "500"),
        category: "api",
        status: "confirmed",
        severity: "high",
        title: "GET /users returns 500",
        evidence: [
          {
            kind: "http",
            summary: "server error",
            request: { method: "GET", url: "http://127.0.0.1:4000/users" },
            response: { status: 500 },
            observedAt: "2026-12-19T01:00:00.000Z",
          },
        ],
        reproduction: "curl -i http://127.0.0.1:4000/users",
      },
    ],
  };
  assert.deepEqual(parse(Findings, JSON.parse(JSON.stringify(findings))), findings);

  const triage = {
    ...envelope,
    items: [{ findingKey: "abc", severity: "low", rootCause: "typo", fix: { outcome: "skipped", reason: "unverified" } }],
  };
  assert.deepEqual(parse(Triage, triage), triage);
});

test("parse rejects bad input and names the schema", () => {
  assert.throws(() => parse(Findings, { ...envelope, schemaVersion: 2, findings: [] }), /Invalid Findings/);
  assert.throws(
    () =>
      parse(ContainerPlan, {
        ...envelope,
        source: "downloaded",
        containerfile: "Containerfile",
        buildContext: ".",
        port: 0,
        healthPath: "/health",
        env: {},
        services: [],
        risks: [],
      }),
    /Invalid ContainerPlan/,
  );
});

test("findingKey is stable and distinguishes inputs", () => {
  const key = findingKey("api", "docs", "README.md:12", "404");
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.equal(findingKey("api", "docs", "README.md:12", "404"), key);
  assert.notEqual(findingKey("api", "docs", "README.md:13", "404"), key);
  assert.notEqual(findingKey("api", "api", "README.md:12", "404"), key);
});
