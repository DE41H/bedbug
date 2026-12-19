import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";
import { z } from "zod";
import type { FixStep, TriageDraftItem } from "./agents.ts";
import type { Config, Secrets } from "./config.ts";
import { type Finding, Severity, Triage, type TriageItem, parse } from "./contracts.ts";
import { CommandError, errorMessage, execute, type Output } from "./pod.ts";

export type RunOptions = { timeoutMs: number; cwd?: string; env?: Record<string, string>; signal?: AbortSignal };
export type CommandRunner = (command: string, args: string[], options: RunOptions) => Promise<Output>;
export type FixOptions = {
  config: Config;
  secrets: Secrets;
  run?: CommandRunner;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  runsDir?: string;
};

type Fix = TriageItem["fix"];
type Job = {
  key: string;
  branch: string;
  slug: string;
  worktree: string;
  promptFile: string;
  transcript: string;
  hasWorktree: boolean;
  prUrl?: string;
};

const PrList = z.array(z.object({ url: z.url(), state: z.string(), isDraft: z.boolean() })).describe("gh pr list");
const Checks = z.array(z.object({ name: z.string(), state: z.string(), bucket: z.string(), link: z.string().optional() })).describe("gh pr checks");
const SonarIssues = z
  .object({
    issues: z.array(z.object({ rule: z.string(), severity: z.string().optional(), message: z.string(), component: z.string(), line: z.number().optional() })),
  })
  .describe("SonarCloud issues");
type Check = z.infer<typeof Checks>[number];
type SonarIssue = z.infer<typeof SonarIssues>["issues"][number];

const pollMs = 30_000;
const overLimit = (maxFixes: number): string => `over the limit of ${maxFixes} fixes per run`;
const commandTimeoutMs = 120_000;
const gitTimeoutMs = 600_000;
const tirionEnvNames = new Set(["PATH", "HOME", "USER", "LANG", "TERM"]);
const doneBuckets = new Set(["pass", "fail", "cancel"]);

const rank = (severity: Severity): number => Severity.options.indexOf(severity);
const skipped = (reason: string): Fix => ({ outcome: "skipped", reason });
const truncate = (value: string, length: number): string => (value.length > length ? `${value.slice(0, length - 1)}…` : value);

const tirionEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value !== undefined && (tirionEnvNames.has(name) || name.startsWith("XDG_")) ? [[name, value]] : [],
    ),
  );

async function runTirion(args: string[], { timeoutMs, cwd = process.cwd(), signal }: RunOptions): Promise<Output> {
  const profile = createShellSubagentProfile({ id: "tirion", name: "tirion", command: "tirion", args, env: tirionEnv(), timeoutMs });
  const sandbox = new LocalSandbox({ mode: "local", root: cwd, timeoutMs, inheritEnv: false });
  const result = await new CommandSubagentRunner().run({ task: args.join(" "), profile, sandbox, stdin: "", timeoutMs, ...(signal ? { signal } : {}) });
  if (result.status === "succeeded") return { stdout: result.stdout, stderr: result.stderr };
  throw new CommandError(`tirion ${result.status}: ${result.stderr.trim().slice(-2000)}`, result.stdout, result.timedOut);
}

export const defaultRunner: CommandRunner = (command, args, options) =>
  command === "tirion"
    ? runTirion(args, options)
    : execute(command, args, options.timeoutMs, options.env ? { ...process.env, ...options.env } : undefined, options.signal);

export function repoSlug(git: string): string {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(git);
  if (!match) throw new Error(`Cannot parse owner/repo from ${git}`);
  return `${match[1]}/${match[2]}`;
}

function details(finding: Finding, item: TriageDraftItem): string[] {
  const evidence = finding.evidence.map((entry) => {
    const request = entry.request ? ` (${entry.request.method} ${entry.request.url})` : "";
    const response = entry.response ? ` → ${entry.response.status}` : "";
    const location = entry.location ? ` at ${entry.location}` : "";
    return `- ${entry.kind}${location}${request}${response}: ${entry.summary}`;
  });
  const reproduction = finding.reproduction ? ["", "## Reproduction", "", "```sh", finding.reproduction, "```"] : [];
  return [
    `Severity: ${item.severity}`,
    `Root cause: ${item.rootCause}`,
    "",
    "## Evidence",
    "",
    ...(evidence.length ? evidence : ["- none recorded"]),
    ...reproduction,
  ];
}

