import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { night, seedNight } from "./fakes.ts";
import { createServer } from "./server.ts";
import { tempDir } from "./testing.ts";

function app() {
  const dir = tempDir();
  const db = openDb(join(dir, "bedbug.sqlite"));
  return { db, app: createServer(db, seedNight(dir, db)) };
}

test("the index lists nights with their headline", async () => {
  const { db, app: server } = app();
  const response = await server.request("/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, new RegExp(`<a href="/night/${night}">${night}</a>: Bedbug checked 3 targets overnight`));
  assert.doesNotMatch(html, /<script/);
  db.close();
});

test("a night page renders the report and escapes target text", async () => {
  const { db, app: server } = app();
  const response = await server.request(`/night/${night}`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<h1>Morning Report for 2026-12-19<\/h1>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /<strong class="tag tag-failed">failed<\/strong>/);
  assert.match(html, /<code>README\.md:30<\/code><br>\s*<a href="https:\/\/status\.example\.com">/);
  assert.match(html, /prefers-color-scheme: dark/);
  db.close();
});

test("the JSON route returns the Morning Report", async () => {
  const { db, app: server } = app();
  const response = await server.request(`/api/nights/${night}`);
  assert.equal(response.status, 200);
  const report = (await response.json()) as { night: string; targets: unknown[] };
  assert.equal(report.night, night);
  assert.equal(report.targets.length, 3);
  db.close();
});

test("bad or unknown nights are 404", async () => {
  const { db, app: server } = app();
  for (const path of ["/night/yesterday", "/night/2026-12-19x", "/api/nights/..%2Fdb", "/night/2020-01-01", "/api/nights/2020-01-01"]) {
    assert.equal((await server.request(path)).status, 404, path);
  }
  db.close();
});
