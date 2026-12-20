import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import SwaggerParser from "@apidevtools/swagger-parser";
import { load } from "cheerio";
import MarkdownIt from "markdown-it";
import { z } from "zod";
import {
  type CheckStatus,
  DocsInventory,
  type Evidence,
  type Finding,
  Findings,
  type Severity,
  findingKey,
  isRealWithin,
  parse,
} from "./contracts.ts";
import { type FetchResult, safeFetch } from "./fetch.ts";
import { errorMessage } from "./pod.ts";

type Link = DocsInventory["links"][number];
type Example = DocsInventory["examples"][number];
type Request = { method: string; path: string; body?: string };
type Located = { sourceFile: string; line: number };
type Block = { line: number; content: string };
type Scan = { hrefs: { href: string; line: number }[]; blocks: Block[] };
type Verdict = { category: Finding["category"]; status: CheckStatus; severity?: Severity; title: string; signature: string };
type Outcome = { kind: "response"; status: number; excerpt: string } | { kind: "timeout" } | { kind: "error"; detail: string };
type Probe = Request & { label: string; requiresAuth: boolean; responses: string[]; example?: Example };
type FindingInput = Verdict & { location: string; evidence: Evidence[]; reproduction: string };

type LinkChecker = (url: string) => Promise<FetchResult>;
type ProbeInput = {
  runId: string;
  target: string;
  baseUrl: string;
  workspace: string;
  inventory: DocsInventory;
  logs: () => Promise<string>;
  signal?: AbortSignal;
};

const skippedDirs = new Set(["node_modules", ".git", "dist", "build", "vendor"]);
const maxDocFiles = 200;
const linkConcurrency = 4;
const requestTimeoutMs = 10_000;
const allowedMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH"]);
const probedMethods = ["get", "post", "put", "patch"] as const;
const localHosts = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);
const placeholderPattern = /^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*)/;
const shellSeparators = new Set(["|", "||", "&&", ";", ">", ">>"]);
const dataFlags = new Set(["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--json"]);
const valueFlags = new Set([
  "-H",
  "--header",
  "-o",
  "--output",
  "-u",
  "--user",
  "-A",
  "--user-agent",
  "-b",
  "--cookie",
  "-c",
  "--cookie-jar",
  "-e",
  "--referer",
  "-F",
  "--form",
  "-w",
  "--write-out",
  "-m",
  "--max-time",
  "--connect-timeout",
  "-x",
  "--proxy",
  "-T",
  "--upload-file",
]);
const openapiCandidates = ["", "docs/", "api/"].flatMap((dir) =>
  ["openapi", "swagger"].flatMap((name) => ["yaml", "yml", "json"].map((ext) => `${dir}${name}.${ext}`)),
);
const stringSamples: Record<string, string> = {
  "date-time": "2026-01-01T00:00:00Z",
  date: "2026-01-01",
  email: "bedbug@example.com",
  uuid: "00000000-0000-4000-8000-000000000000",
  uri: "https://example.com",
};
const markdown = new MarkdownIt({ html: true });

const now = (): string => new Date().toISOString();
const toPosix = (path: string): string => path.split(sep).join("/");
const at = ({ sourceFile, line }: Located): string => `${sourceFile}:${line}`;
const withoutFragment = (url: string): string => url.split("#")[0] ?? url;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function finding(target: string, { category, status, severity, title, signature, location, evidence, reproduction }: FindingInput): Finding {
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

function docsFinding(target: string, link: Located, status: CheckStatus, title: string, signature: string, evidence: Omit<Evidence, "location" | "observedAt">): Finding {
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

async function mapLimit<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) results[index] = await map(items[index] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function docFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !skippedDirs.has(entry.name)) walk(path);
      else if (entry.isFile()) files.push(toPosix(relative(root, path)));
    }
  };
  walk(root);
  const rank = (file: string): number =>
    /^readme[^/]*\.md$/i.test(file) ? 0 : /^docs\/.+\.md$/i.test(file) ? 1 : /\.html?$/i.test(file) ? 2 : 3;
  return files
    .filter((file) => rank(file) < 3)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .slice(0, maxDocFiles);
}

function scanMarkdown(source: string): Scan {
  const scan: Scan = { hrefs: [], blocks: [] };
  for (const token of markdown.parse(source, {})) {
    const line = (token.map?.[0] ?? 0) + 1;
    if (token.type === "fence") scan.blocks.push({ line: line + 1, content: token.content });
    if (token.type === "code_block") scan.blocks.push({ line, content: token.content });
    let offset = 0;
    for (const child of token.children ?? []) {
      if (child.type === "softbreak" || child.type === "hardbreak") offset++;
      const href = child.type === "link_open" ? child.attrGet("href") : null;
      if (href) scan.hrefs.push({ href: String(href), line: line + offset });
    }
  }
  return scan;
}

