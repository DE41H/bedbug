import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

export const CheckStatus = z.enum(["confirmed", "unverified", "blocked", "passed"]).describe("CheckStatus");
export type CheckStatus = z.infer<typeof CheckStatus>;

export const Severity = z.enum(["low", "medium", "high", "critical"]).describe("Severity");
export type Severity = z.infer<typeof Severity>;

export type RunStatus = "running" | "finished" | "failed";
export type ActionKind = "pr" | "discord";
export type ActionStatus = "intent" | "done" | "failed";

export const text = z.string().min(1);
export const idPattern = /^[a-z0-9][a-z0-9-]*$/;
const line = z.number().int().positive();

export const Evidence = z
  .object({
    kind: z.enum(["http", "openapi", "file", "link", "log", "command"]),
    summary: text,
    location: text.optional(),
    request: z.object({ method: text, url: text }).optional(),
    response: z.object({ status: z.number().int(), excerpt: z.string().optional() }).optional(),
    observedAt: z.iso.datetime(),
  })
  .describe("Evidence");
export type Evidence = z.infer<typeof Evidence>;

export const Finding = z
  .object({
    key: text,
    category: z.enum(["api", "docs"]),
    status: CheckStatus,
    severity: Severity.optional(),
    title: text,
    evidence: z.array(Evidence),
    reproduction: text.optional(),
  })
  .describe("Finding");
export type Finding = z.infer<typeof Finding>;

export const TriageItem = z
  .object({
    findingKey: text,
    severity: Severity,
    rootCause: text,
    fix: z.object({
      outcome: z.enum(["pr_opened", "pr_ready", "gate_failed", "tirion_failed", "skipped"]),
      prUrl: z.url().optional(),
      reason: text.optional(),
    }),
  })
  .describe("TriageItem");
export type TriageItem = z.infer<typeof TriageItem>;

const envelope = {
  schemaVersion: z.literal(1),
  runId: text,
  target: text,
};

export const ContainerPlan = z
  .object({
    ...envelope,
    source: z.enum(["existing", "generated"]),
    containerfile: text,
    buildContext: text,
    port: z.number().int().min(1).max(65535),
    healthPath: text,
    env: z.record(z.string(), z.string()),
    services: z.array(text),
    risks: z.array(text),
  })
  .describe("ContainerPlan");
export type ContainerPlan = z.infer<typeof ContainerPlan>;

export const DocsInventory = z
  .object({
    ...envelope,
    links: z.array(
      z.object({ url: text, sourceFile: text, line, kind: z.enum(["local", "anchor", "external"]) }),
    ),
    examples: z.array(
      z.object({ method: text, path: text, body: z.string().optional(), sourceFile: text, line, raw: text }),
    ),
    openapiPath: text.optional(),
    checks: z.array(Finding),
  })
  .describe("DocsInventory");
export type DocsInventory = z.infer<typeof DocsInventory>;

export const Findings = z.object({ ...envelope, findings: z.array(Finding) }).describe("Findings");
export type Findings = z.infer<typeof Findings>;

export const Triage = z.object({ ...envelope, items: z.array(TriageItem) }).describe("Triage");
export type Triage = z.infer<typeof Triage>;

export const now = (): string => new Date().toISOString();
export const clip = (text: string, length: number): string => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
export const severityRank = (severity?: Severity): number => (severity ? Severity.options.indexOf(severity) : -1);

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function findingKey(target: string, category: Finding["category"], location: string, signature: string): string {
  return createHash("sha256").update([target, category, location, signature].join("\0")).digest("hex").slice(0, 16);
}

type Located = { sourceFile: string; line: number };
type FindingInput = Pick<Finding, "category" | "status" | "severity" | "title" | "evidence"> & {
  signature: string;
  location: string;
  reproduction: string;
};

export const at = ({ sourceFile, line }: Located): string => `${sourceFile}:${line}`;

export function finding(target: string, { category, status, severity, title, signature, location, evidence, reproduction }: FindingInput): Finding {
  return {
    key: findingKey(target, category, location, signature),
    category,
    status,
    ...(severity ? { severity } : {}),
    title,
    evidence,
    ...(status === "passed" ? {} : { reproduction }),
  };
}

export function docsFinding(target: string, link: Located, status: CheckStatus, title: string, signature: string, evidence: Omit<Evidence, "location" | "observedAt">): Finding {
  return finding(target, {
    category: "docs",
    status,
    title,
    signature,
    location: link.sourceFile,
    evidence: [{ ...evidence, location: at(link), observedAt: now() }],
    reproduction: at(link),
  });
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel.split(sep)[0] !== ".." && !isAbsolute(rel);
}

function realPath(path: string): string {
  let existing = resolve(path);
  const missing: string[] = [];
  while (!lstatSync(existing, { throwIfNoEntry: false })) {
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...missing);
}

export function isRealWithin(root: string, path: string): boolean {
  try {
    return isWithin(realPath(root), realPath(path));
  } catch {
    return false;
  }
}

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid ${schema.description ?? "input"}: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}
