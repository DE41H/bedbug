import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { night, seedNight } from "./fakes.ts";
import { type MorningReport, buildMorningReport, codeSpan, createReport, deliverDiscord, discordMessage, formatDuration, renderMarkdown } from "./reporter.ts";
import { createRunLog } from "./runlog.ts";
import { tempDir } from "./testing.ts";

const webhookUrl = "https://discord.com/api/webhooks/1/secret";
const uiUrl = "http://127.0.0.1:4848";

function seeded() {
  const dir = tempDir();
  const db = openDb(join(dir, "db", "bedbug.sqlite"));
  const runsDir = seedNight(dir, db);
  return { dir, db, runsDir, report: buildMorningReport(db, night, runsDir) };
}

function fakeDiscord(ids = ["m1", "m2", "m3"]) {
  const calls: { url: string; body: { content: string; allowed_mentions: { parse: string[] } } }[] = [];
  const fetch = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return Response.json({ id: ids[calls.length - 1] });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

test("the report groups findings, PRs, checks and Bedbug's own trouble", () => {
  const { db, report } = seeded();
  assert.deepEqual(report.targets.map(({ target, status }) => `${target} ${status}`).sort(), ["auth-api finished", "blog-api failed", "shop-api finished"]);
  assert.deepEqual(report.findings.api.map((finding) => [finding.key, finding.severity]), [["api500", "high"]]);
  assert.deepEqual(report.findings.docs.map((finding) => finding.key), ["docsmissing"]);
  assert.equal(report.prs.pr_ready[0]?.prUrl, "https://github.com/acme/shop-api/pull/7");
  assert.equal(report.prs.gate_failed[0]?.findingKey, "docsmissing");
  assert.deepEqual(report.checks.map((check) => [check.key, check.status]), [["linkdown", "unverified"]]);
  assert.equal(report.targets.find((target) => target.target === "shop-api")?.counts.passed, 3);
  assert.deepEqual(report.mishaps.map((mishap) => mishap.kind).sort(), ["failed", "resumed"]);
  assert.ok(report.startedAt && report.finishedAt && report.durationMs !== undefined);
  db.close();
});

test("the Markdown opens with a plain headline and keeps every section", () => {
  const { db, report } = seeded();
  const markdown = renderMarkdown(report);
  const lines = markdown.split("\n");
  assert.equal(lines[0], `# Morning Report for ${night}`);
  assert.equal(
    lines[2],
    "Bedbug checked 3 targets overnight and confirmed 1 API problem and 1 docs problem; 1 fix is ready for review, 1 pull request failed the SonarQube gate, 1 run did not finish.",
  );
  const sections = lines.filter((line) => line.startsWith("## "));
  assert.deepEqual(sections, ["## API findings", "## Docs findings", "## Pull requests", "## Blocked or unverified checks", "## What went wrong with Bedbug"]);
  assert.match(markdown, /- \*\*high\*\* shop-api: GET \/users returns 500 · `curl -i http:\/\/127\.0\.0\.1:8080\/users`/);
  assert.match(markdown, /docs\/setup\\_guide\.md, which does not exist · `README\.md:14`/);
  assert.match(markdown, /### Ready for review\n\n- \*\*high\*\* shop-api: GET \/users returns 500 · <https:\/\/github\.com\/acme\/shop-api\/pull\/7>/);
  assert.match(markdown, /### SonarQube gate failed\n\n.* {2}\n {2}Root cause: .* {2}\n {2}Why: SonarQube quality gate failed/);
  assert.match(markdown, /\*\*unverified\*\* shop-api: Link \\<script\\>alert\(1\)\\<\/script\\> \\@everyone timed out · `README\.md:30`/);
  assert.match(markdown, /\*\*failed\*\* blog-api \(run blogrun2\) failed: git clone failed: repository not found/);
  assert.match(markdown, /\*\*resumed\*\* auth-api \(run authrun3\) resumed after an interruption, keeping finished steps: input, containerize, inventory-docs, probe/);
  assert.match(markdown, /\| blog-api \| \*\*failed\*\* \|/);
  assert.match(lines.at(-2) ?? "", /^_.+_$/);
  assert.equal(renderMarkdown(report), markdown);
  db.close();
});

test("empty sections say so instead of disappearing", () => {
  const dir = tempDir();
  const db = openDb(join(dir, "bedbug.sqlite"));
  createRunLog("night", night, join(dir, "runs")).write("podman.failed", { error: "podman is running as root" });
  const markdown = renderMarkdown(buildMorningReport(db, night, join(dir, "runs")));
  assert.match(markdown, /Bedbug checked nothing last night: the Podman check failed\./);
  assert.match(markdown, /No confirmed API problems\./);
  assert.match(markdown, /No confirmed docs problems\./);
  assert.match(markdown, /No pull requests this time\./);
  assert.match(markdown, /Nothing blocked or unverified/);
  assert.match(markdown, /\*\*podman\*\* Podman check failed, so no target ran: podman is running as root/);
  db.close();
});

test("an interrupted run, cleanup errors and skipped targets are reported", () => {
  const dir = tempDir();
  const db = openDb(join(dir, "bedbug.sqlite"));
  const runsDir = join(dir, "runs");
  db.startRun("halfrun1", night, "demo");
  createRunLog("halfrun1", night, runsDir).write("cleanup.failed", { step: "probe", errors: ["pod rm failed"] });
  createRunLog("night", night, runsDir).write("skipped", { target: "other", runId: "x" });
  const report = buildMorningReport(db, night, runsDir);
  assert.equal(report.targets[0]?.status, "unfinished");
  assert.deepEqual(report.mishaps.map((mishap) => mishap.kind), ["unfinished", "cleanup", "skipped"]);
  assert.match(renderMarkdown(report), /1 run did not finish/);
  db.close();
});

test("createReport stores the target's results once per run and summarizes them", async () => {
  const { db } = seeded();
  const stored = db.reportFor("shoprun1");
  assert.ok(stored);
  const step = createReport();
  const context = { runId: "shoprun1", night, target: { name: "shop-api", git: "https://github.com/acme/shop-api.git", branch: "main" }, workspace: "", db, log: { write() {} } };
  const summary = await step(stored, context);
  await step(stored, context);
  assert.deepEqual(summary, {
    statuses: { confirmed: 2, unverified: 1, passed: 3 },
    categories: { api: 4, docs: 2 },
    outcomes: { pr_ready: 1, gate_failed: 1 },
  });
  assert.deepEqual(db.reportFor("shoprun1"), stored);
  db.close();
});

test("the Discord message fits, escapes target text and pings nobody", async () => {
  const { db, report } = seeded();
  const discord = fakeDiscord();
  assert.deepEqual(await deliverDiscord(report, { webhookUrl, db, uiUrl, fetch: discord.fetch }), { messageId: "m1", sent: true });
  const [call] = discord.calls;
  assert.ok(call);
  assert.equal(new URL(call.url).searchParams.get("wait"), "true");
  assert.deepEqual(call.body.allowed_mentions, { parse: [] });
  assert.ok(call.body.content.length <= 2000);
  assert.match(call.body.content, /Bedbug checked 3 targets overnight/);
  assert.match(call.body.content, /Ready for review: GET \/users returns 500 <https:\/\/github\.com\/acme\/shop-api\/pull\/7>/);
  assert.match(call.body.content, /Full report: <http:\/\/127\.0\.0\.1:4848\/night\/2026-12-19>/);
  assert.match(call.body.content, /setup\\_guide/);
  assert.deepEqual(await deliverDiscord(report, { webhookUrl, db, uiUrl, fetch: discord.fetch }), { messageId: "m1", sent: false });
  assert.equal(discord.calls.length, 1);
  db.close();
});

test("a crash between intent and completion re-sends once and records the id", async () => {
  const { db, report } = seeded();
  db.recordIntent(`discord:${night}`, "discord");
  const discord = fakeDiscord(["m9"]);
  await deliverDiscord(report, { webhookUrl, db, uiUrl, fetch: discord.fetch });
  await deliverDiscord(report, { webhookUrl, db, uiUrl, fetch: discord.fetch });
  assert.equal(discord.calls.length, 1);
  assert.deepEqual(db.getAction(`discord:${night}`)?.result, "m9");
  db.close();
});

test("a failed webhook never leaks its URL and can be retried", async () => {
  const { db, report } = seeded();
  const failing = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(deliverDiscord(report, { webhookUrl, db, uiUrl, fetch: failing }), (error: Error) => !error.message.includes("secret"));
  assert.equal(db.getAction(`discord:${night}`)?.status, "failed");
  const offline = (async () => {
    throw new TypeError(`fetch failed for ${webhookUrl}`);
  }) as typeof fetch;
  await assert.rejects(deliverDiscord(report, { webhookUrl, db, uiUrl, fetch: offline }), (error: Error) => !error.message.includes("secret"));
  const discord = fakeDiscord();
  assert.equal((await deliverDiscord(report, { webhookUrl, db, uiUrl, fetch: discord.fetch })).sent, true);
  db.close();
});

test("a huge night still fits in one Discord message", () => {
  const { db, report } = seeded();
  const [finding] = report.findings.api;
  const [pr] = report.prs.pr_ready;
  assert.ok(finding && pr);
  const title = "x".repeat(500);
  const huge: MorningReport = {
    ...report,
    findings: { api: Array.from({ length: 50 }, () => ({ ...finding, title })), docs: [] },
    prs: { ...report.prs, pr_ready: Array.from({ length: 50 }, () => ({ ...pr, title })) },
  };
  assert.ok(discordMessage(huge, uiUrl).length <= 2000);
  db.close();
});

test("helpers format durations and fence code spans", () => {
  assert.equal(formatDuration(42_000), "42 s");
  assert.equal(formatDuration(4 * 60_000), "4 min");
  assert.equal(formatDuration(72 * 60_000), "1 h 12 min");
  assert.equal(codeSpan("echo `id`"), "`` echo `id` ``");
  assert.equal(codeSpan("curl \\\n  -i http://x"), "`curl -i http://x`");
});