function scanHtml(source: string): Scan {
  const $ = load(source, { sourceCodeLocationInfo: true });
  const located = (selector: string) =>
    $(selector)
      .toArray()
      .map((element) => ({ element, line: element.sourceCodeLocation?.startLine ?? 1 }));
  return {
    hrefs: located("a[href]").map(({ element, line }) => ({ href: $(element).attr("href") ?? "", line })),
    blocks: located("pre").map(({ element, line }) => ({ line, content: $(element).text() })),
  };
}

function slug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

function markdownAnchors(source: string): Set<string> {
  const tokens = markdown.parse(source, {});
  const counts = new Map<string, number>();
  const anchors = new Set<string>();
  tokens.forEach((token, index) => {
    if (token.type !== "heading_open") return;
    const text = (tokens[index + 1]?.children ?? [])
      .filter((child) => child.type === "text" || child.type === "code_inline")
      .map((child) => child.content)
      .join("");
    const base = slug(text);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen ? `${base}-${seen}` : base);
  });
  for (const match of source.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)) anchors.add((match[1] ?? "").toLowerCase());
  return anchors;
}

function classifyLink(href: string): Link["kind"] | undefined {
  if (href.startsWith("#")) return href.length > 1 ? "anchor" : undefined;
  if (/^https?:\/\//i.test(href) || href.startsWith("//")) return "external";
  if (href === "" || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined;
  return href.includes("#") ? "anchor" : "local";
}

function localPath(url: string): string | undefined {
  const placeholder = placeholderPattern.exec(url);
  if (placeholder) {
    const rest = url.slice(placeholder[0].length);
    return rest.startsWith("/") ? rest : `/${rest}`;
  }
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`);
    return localHosts.has(parsed.hostname) ? `${parsed.pathname}${parsed.search}` : undefined;
  } catch {
    return undefined;
  }
}

function parseCurl(command: string): Request | undefined {
  const tokens = [...command.matchAll(/'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g)];
  const start = tokens.findIndex((token) => token[3] === "curl");
  if (start < 0) return undefined;
  const values = tokens.map((token) => token[1] ?? token[2]?.replace(/\\(.)/g, "$1") ?? token[3] ?? "");
  let method: string | undefined;
  let url: string | undefined;
  let body: string | undefined;
  for (let index = start + 1; index < tokens.length && !shellSeparators.has(tokens[index]?.[3] ?? ""); index++) {
    const value = values[index] ?? "";
    if (value === "-X" || value === "--request") method = values[++index];
    else if (/^-X[A-Za-z]+$/.test(value)) method = value.slice(2);
    else if (dataFlags.has(value)) body = values[++index];
    else if (value === "--url") url = values[++index];
    else if (valueFlags.has(value)) index++;
    else if (!value.startsWith("-") && url === undefined) url = value;
  }
  const path = url === undefined ? undefined : localPath(url);
  const resolvedMethod = (method ?? (body === undefined ? "GET" : "POST")).toUpperCase();
  if (path === undefined || !allowedMethods.has(resolvedMethod)) return undefined;
  return { method: resolvedMethod, path, ...(body === undefined ? {} : { body }) };
}

function curlCommands({ line, content }: Block): { line: number; raw: string }[] {
  const commands: { line: number; raw: string }[] = [];
  let buffer = "";
  let first = 0;
  content.split("\n").forEach((text, index) => {
    if (buffer === "") first = index;
    const continued = /\\\s*$/.test(text);
    buffer += `${text.replace(/\\\s*$/, "")} `;
    if (continued) return;
    if (/(^|\s)curl\s/.test(buffer)) commands.push({ line: line + first, raw: buffer.trim() });
    buffer = "";
  });
  return commands;
}

function findOpenapi(root: string, configured?: string): string | undefined {
  return (configured ? [configured] : openapiCandidates).find((candidate) => {
    const path = resolve(root, candidate);
    return isRealWithin(root, path) && existsSync(path);
  });
}

function checkLocalLink(target: string, root: string, link: Link, anchorsOf: (path: string) => Set<string>): Finding {
  const hash = link.url.indexOf("#");
  const rawPath = (hash < 0 ? link.url : link.url.slice(0, hash)).split("?")[0] ?? "";
  const evidence = { kind: "file" as const, summary: `link to ${link.url}` };
  let fragment: string;
  let path: string;
  try {
    fragment = hash < 0 ? "" : decodeURIComponent(link.url.slice(hash + 1)).toLowerCase();
    path = decodeURIComponent(rawPath);
  } catch {
    return docsFinding(target, link, "confirmed", `Malformed link ${link.url}`, `local:${link.url}`, evidence);
  }
  const resolved =
    path === "" ? resolve(root, link.sourceFile) : resolve(root, path.startsWith("/") ? "." : dirname(link.sourceFile), path.replace(/^\/+/, ""));
  const signature = `${link.kind}:${link.url}`;
  if (!isRealWithin(root, resolved)) {
    return docsFinding(target, link, "blocked", `Link points outside the repository: ${link.url}`, signature, evidence);
  }
  if (!existsSync(resolved)) {
    return docsFinding(target, link, "confirmed", `Broken local link ${link.url}`, signature, evidence);
  }
  if (fragment && /\.md$/i.test(resolved) && statSync(resolved).isFile() && !anchorsOf(resolved).has(fragment)) {
    return docsFinding(target, link, "confirmed", `Broken anchor ${link.url}`, signature, evidence);
  }
  return docsFinding(target, link, "passed", `Link ${link.url} resolves`, signature, evidence);
}

function externalFinding(target: string, link: Link, result: FetchResult): Finding {
  const signature = `external:${link.url}`;
  const evidence = { kind: "link" as const, summary: result.ok ? `${result.finalUrl} returned ${result.status}` : result.detail };
  if (!result.ok) {
    const status = result.reason === "refused" ? "blocked" : "unverified";
    return docsFinding(target, link, status, `External link ${link.url} could not be checked (${result.reason})`, signature, evidence);
  }
  const response = { ...evidence, request: { method: "GET", url: link.url }, response: { status: result.status } };
  if (result.status === 404 || result.status === 410) {
    return docsFinding(target, link, "confirmed", `Dead external link ${link.url} (${result.status})`, signature, response);
  }
  if (result.status >= 400) {
    return docsFinding(target, link, "unverified", `External link ${link.url} returned ${result.status}`, signature, response);
  }
  return docsFinding(target, link, "passed", `External link ${link.url} is reachable`, signature, response);
}

async function checkExternalLink(url: string): Promise<FetchResult> {
  const head = await safeFetch(url, { method: "HEAD", timeoutMs: requestTimeoutMs });
  if (head.ok && (head.status === 405 || head.status === 501)) return safeFetch(url, { method: "GET", timeoutMs: requestTimeoutMs });
  return head;
}

export async function inventoryDocs(
  workspace: string,
  runId: string,
  target: string,
  openapiPath?: string,
  checkLink: LinkChecker = checkExternalLink,
): Promise<DocsInventory> {
  const root = resolve(workspace);
  const links: Link[] = [];
  const examples: Example[] = [];
  for (const sourceFile of docFiles(root)) {
    const source = readFileSync(join(root, sourceFile), "utf8");
    const { hrefs, blocks } = /\.html?$/i.test(sourceFile) ? scanHtml(source) : scanMarkdown(source);
    for (const { href, line } of hrefs) {
      const kind = classifyLink(href);
      if (kind) links.push({ url: href.startsWith("//") ? `https:${href}` : href, sourceFile, line, kind });
    }
    for (const command of blocks.flatMap(curlCommands)) {
      const request = parseCurl(command.raw);
      if (request) examples.push({ ...request, sourceFile, line: command.line, raw: command.raw });
    }
  }
  const anchors = new Map<string, Set<string>>();
  const anchorsOf = (path: string): Set<string> => {
    const cached = anchors.get(path) ?? markdownAnchors(readFileSync(path, "utf8"));
    anchors.set(path, cached);
    return cached;
  };
  const externalUrls = [...new Set(links.filter((link) => link.kind === "external").map((link) => withoutFragment(link.url)))];
  const results = new Map(
    (await mapLimit(externalUrls, linkConcurrency, async (url) => [url, await checkLink(url)] as const)).map(([url, result]) => [url, result]),
  );
  const checks = links.map((link) => {
    const result = results.get(withoutFragment(link.url));
    return result ? externalFinding(target, link, result) : checkLocalLink(target, root, link, anchorsOf);
  });
  const spec = findOpenapi(root, openapiPath);
  return parse(DocsInventory, { schemaVersion: 1, runId, target, links, examples, ...(spec ? { openapiPath: spec } : {}), checks });
}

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
