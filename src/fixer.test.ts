import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { StepContext, TriageDraftItem } from "./agents.ts";
import type { Config } from "./config.ts";
import type { Finding } from "./contracts.ts";
import { openDb } from "./db.ts";
import { apiFinding, night } from "./fakes.ts";
import { type CommandRunner, createFix, defaultRunner, repoSlug } from "./fixer.ts";
import { CommandError, type Output } from "./pod.ts";
import { tempDir } from "./testing.ts";

type Handler = (args: string[]) => Output | Promise<Output>;
type Call = { command: string; args: string[]; env?: Record<string, string> };

const secrets = { githubToken: "ghp-secret-token", sonarToken: "sonar-secret-token" };
const prUrl = "https://github.com/acme/demo/pull/7";
const sonarLink = "https://sonarcloud.io/summary/new_code?id=acme_demo&pullRequest=7";
const target: Config["targets"][number] = { name: "demo", git: "git@github.com:acme/demo.git", branch: "main", sonarProject: "acme_demo" };
const docsFinding: Finding = { ...apiFinding, key: "docs1", category: "docs", severity: "low", title: "README link is broken" };
const out = (stdout: string): Output => ({ stdout, stderr: "" });
const sonar = (bucket: string): Output => out(JSON.stringify([{ name: "SonarCloud Code Analysis", state: bucket.toUpperCase(), bucket, link: sonarLink }]));
const item = (findingKey = apiFinding.key, severity: TriageDraftItem["severity"] = "high"): TriageDraftItem => ({
  findingKey,
  severity,
  rootCause: "The handler throws on an empty table.",
});

function commandName(command: string, args: string[]): string {
  if (command === "git") return `git ${args[2]}`;
  if (command === "gh") return `gh ${args[0]} ${args[1]}`;
  return args[0] === "pr" ? "tirion pr" : command;
}

function setup(overrides: Record<string, Handler> = {}, findings: Finding[] = [apiFinding], limits: Partial<Config["limits"]> = {}) {
  const dir = tempDir();
  const db = openDb(join(dir, "bedbug.sqlite"));
  for (const finding of findings) db.upsertFinding("run1", target.name, finding);
  const lines: string[] = [];
  const calls: Call[] = [];
  const fetches: { url: string; auth: string | null }[] = [];
  const handlers: Record<string, Handler> = {
    "gh pr list": () => out("[]"),
    "gh pr create": () => out(`Creating draft pull request\n${prUrl}\n`),
    "gh pr checks": () => sonar("pass"),
    "git status": () => out(" M src/users.ts\n"),
    tirion: () => out('{"type":"done"}\n'),
    ...overrides,
  };
  const run: CommandRunner = async (command, args, options) => {
    calls.push({ command, args, ...(options.env ? { env: options.env } : {}) });
    return (handlers[commandName(command, args)] ?? (() => out("")))(args);
  };
  const fakeFetch: typeof fetch = async (input, init) => {
    fetches.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
    return Response.json({ issues: [{ rule: "ts:S1481", severity: "MINOR", message: "Remove unused variable", component: "acme_demo:src/users.ts", line: 3 }] });
  };
  const config: Config = {
    schedule: "0 1 * * *",
    model: "fake:model",
    limits: { cpus: 1, memory: "1g", pids: 64, targetMinutes: 5, maxFixes: 3, tirionMinutes: 1, gateMinutes: 1, ...limits },
    targets: [target],
  };
  const runsDir = join(dir, "runs");
  const fix = createFix({ config, secrets, run, fetch: fakeFetch, sleep: async () => undefined, runsDir });
  const context: StepContext = {
    runId: "run1",
    night,
    target,
    workspace: join(dir, "pods", "demo", "repo"),
    db,
    log: { write: (event, data = {}) => lines.push(JSON.stringify({ event, ...data })) },
  };
  const count = (name: string): number => calls.filter((call) => commandName(call.command, call.args) === name).length;
  const go = async (items: TriageDraftItem[] = [item()]) => fix({ schemaVersion: 1, runId: "run1", target: target.name, items }, context);
  return { dir, db, calls, lines, fetches, count, go, runsDir, handlers, worktree: join(dir, "pods", "demo", "worktrees", apiFinding.key) };
}