const instructions = [
  "",
  "## Instructions",
  "",
  "- Make the smallest change that fixes this problem.",
  "- If the repository has tests, add or update a test that covers the fix.",
  "- Do not touch anything unrelated.",
  "- Do not commit; Bedbug commits and opens the pull request.",
];

const fixPrompt = (finding: Finding, item: TriageDraftItem): string =>
  [`# Fix: ${finding.title}`, "", ...details(finding, item), ...instructions].join("\n");

const gatePrompt = (finding: Finding, issues: SonarIssue[]): string =>
  [
    `# Fix SonarQube issues for: ${finding.title}`,
    "",
    "The SonarQube quality gate failed on this branch. Open issues:",
    "",
    ...(issues.length
      ? issues.map((issue) => `- ${issue.component}${issue.line ? `:${issue.line}` : ""} [${issue.rule}${issue.severity ? `, ${issue.severity}` : ""}] ${issue.message}`)
      : ["- SonarCloud listed no open issues; check coverage and duplication on the changed code."]),
    ...instructions,
  ].join("\n");

const prBody = (finding: Finding, item: TriageDraftItem): string =>
  [
    ...details(finding, item),
    "",
    "---",
    "Bedbug opened this pull request as a draft. It marks it ready for review only after the SonarQube quality gate passes, and never merges it.",
  ].join("\n");

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createFix(options: FixOptions): FixStep {
  const { config, secrets } = options;
  const run = options.run ?? defaultRunner;
  const fetcher = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }));
  const runsDir = options.runsDir ?? "runs";
  const { maxFixes, tirionMinutes, gateMinutes } = config.limits;
  const tirionMs = tirionMinutes * 60_000;
  const gateMs = gateMinutes * 60_000;
  const ghEnv = secrets.githubToken ? { env: { GH_TOKEN: secrets.githubToken } } : {};
  const runGit = async (args: string[], signal?: AbortSignal): Promise<string> =>
    (await run("git", args, { timeoutMs: gitTimeoutMs, ...(signal ? { signal } : {}) })).stdout;

  return async (triage, context) => {
    const { db, log, workspace, signal, deadline } = context;
    const worktrees = resolve(dirname(workspace), "worktrees");
    const remaining = (): number => deadline - Date.now();
    const gh = async (args: string[]): Promise<string> => (await run("gh", args, { timeoutMs: commandTimeoutMs, signal, ...ghEnv })).stdout;
    const git = (args: string[]): Promise<string> => runGit(args, signal);
    const removeWorktree = (job: Job): Promise<string> => runGit(["-C", workspace, "worktree", "remove", "--force", job.worktree]).catch(() => "");
    let newPrs = 0;

    const addWorktree = async (job: Job, base: string): Promise<void> => {
      await removeWorktree(job);
      rmSync(job.worktree, { recursive: true, force: true });
      await git(["-C", workspace, "worktree", "prune"]);
      mkdirSync(worktrees, { recursive: true });
      await git(["-C", workspace, "worktree", "add", "-B", job.branch, job.worktree, base]);
      job.hasWorktree = true;
    };

    const tirion = async (job: Job, prompt: string): Promise<string | undefined> => {
      writeFileSync(job.promptFile, prompt);
      const args = ["-C", job.worktree, "--prompt", `@${job.promptFile}`, "--format", "jsonl", "--access", "workspace", "--prompt-permission-mode", "fail-on-ask"];
      for (let attempt = 1; ; attempt++) {
        try {
          const timeoutMs = Math.max(1, Math.min(tirionMs, remaining()));
          appendFileSync(job.transcript, (await run("tirion", args, { timeoutMs, cwd: job.worktree, signal })).stdout);
          return undefined;
        } catch (error) {
          signal.throwIfAborted();
          const timedOut = error instanceof CommandError && error.timedOut;
          if (error instanceof CommandError) appendFileSync(job.transcript, error.stdout);
          log.write("tirion.failed", { step: "fix", findingKey: job.key, attempt, timedOut });
          if (timedOut && attempt < 2 && remaining() >= tirionMs) continue;
          if (!timedOut) return truncate(errorMessage(error), 500);
          return attempt < 2 ? "timed out with too little of this target's budget left to retry" : `timed out after ${tirionMinutes} min, twice`;
        }
      }
    };

    const hasChanges = async (job: Job): Promise<boolean> => (await git(["-C", job.worktree, "status", "--porcelain"])).trim() !== "";

    const commitAndPush = async (job: Job, message: string): Promise<void> => {
      await git(["-C", job.worktree, "add", "-A"]);
      await git(["-C", job.worktree, "commit", "-m", message]);
      await git(["-C", job.worktree, "push", "--force-with-lease", "-u", "origin", job.branch]);
    };

    const checks = async (url: string): Promise<Check[]> => {
      let stdout: string;
      try {
        stdout = await gh(["pr", "checks", url, "--json", "name,state,bucket,link"]);
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        stdout = error.stdout;
      }
      return Checks.safeParse(parseJson(stdout)).data ?? [];
    };

    const snapshot = async (job: Job, url: string): Promise<void> => {
      try {
        const { stdout } = await run("tirion", ["pr", "watch", "--pr", url, "--once", "--full", "--json"], { timeoutMs: commandTimeoutMs, signal });
        log.write("gate.snapshot", { step: "fix", findingKey: job.key, snapshot: truncate(stdout.trim(), 4000) });
      } catch (error) {
        log.write("gate.snapshot.failed", { step: "fix", findingKey: job.key, error: truncate(errorMessage(error), 500) });
      }
    };

    const waitForSonar = async (job: Job, url: string): Promise<Check | undefined> => {
      const polls = Math.floor(Math.min(gateMs, remaining()) / pollMs);
      let latest: Check | undefined;
      for (let poll = 0; ; poll++) {
        await snapshot(job, url);
        latest = (await checks(url)).find((check) => /sonar/i.test(check.name)) ?? latest;
        if ((latest && doneBuckets.has(latest.bucket)) || poll >= polls) return latest;
        await sleep(pollMs, signal);
      }
    };

    const sonarIssues = async (project: string, token: string, url: string): Promise<SonarIssue[]> => {
      const pullRequest = /\/pull\/(\d+)/.exec(url)?.[1];
      if (!pullRequest) throw new Error(`No pull request number in ${url}`);
      const api = new URL("https://sonarcloud.io/api/issues/search");
      api.search = new URLSearchParams({ componentKeys: project, pullRequest, resolved: "false" }).toString();
      const response = await fetcher(api, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      if (!response.ok) throw new Error(`SonarCloud issues request failed with ${response.status}`);
      return parse(SonarIssues, await response.json()).issues;
    };

    const feedBack = async (job: Job, finding: Finding, url: string): Promise<string | undefined> => {
      const project = context.target.sonarProject;
      if (!project || !secrets.sonarToken) return "no SonarQube project or token to fetch issues";
      try {
        const issues = await sonarIssues(project, secrets.sonarToken, url);
        if (!job.hasWorktree) {
          await git(["-C", workspace, "fetch", "origin", job.branch]);
          await addWorktree(job, `origin/${job.branch}`);
        }
        const failure = await tirion(job, gatePrompt(finding, issues));
        if (failure) return `Tirion failed: ${failure}`;
        if (!(await hasChanges(job))) return "Tirion made no changes";
        await commitAndPush(job, "Fix SonarQube issues");
        return undefined;
      } catch (error) {
        return truncate(errorMessage(error), 500);
      }
    };

    const gate = async (job: Job, finding: Finding, url: string): Promise<Fix> => {
      for (let round = 0; ; round++) {
        const check = await waitForSonar(job, url);
        if (!check) return { outcome: "pr_opened", prUrl: url, reason: "no SonarQube check reported" };
        if (check.bucket === "pass") {
          await gh(["pr", "ready", url]);
          return { outcome: "pr_ready", prUrl: url };
        }
        if (!doneBuckets.has(check.bucket)) return { outcome: "pr_opened", prUrl: url, reason: `SonarQube check still ${check.state} after ${gateMinutes} min` };
        const failed = `SonarQube quality gate failed${check.link ? `: ${check.link}` : ""}`;
        const problem = round === 0 ? await feedBack(job, finding, url) : "still failing after one round of fixes";
        if (problem) return { outcome: "gate_failed", prUrl: url, reason: `${failed} (${problem})` };
      }
    };

    const openPr = async (job: Job, finding: Finding, item: TriageDraftItem): Promise<Fix | string> => {
      await addWorktree(job, `origin/${context.target.branch}`);
      const failure = await tirion(job, fixPrompt(finding, item));
      if (failure) return { outcome: "tirion_failed", reason: failure };
      if (!(await hasChanges(job))) return { outcome: "tirion_failed", reason: "no changes" };
      await commitAndPush(job, `Fix ${truncate(finding.title, 60)}`);
      const created = await gh([
        "pr", "create", "--draft", "--repo", job.slug, "--base", context.target.branch, "--head", job.branch,
        "--title", `bedbug: ${finding.title}`, "--body", prBody(finding, item),
      ]);
      return parse(z.url(), created.trim().split("\n").at(-1));
    };

    const fixItem = async (job: Job, item: TriageDraftItem): Promise<Fix> => {
      const finding = db.findingByKey(job.key);
      if (finding?.status !== "confirmed") return skipped(`finding is ${finding?.status ?? "unknown"}, not confirmed`);
      const actionKey = `pr:${job.key}`;
      const action = db.getAction(actionKey);
      if (action?.status === "done" && action.result) job.prUrl = action.result;
      else {
        const prs = parse(PrList, parseJson(await gh(["pr", "list", "--repo", job.slug, "--head", job.branch, "--state", "all", "--json", "url,state,isDraft"])));
        if (prs.some((pr) => pr.state === "MERGED")) return skipped("already fixed");
        const open = prs.find((pr) => pr.state === "OPEN");
        if (!open && prs.length) return skipped("an earlier Bedbug pull request was closed without merging");
        if (!open) {
          if (newPrs >= maxFixes) return skipped(overLimit(maxFixes));
          if (remaining() < tirionMs + gateMs) return skipped("not enough time left in this target's budget");
          newPrs++;
        }
        db.recordIntent(actionKey, "pr");
        const opened = open?.url ?? (await openPr(job, finding, item));
        if (typeof opened !== "string") {
          db.completeAction(actionKey, "failed", opened.reason ?? opened.outcome);
          return opened;
        }
        job.prUrl = opened;
        db.completeAction(actionKey, "done", opened);
      }
      return gate(job, finding, job.prUrl);
    };

    const attempt = async (item: TriageDraftItem): Promise<Fix> => {
      const worktree = join(worktrees, item.findingKey);
      const job: Job = {
        key: item.findingKey,
        branch: `bedbug/${item.findingKey}`,
        slug: repoSlug(context.target.git),
        worktree,
        promptFile: `${worktree}.prompt.md`,
        transcript: join(runsDir, "tirion", `${context.runId}-${item.findingKey}.jsonl`),
        hasWorktree: false,
      };
      mkdirSync(dirname(job.transcript), { recursive: true });
      mkdirSync(worktrees, { recursive: true });
      try {
        return await fixItem(job, item);
      } catch (error) {
        const reason = truncate(errorMessage(error), 500);
        return job.prUrl ? { outcome: "pr_opened", prUrl: job.prUrl, reason } : skipped(`error: ${reason}`);
      } finally {
        if (job.hasWorktree) await removeWorktree(job);
        rmSync(job.promptFile, { force: true });
      }
    };

    const ranked = [...triage.items].sort((a, b) => rank(b.severity) - rank(a.severity));
    const items: TriageItem[] = [];
    for (const item of ranked) {
      signal.throwIfAborted();
      const fix = await attempt(item);
      log.write("fix.outcome", { step: "fix", findingKey: item.findingKey, outcome: fix.outcome });
      items.push({ ...item, fix });
    }
    return parse(Triage, { ...triage, items });
  };
}
