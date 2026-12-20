import { resolve } from "node:path";
import SwaggerParser from "@apidevtools/swagger-parser";
import { z } from "zod";
import {
  at,
  type CheckStatus,
  type DocsInventory,
  docsFinding,
  type Evidence,
  type Finding,
  Findings,
  finding,
  isRealWithin,
  now,
  parse,
  type Severity,
} from "./contracts.ts";
import { errorMessage } from "./exec.ts";

type Example = DocsInventory["examples"][number];
type Request = Pick<Example, "method" | "path" | "body">;
type Verdict = { category: Finding["category"]; status: CheckStatus; severity?: Severity; title: string; signature: string };
type Outcome = { kind: "response"; status: number; excerpt: string } | { kind: "timeout" } | { kind: "error"; detail: string };
type Probe = Request & { label: string; requiresAuth: boolean; responses: string[]; example?: Example };
type ProbeInput = {
  runId: string;
  target: string;
  baseUrl: string;
  workspace: string;
  inventory: DocsInventory;
  logs: () => Promise<string>;
  signal?: AbortSignal;
};

const requestTimeoutMs = 10_000;
const probedMethods = ["get", "post", "put", "patch"] as const;
const stringSamples: Record<string, string> = {
  "date-time": "2026-01-01T00:00:00Z",
  date: "2026-01-01",
  email: "bedbug@example.com",
  uuid: "00000000-0000-4000-8000-000000000000",
  uri: "https://example.com",
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function sample(schema: unknown, depth = 0): unknown {
  if (!isRecord(schema)) return undefined;
  if (schema["example"] !== undefined) return schema["example"];
  if (schema["default"] !== undefined) return schema["default"];
  if (Array.isArray(schema["enum"]) && schema["enum"].length > 0) return schema["enum"][0];
  if (depth > 5) return undefined;
  if (Array.isArray(schema["allOf"])) {
    return Object.assign({}, ...schema["allOf"].map((part) => sample(part, depth + 1)).filter(isRecord));
  }
  const variants = schema["oneOf"] ?? schema["anyOf"];
  if (Array.isArray(variants)) return sample(variants[0], depth + 1);
  const type = Array.isArray(schema["type"]) ? schema["type"].find((entry) => entry !== "null") : schema["type"];
  if (type === "object" || isRecord(schema["properties"])) {
    const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
    return Object.fromEntries(Object.entries(properties).map(([name, property]) => [name, sample(property, depth + 1)]));
  }
  if (type === "array") return [sample(schema["items"], depth + 1)].filter((item) => item !== undefined);
  if (type === "string") return stringSamples[String(schema["format"])] ?? "bedbug";
  if (type === "integer" || type === "number") return 1;
  if (type === "boolean") return true;
  return undefined;
}

const Parameter = z.looseObject({ name: z.string(), in: z.string(), required: z.boolean().optional(), schema: z.unknown().optional(), example: z.unknown().optional() });
type Parameter = z.infer<typeof Parameter>;
const Security = z.array(z.record(z.string(), z.unknown())).optional();
const Operation = z.looseObject({
  parameters: z.array(Parameter).default([]),
  requestBody: z
    .looseObject({ content: z.record(z.string(), z.looseObject({ schema: z.unknown().optional(), example: z.unknown().optional() })).default({}) })
    .optional(),
  responses: z.record(z.string(), z.unknown()).default({}),
  security: Security,
});
const OpenApi = z
  .looseObject({
    paths: z
      .record(
        z.string(),
        z.looseObject({ parameters: z.array(Parameter).default([]) }),
      )
      .default({}),
    security: Security,
    basePath: z.string().optional(),
    servers: z.array(z.looseObject({ url: z.string() })).optional(),
  })
  .describe("OpenAPI document");
type OpenApi = z.infer<typeof OpenApi>;

function basePathOf(spec: OpenApi): string {
  const server = spec.servers?.[0]?.url ?? "";
  const path = spec.basePath ?? (/^(https?:\/\/|\/)/.test(server) ? new URL(server, "http://localhost").pathname : "");
  return path.replace(/\/+$/, "");
}

const parameterValue = (parameter: Parameter | undefined): string =>
  String(parameter?.example ?? sample(parameter?.schema ?? parameter) ?? 1);

function operationProbes(spec: OpenApi): { probes: Probe[]; templates: string[] } {
  const base = basePathOf(spec);
  const probes: Probe[] = [];
  for (const [template, item] of Object.entries(spec.paths)) {
    for (const method of probedMethods) {
      const parsed = Operation.safeParse(item[method]);
      if (!parsed.success) continue;
      const operation = parsed.data;
      const parameters = [...operation.parameters, ...item.parameters];
      const path = template.replace(/\{([^}]+)\}/g, (_, name: string) =>
        encodeURIComponent(parameterValue(parameters.find((parameter) => parameter.in === "path" && parameter.name === name))),
      );
      const query = new URLSearchParams(
        parameters.filter((parameter) => parameter.in === "query" && parameter.required).map((parameter) => [parameter.name, parameterValue(parameter)]),
      ).toString();
      const content = operation.requestBody?.content ?? {};
      const media = content["application/json"] ?? Object.entries(content).find(([type]) => type.includes("json"))?.[1];
      const bodyParameter = parameters.find((parameter) => parameter.in === "body");
      const body = media ? JSON.stringify(media.example ?? sample(media.schema)) : bodyParameter ? JSON.stringify(sample(bodyParameter.schema)) : undefined;
      const security = operation.security ?? spec.security ?? [];
      probes.push({
        method: method.toUpperCase(),
        path: `${base}${path}${query ? `?${query}` : ""}`,
        ...(body === undefined ? {} : { body }),
        label: `${base}${template}`,
        requiresAuth: security.length > 0 && security.every((requirement) => Object.keys(requirement).length > 0),
        responses: Object.keys(operation.responses),
      });
    }
  }
  return { probes, templates: Object.keys(spec.paths).map((template) => `${base}${template}`) };
}