test("repoSlug parses https and ssh git URLs", () => {
  assert.equal(repoSlug("https://github.com/acme/demo.git"), "acme/demo");
  assert.equal(repoSlug("git@github.com:acme/demo.git"), "acme/demo");
  assert.equal(repoSlug("ssh://git@github.com/acme/demo"), "acme/demo");
  assert.throws(() => repoSlug("https://example.com/demo"), /Cannot parse/);
});

test("the default runner starts Tirion through Omega without host secrets and flags timeouts", async () => {
  const bin = tempDir();
  const stub = join(bin, "tirion");
  writeFileSync(stub, '#!/bin/sh\n[ "$1" = slow ] && sleep 5\necho "$# $1 home=${HOME:+set} sonar=${SONAR_TOKEN:-none} xdg=${XDG_CONFIG_HOME:-none}"\n');
  chmodSync(stub, 0o755);
  const saved = { PATH: process.env.PATH, SONAR_TOKEN: process.env.SONAR_TOKEN, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, SONAR_TOKEN: secrets.sonarToken, XDG_CONFIG_HOME: "/xdg" });
  try {
    const { stdout } = await defaultRunner("tirion", ["-C", bin], { timeoutMs: 10_000, cwd: bin });
    assert.equal(stdout.trim(), "2 -C home=set sonar=none xdg=/xdg");
    await assert.rejects(defaultRunner("tirion", ["slow"], { timeoutMs: 300, cwd: bin }), (error: unknown) => error instanceof CommandError && error.timedOut);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("fixes a confirmed finding, opens a draft PR and marks it ready once SonarQube passes", async () => {
  const env = setup();
  const triage = await env.go();
  assert.deepEqual(triage.items[0]?.fix, { outcome: "pr_ready", prUrl });
  const tirion = env.calls.find((call) => call.command === "tirion" && call.args[0] === "-C");
  assert.deepEqual(tirion?.args, [
    "-C", env.worktree, "--prompt", `@${env.worktree}.prompt.md`, "--format", "jsonl", "--access", "workspace", "--prompt-permission-mode", "fail-on-ask",
  ]);
  assert.equal(tirion?.env, undefined);
  const commands = env.calls.map((call) => [call.command, ...call.args]);
  assert.deepEqual(commands.find((args) => args[3] === "worktree" && args[4] === "add"), [
    "git", "-C", join(env.dir, "pods", "demo", "repo"), "worktree", "add", "-B", "bedbug/api500", env.worktree, "origin/main",
  ]);
  assert.ok(commands.some((args) => args.join(" ") === `git -C ${env.worktree} push --force-with-lease -u origin bedbug/api500`));
  const create = commands.find((args) => args[1] === "pr" && args[2] === "create") ?? [];
  assert.deepEqual(create.slice(0, 13), ["gh", "pr", "create", "--draft", "--repo", "acme/demo", "--base", "main", "--head", "bedbug/api500", "--title", "bedbug: GET /users returns 500", "--body"]);
  assert.match(create[13] ?? "", /SonarQube quality gate passes/);
  assert.deepEqual(commands.find((args) => args[2] === "ready"), ["gh", "pr", "ready", prUrl]);
  assert.equal(env.count("tirion pr"), 1);
  assert.deepEqual(commands.at(-1)?.slice(3), ["worktree", "remove", "--force", env.worktree]);
  assert.equal(env.db.getAction("pr:api500")?.result, prUrl);
  assert.equal(readFileSync(join(env.runsDir, "tirion", "run1-api500.jsonl"), "utf8"), '{"type":"done"}\n');
  const recorded = JSON.stringify([...commands, ...env.lines, env.calls.find((call) => call.command === "tirion")?.env ?? {}]);
  for (const secret of Object.values(secrets)) assert.ok(!recorded.includes(secret), `secret leaked: ${secret}`);
  assert.equal(env.calls.find((call) => call.command === "gh")?.env?.GH_TOKEN, secrets.githubToken);
});

test("feeds a failed SonarQube gate back to Tirion once, then reports gate_failed", async () => {
  const env = setup({ "gh pr checks": () => sonar("fail") });
  const triage = await env.go();
  assert.equal(triage.items[0]?.fix.outcome, "gate_failed");
  assert.match(triage.items[0]?.fix.reason ?? "", new RegExp(sonarLink.replace(/[?.]/g, "\\$&")));
  assert.equal(env.count("tirion"), 2);
  assert.equal(env.count("git commit"), 2);
  assert.equal(env.count("gh pr ready"), 0);
  assert.deepEqual(env.fetches, [
    { url: "https://sonarcloud.io/api/issues/search?componentKeys=acme_demo&pullRequest=7&resolved=false", auth: `Bearer ${secrets.sonarToken}` },
  ]);
  assert.ok(!env.lines.join("\n").includes(secrets.sonarToken));
});

test("reuses an existing open PR without creating another", async () => {
  const env = setup({ "gh pr list": () => out(JSON.stringify([{ url: prUrl, state: "OPEN", isDraft: true }])) });
  const triage = await env.go();
  assert.deepEqual(triage.items[0]?.fix, { outcome: "pr_ready", prUrl });
  assert.equal(env.count("gh pr create"), 0);
  assert.equal(env.count("tirion"), 0);
});

test("skips a finding whose Bedbug PR was already merged", async () => {
  const env = setup({ "gh pr list": () => out(JSON.stringify([{ url: prUrl, state: "MERGED", isDraft: false }])) });
  assert.deepEqual((await env.go()).items[0]?.fix, { outcome: "skipped", reason: "already fixed" });
});

test("reuses a done action after a crash in the gate without opening a second PR", async () => {
  const env = setup({
    "gh pr checks": () => {
      throw new Error("power cut");
    },
  });
  assert.equal((await env.go()).items[0]?.fix.outcome, "pr_opened");
  assert.equal(env.db.getAction("pr:api500")?.status, "done");
  env.handlers["gh pr checks"] = () => sonar("pass");
  assert.deepEqual((await env.go()).items[0]?.fix, { outcome: "pr_ready", prUrl });
  assert.equal(env.count("gh pr create"), 1);
  assert.equal(env.count("gh pr list"), 1);
  assert.equal(env.count("tirion"), 1);
});

test("retries Tirion once on timeout, then reports tirion_failed", async () => {
  const env = setup({
    tirion: () => {
      throw new CommandError("tirion timed_out", '{"type":"partial"}\n', true);
    },
  });
  const fix = (await env.go()).items[0]?.fix;
  assert.equal(fix?.outcome, "tirion_failed");
  assert.match(fix?.reason ?? "", /timed out/);
  assert.equal(env.count("tirion"), 2);
  assert.equal(env.count("gh pr create"), 0);
  assert.equal(env.db.getAction("pr:api500")?.status, "failed");
  assert.deepEqual(env.calls.at(-1)?.args.slice(2), ["worktree", "remove", "--force", env.worktree]);
});

test("does not retry Tirion on a plain failure", async () => {
  const env = setup({
    tirion: () => {
      throw new CommandError("tirion failed: model refused", "", false);
    },
  });
  assert.equal((await env.go()).items[0]?.fix.outcome, "tirion_failed");
  assert.equal(env.count("tirion"), 1);
});

test("reports tirion_failed when Tirion leaves no changes", async () => {
  const env = setup({ "git status": () => out("") });
  assert.deepEqual((await env.go()).items[0]?.fix, { outcome: "tirion_failed", reason: "no changes" });
  assert.equal(env.count("git commit"), 0);
});

test("skips findings that are not confirmed", async () => {
  const env = setup({}, [{ ...apiFinding, status: "unverified" }]);
  assert.deepEqual((await env.go()).items[0]?.fix, { outcome: "skipped", reason: "finding is unverified, not confirmed" });
  assert.equal(env.calls.length, 0);
});

test("fixes the most severe findings first, up to maxFixes", async () => {
  const env = setup({}, [apiFinding, docsFinding], { maxFixes: 1 });
  const triage = await env.go([item(docsFinding.key, "low"), item(apiFinding.key, "critical")]);
  assert.deepEqual(
    triage.items.map((entry) => [entry.findingKey, entry.fix.outcome]),
    [["api500", "pr_ready"], ["docs1", "skipped"]],
  );
  assert.match(triage.items[1]?.fix.reason ?? "", /limit of 1/);
  assert.equal(env.count("tirion"), 1);
});

test("reports pr_opened when no SonarQube check appears in time", async () => {
  const env = setup({ "gh pr checks": () => Promise.reject(new CommandError("no checks reported", "", false)) });
  assert.deepEqual((await env.go()).items[0]?.fix, { outcome: "pr_opened", prUrl, reason: "no SonarQube check reported" });
  assert.equal(env.count("gh pr checks"), 2);
});
