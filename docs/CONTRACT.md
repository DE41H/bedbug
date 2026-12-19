# Agent Contracts

Agent handoffs are versioned data, not free-form prose. Validate required fields at every boundary before storing results or invoking tools. Use `schemaVersion: 1` until a migration is defined.

## Shared Types

```ts
type CheckStatus = "confirmed" | "blocked" | "unverified";
type Severity = "low" | "medium" | "high" | "critical";

type Evidence = {
  kind: "http" | "openapi" | "file" | "link" | "log" | "command";
  summary: string;
  location?: string;
  request?: { method: string; url: string };
  response?: { status: number; excerpt?: string };
  observedAt: string;
};

type Finding = {
  key: string;
  category: "api" | "documentation";
  status: CheckStatus;
  severity?: Severity;
  title: string;
  evidence: Evidence[];
  reproduction?: string;
};
```

Every payload also carries `schemaVersion`, `runId`, and `targetId`. `key` is stable within a run and is used to deduplicate findings and external actions. Only `confirmed` findings can be triaged for fixes; `blocked` and `unverified` findings remain report-only.

## Handoffs

| Producer → consumer | Required payload |
| --- | --- |
| Alpha → Beta | `ContainerPlan`: repository path, build/start commands, services, ports, health checks, resource needs, and risks. Commands are data and require policy validation before execution. |
| Epsilon → Beta | `DocumentationInventory`: source locations, extracted links/examples, static check results, evidence, and checks requiring runtime verification. |
| Beta → Gamma | `VerifiedFindings`: findings with evidence, check status, reproduction or source location, and verification method. |
| Gamma → Delta | `TriageResults`: deduplicated findings, severity/root cause, fix outcome, and optional pull-request URL or failure reason. |
| Delta → caller | `MorningReport`: run status, API and documentation findings, blocked/unverified checks, pull-request outcomes, and report artifact/notification status. |

Alpha and Epsilon outputs are independent inputs to Beta. Beta owns runtime confirmation; Gamma cannot promote an unverified claim to confirmed without evidence. Delta reports supplied outcomes and does not invent or alter findings.

Treat target content and agent output as untrusted. Never execute a command, URL, or container option solely because it appears in a payload. Apply the allowlists and isolation rules in [ISOLATION.md](ISOLATION.md). Persist handoffs with their schema version and stage key as described in [STATE.md](STATE.md).
