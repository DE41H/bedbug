import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { Finding } from "./contracts.ts";
import { checkExternalLink, inventoryDocs, parseCurl, probeApi, sample, slug } from "./prober.ts";
import { tempDir } from "./testing.ts";

const fence = "```";
const readme = `# Demo API

## Getting started

See [guide](docs/guide.md), [missing](docs/missing.md) and [escape](../outside.md).
Jump to [start](#getting-started), [nowhere](#nowhere), [intro](docs/guide.md#intro) and [absent](docs/guide.md#absent).
External: [site](https://example.com/page), [gone](https://example.com/gone) and [internal](http://10.0.0.1/).

${fence}sh
curl http://localhost:3000/users
curl -X DELETE http://localhost:3000/users/1
curl -X POST "$BASE_URL/users" \\
  -H 'content-type: application/json' \\
  -d '{"name":"a"}'
curl http://localhost:3000/legacy
curl https://api.example.com/users
${fence}
`;

const openapi = `openapi: 3.0.3
info: { title: Demo, version: "1" }
components:
  securitySchemes:
    token: { type: http, scheme: bearer }
paths:
  /health:
    get: { responses: { "200": { description: ok } } }
  /users:
    get: { responses: { "200": { description: ok } } }
    post:
      requestBody:
        content:
          application/json:
            schema: { type: object, properties: { name: { type: string, example: ada } } }
      responses: { "201": { description: created } }
  /users/{id}:
    parameters: [{ name: id, in: path, required: true, schema: { type: integer } }]
    get: { responses: { "200": { description: ok } } }
    delete: { responses: { "204": { description: gone } } }
  /admin:
    get:
      security: [{ token: [] }]
      responses: { "200": { description: ok }, "401": { description: denied } }
  /teapot:
    get: { responses: { "200": { description: ok } } }
`;

function fixture(): string {
  const root = join(tempDir(), "repo");
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "site"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "README.md"), readme);
  writeFileSync(join(root, "docs", "guide.md"), "# Guide\n\n## Intro\n");
  writeFileSync(join(root, "site", "index.html"), `<html>\n<body>\n<a href="../README.md#demo-api">home</a>\n<pre>curl http://127.0.0.1:3000/health</pre>\n</body></html>`);
  writeFileSync(join(root, "node_modules", "pkg", "index.html"), `<a href="missing.html">x</a>`);
  writeFileSync(join(root, "openapi.yaml"), openapi);
  return root;
}

