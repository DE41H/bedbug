import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { load } from "cheerio";
import MarkdownIt from "markdown-it";
import { DocsInventory, docsFinding, type Finding, isRealWithin, parse } from "./contracts.ts";
import { type FetchResult, safeFetch } from "./fetch.ts";

type Link = DocsInventory["links"][number];
type Example = DocsInventory["examples"][number];
type Request = Pick<Example, "method" | "path" | "body">;
type Block = { line: number; content: string };
type Scan = { hrefs: { href: string; line: number }[]; blocks: Block[] };

const skippedDirs = new Set(["node_modules", ".git", "dist", "build", "vendor"]);
const maxDocFiles = 200;
const linkConcurrency = 4;
const linkTimeoutMs = 10_000;
const allowedMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH"]);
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
const markdown = new MarkdownIt({ html: true });

const toPosix = (path: string): string => path.split(sep).join("/");
const withoutFragment = (url: string): string => url.split("#")[0] ?? url;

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
  const head = await safeFetch(url, { method: "HEAD", timeoutMs: linkTimeoutMs });
  if (head.ok && (head.status === 405 || head.status === 501)) return safeFetch(url, { method: "GET", timeoutMs: linkTimeoutMs });
  return head;
}

export async function inventoryDocs(workspace: string, runId: string, target: string, openapiPath?: string): Promise<DocsInventory> {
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
  const results = new Map(await mapLimit(externalUrls, linkConcurrency, async (url) => [url, await checkExternalLink(url)] as const));
  const checks = links.map((link) => {
    const result = results.get(withoutFragment(link.url));
    return result ? externalFinding(target, link, result) : checkLocalLink(target, root, link, anchorsOf);
  });
  const spec = findOpenapi(root, openapiPath);
  return parse(DocsInventory, { schemaVersion: 1, runId, target, links, examples, ...(spec ? { openapiPath: spec } : {}), checks });
}