function templateMatcher(templates: string[]): (path: string) => string | undefined {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = templates.map((template) => ({
    template,
    pattern: new RegExp(`^${template.split(/\{[^}]+\}/).map(escape).join("[^/]+")}/?$`),
  }));
  return (path) => patterns.find(({ pattern }) => pattern.test(path.split("?")[0] ?? path))?.template;
}

const documented = (responses: string[], status: number): boolean =>
  responses.some((code) => code === String(status) || code.toUpperCase() === `${String(status)[0]}XX` || code === "default");

function verdictFor(probe: Probe, outcome: Outcome): Verdict {
  const name = `${probe.method} ${probe.label}`;
  if (outcome.kind === "timeout") {
    return { category: "api", status: "confirmed", severity: "medium", title: `${name} timed out after ${requestTimeoutMs / 1000} s`, signature: "timeout" };
  }
  if (outcome.kind === "error") {
    return { category: probe.example ? "docs" : "api", status: "unverified", title: `${name} request failed: ${outcome.detail}`, signature: "request-error" };
  }
  const { status } = outcome;
  if (status >= 500) return { category: "api", status: "confirmed", severity: "high", title: `${name} returns ${status}`, signature: "server-error" };
  if (probe.example) {
    const broken = status === 404 || status === 405;
    return {
      category: "docs",
      status: broken ? "confirmed" : "passed",
      title: `Documented example ${probe.method} ${probe.path} returns ${status}`,
      signature: broken ? "example-broken" : "example-ok",
    };
  }
  if (probe.requiresAuth && status >= 200 && status < 300) {
    return { category: "api", status: "confirmed", severity: "critical", title: `Auth bypass: ${name} returns ${status} without credentials`, signature: "auth-bypass" };
  }
  return documented(probe.responses, status)
    ? { category: "api", status: "passed", title: `${name} returns documented status ${status}`, signature: "documented-status" }
    : { category: "api", status: "unverified", title: `${name} returns undocumented status ${status}`, signature: "undocumented-status" };
}

function curlReproduction({ method, path, body }: Request): string {
  const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
  const url = `"$BASE_URL${path.replace(/["$`\\]/g, "\\$&")}"`;
  return [`curl -i -X ${method} ${url}`, ...(body === undefined ? [] : [`-H 'content-type: application/json' -d ${quote(body)}`])].join(" ");
}

async function send(baseUrl: string, { method, path, body }: Request, signal?: AbortSignal): Promise<Outcome> {
  const contentType = body === undefined ? undefined : /^\s*[[{]/.test(body) ? "application/json" : "application/x-www-form-urlencoded";
  const timeout = AbortSignal.timeout(requestTimeoutMs);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body === undefined || contentType === undefined ? {} : { body, headers: { "content-type": contentType } }),
    });
    return { kind: "response", status: response.status, excerpt: method === "HEAD" ? "" : (await response.text()).slice(0, 500) };
  } catch (error) {
    return error instanceof Error && error.name === "TimeoutError" ? { kind: "timeout" } : { kind: "error", detail: errorMessage(error) };
  }
}

function localBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) {
    throw new Error(`Refusing to probe ${baseUrl}: only http://127.0.0.1 is allowed`);
  }
  return url.origin;
}

const refPath = (url: string): string => decodeURIComponent(url.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));

async function loadSpec(root: string, openapiPath: string): Promise<OpenApi> {
  const path = resolve(root, openapiPath);
  if (!isRealWithin(root, path)) throw new Error(`${openapiPath} is outside the workspace`);
  return parse(
    OpenApi,
    await SwaggerParser.dereference(path, { resolve: { http: false, file: { canRead: (file: { url: string }) => isRealWithin(root, refPath(file.url)) } } }),
  );
}

export async function probeApi({ runId, target, baseUrl, workspace, inventory, logs, signal }: ProbeInput): Promise<Findings> {
  const base = localBaseUrl(baseUrl);
  const root = resolve(workspace);
  const findings: Finding[] = [...inventory.checks];
  let probes: Probe[] = [];
  let matchTemplate: ((path: string) => string | undefined) | undefined;
  if (inventory.openapiPath) {
    try {
      const operations = operationProbes(await loadSpec(root, inventory.openapiPath));
      probes = operations.probes;
      matchTemplate = templateMatcher(operations.templates);
    } catch (error) {
      findings.push(
        finding(target, {
          category: "api",
          status: "blocked",
          title: `OpenAPI file ${inventory.openapiPath} could not be loaded`,
          signature: "openapi-load",
          location: inventory.openapiPath,
          evidence: [{ kind: "openapi", summary: errorMessage(error), location: inventory.openapiPath, observedAt: now() }],
          reproduction: inventory.openapiPath,
        }),
      );
    }
  }
  for (const example of inventory.examples) {
    const template = matchTemplate?.(example.path);
    if (matchTemplate && template === undefined) {
      findings.push(
        docsFinding(target, example, "confirmed", `Example uses an undocumented route: ${example.method} ${example.path}`, `undocumented-route:${example.method} ${example.path}`, {
          kind: "openapi",
          summary: `${example.path} matches no path in ${inventory.openapiPath}`,
        }),
      );
    }
    probes.push({
      method: example.method,
      path: example.path,
      ...(example.body === undefined ? {} : { body: example.body }),
      label: template ?? example.path.split("?")[0] ?? example.path,
      requiresAuth: false,
      responses: [],
      example,
    });
  }
  probes.sort((a, b) => Number(a.method !== "GET") - Number(b.method !== "GET"));
  for (const probe of probes) {
    signal?.throwIfAborted();
    const outcome = await send(base, probe, signal);
    signal?.throwIfAborted();
    const verdict = verdictFor(probe, outcome);
    const evidence: Evidence[] = [
      {
        kind: "http",
        summary: verdict.title,
        request: { method: probe.method, url: `${base}${probe.path}` },
        ...(outcome.kind === "response" ? { response: { status: outcome.status, excerpt: outcome.excerpt } } : {}),
        observedAt: now(),
      },
    ];
    if (probe.example) evidence.push({ kind: "file", summary: probe.example.raw, location: at(probe.example), observedAt: now() });
    if (verdict.status === "confirmed" && verdict.category === "api" && verdict.severity === "high") {
      const tail = (await logs().catch((error: unknown) => `logs unavailable: ${errorMessage(error)}`)).slice(-2000).trim();
      if (tail) evidence.push({ kind: "log", summary: tail, observedAt: now() });
    }
    const docsSource = verdict.category === "docs" ? probe.example?.sourceFile : undefined;
    findings.push(
      finding(target, {
        ...verdict,
        location: docsSource ?? `${probe.method} ${probe.label}`,
        signature: docsSource ? `${probe.method} ${probe.path}:${verdict.signature}` : verdict.signature,
        evidence,
        reproduction: curlReproduction(probe),
      }),
    );
  }
  const unique = findings.filter((item, index) => findings.findIndex((other) => other.key === item.key) === index);
  return parse(Findings, { schemaVersion: 1, runId, target, findings: unique });
}