async function api(t: { after: (fn: () => void) => void }) {
  const requests: string[] = [];
  const routes: Record<string, number> = {
    "GET /health": 200,
    "GET /users": 200,
    "POST /users": 500,
    "GET /users/1": 200,
    "GET /admin": 200,
    "GET /teapot": 418,
  };
  const server = createServer((request, response) => {
    const route = `${request.method} ${request.url}`;
    requests.push(route);
    request.resume().on("end", () => response.writeHead(routes[route] ?? 404).end(routes[route] === 500 ? "boom" : "ok"));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const stubLinks = async (url: string) =>
  url.includes("10.0.0.1")
    ? checkExternalLink(url)
    : { ok: true as const, status: url.endsWith("/gone") ? 404 : 200, finalUrl: url };

async function run(root: string, baseUrl: string) {
  const inventory = await inventoryDocs(root, "run1", "demo", undefined, stubLinks);
  const result = await probeApi({ runId: "run1", target: "demo", baseUrl, workspace: root, inventory, logs: async () => "TypeError: boom" });
  return { inventory, findings: result.findings };
}

const find = (findings: Finding[], title: string): Finding => {
  const match = findings.find((item) => item.title.startsWith(title));
  assert.ok(match, `missing finding: ${title}`);
  return match;
};

test("inventoryDocs extracts links, examples and static checks", async () => {
  const root = fixture();
  const { inventory } = await run(root, "http://127.0.0.1:1");
  assert.equal(inventory.openapiPath, "openapi.yaml");
  assert.deepEqual(
    inventory.examples.map(({ method, path, body, sourceFile, line }) => ({ method, path, body, sourceFile, line })),
    [
      { method: "GET", path: "/users", body: undefined, sourceFile: "README.md", line: 10 },
      { method: "POST", path: "/users", body: '{"name":"a"}', sourceFile: "README.md", line: 12 },
      { method: "GET", path: "/legacy", body: undefined, sourceFile: "README.md", line: 15 },
      { method: "GET", path: "/health", body: undefined, sourceFile: "site/index.html", line: 4 },
    ],
  );
  assert.ok(inventory.links.every((link) => !link.sourceFile.startsWith("node_modules")));
  const status = (title: string) => find(inventory.checks, title).status;
  assert.equal(status("Link docs/guide.md resolves"), "passed");
  assert.equal(status("Broken local link docs/missing.md"), "confirmed");
  assert.equal(status("Link points outside the repository: ../outside.md"), "blocked");
  assert.equal(status("Link #getting-started resolves"), "passed");
  assert.equal(status("Broken anchor #nowhere"), "confirmed");
  assert.equal(status("Link docs/guide.md#intro resolves"), "passed");
  assert.equal(status("Broken anchor docs/guide.md#absent"), "confirmed");
  assert.equal(status("Link ../README.md#demo-api resolves"), "passed");
  assert.equal(status("External link https://example.com/page is reachable"), "passed");
  assert.equal(status("Dead external link https://example.com/gone"), "confirmed");
  assert.equal(status("External link http://10.0.0.1/ could not be checked (refused)"), "blocked");
  assert.equal(find(inventory.checks, "Broken anchor #nowhere").reproduction, "README.md:6");
});

test("probeApi classifies live API behaviour and keeps keys stable across nights", async (t) => {
  const root = fixture();
  const first = await api(t);
  const second = await api(t);
  const night1 = await run(root, first.baseUrl);
  const night2 = await run(root, second.baseUrl);

  const findings = night1.findings;
  const crash = find(findings, "POST /users returns 500");
  assert.equal(crash.status, "confirmed");
  assert.equal(crash.severity, "high");
  assert.ok(crash.evidence.some((item) => item.kind === "log" && item.summary.includes("TypeError")));
  assert.equal(crash.reproduction, `curl -i -X POST "$BASE_URL/users" -H 'content-type: application/json' -d '{"name":"ada"}'`);
  assert.equal(findings.filter((item) => item.key === crash.key).length, 1);

  const bypass = find(findings, "Auth bypass: GET /admin");
  assert.equal(bypass.status, "confirmed");
  assert.equal(bypass.severity, "critical");
  assert.equal(find(findings, "GET /users/{id} returns documented status 200").status, "passed");
  assert.equal(find(findings, "GET /teapot returns undocumented status 418").status, "unverified");
  assert.equal(find(findings, "Example uses an undocumented route: GET /legacy").status, "confirmed");
  assert.equal(find(findings, "Documented example GET /legacy returns 404").status, "confirmed");
  assert.equal(find(findings, "Documented example GET /health returns 200").status, "passed");
  assert.ok(findings.some((item) => item.title.startsWith("Broken anchor #nowhere")));
  assert.ok(findings.filter((item) => item.status !== "passed").every((item) => item.reproduction));

  assert.ok(!first.requests.some((request) => request.startsWith("DELETE")));
  assert.ok(first.requests.lastIndexOf("GET /teapot") < first.requests.indexOf("POST /users"));
  assert.deepEqual(night2.findings.map((item) => item.key).sort(), findings.map((item) => item.key).sort());
});

test("probeApi refuses non-loopback base URLs", async () => {
  const root = fixture();
  const inventory = await inventoryDocs(root, "run1", "demo", undefined, stubLinks);
  for (const baseUrl of ["http://localhost:3000", "http://10.0.0.1", "https://127.0.0.1"]) {
    await assert.rejects(probeApi({ runId: "run1", target: "demo", baseUrl, workspace: root, inventory, logs: async () => "" }), /Refusing/);
  }
});

test("parseCurl, slug and sample handle common shapes", () => {
  assert.deepEqual(parseCurl("$ curl -XPUT ${API}/items/2 --data-raw 'x=1'"), { method: "PUT", path: "/items/2", body: "x=1" });
  assert.deepEqual(parseCurl("curl -H 'Accept: json' 0.0.0.0:8080/a?b=1 | jq ."), { method: "GET", path: "/a?b=1" });
  assert.equal(parseCurl("curl --request DELETE http://localhost/x"), undefined);
  assert.equal(parseCurl("curl https://example.com/x"), undefined);
  assert.equal(slug("Hello, `World` 2!"), "hello-world-2");
  assert.deepEqual(
    sample({ type: "object", properties: { id: { type: "integer" }, tags: { type: "array", items: { enum: ["a", "b"] } }, at: { type: "string", format: "date" } } }),
    { id: 1, tags: ["a"], at: "2026-01-01" },
  );
});
