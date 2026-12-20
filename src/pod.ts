import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Config } from "./config.ts";
import { type ContainerPlan, isRealWithin, parse } from "./contracts.ts";

export type Target = Config["targets"][number];
type Limits = Config["limits"];
type RunningPod = { pod: string; container: string; network: string; baseUrl: string };
export type Output = { stdout: string; stderr: string };

export class CommandError extends Error {
  readonly stdout: string;
  readonly timedOut: boolean;
  constructor(message: string, stdout: string, timedOut: boolean) {
    super(message);
    this.stdout = stdout;
    this.timedOut = timedOut;
  }
}

const idPattern = /^[a-z0-9][a-z0-9-]*$/;
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const podmanEnv = Object.fromEntries(
  [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "DBUS_SESSION_BUS_ADDRESS",
    "CONTAINERS_CONF",
    "CONTAINERS_STORAGE_CONF",
  ].flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  }),
);
const ignoreFileNames = [".containerignore", ".dockerignore"];
const defaultIgnore = [".git", ".env*", "**/.env*", "*.pem", "**/*.pem", "*.key", "**/*.key"].join("\n");

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function execute(command: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Output> {
  return new Promise((done, fail) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", ...(env ? { env } : {}), ...(signal ? { signal } : {}) },
      (error, stdout, stderr) => {
        if (error) {
          const message = `${command} ${args.join(" ")} failed: ${(stderr.trim() || error.message).slice(-2000)}`;
          fail(new CommandError(message, stdout, error.killed === true));
        } else done({ stdout, stderr });
      },
    );
  });
}

const podman = async (args: string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<string> =>
  (await execute("podman", args, timeoutMs, podmanEnv, signal)).stdout;
const git = async (args: string[], signal?: AbortSignal): Promise<string> => (await execute("git", args, 600_000, undefined, signal)).stdout;

function resourceName(target: string, runId: string): string {
  if (!idPattern.test(target) || !idPattern.test(runId)) throw new Error(`Invalid target or run id: ${target} ${runId}`);
  return `bedbug-${target}-${runId}`;
}

export const runLabel = (runId: string): string => `bedbug.run=${runId}`;
export const targetLabel = (target: string): string => `bedbug.target=${target}`;
const cleanupLabelPattern = /^bedbug\.(?:run|target)=[a-z0-9][a-z0-9-]*$/;
const labelArgs = (runId: string, target: string): string[] => [
  "--label",
  runLabel(runId),
  "--label",
  targetLabel(target),
];
const imageTag = (target: string, runId: string): string => `bedbug-${target}:${runId}`;
export const generatedDir = (workspace: string): string => join(dirname(workspace), "generated");

const PodmanInfo = z
  .object({
    host: z.object({
      cgroupVersion: z.string(),
      networkBackend: z.string().optional(),
      security: z.object({ rootless: z.boolean() }),
    }),
    version: z.object({ Version: z.string() }),
  })
  .describe("PodmanInfo");

function assertPodmanInfo(info: unknown, uid: number | undefined): string {
  const { host, version } = parse(PodmanInfo, info);
  if (!host.security.rootless || uid === 0) throw new Error("Podman must run rootless, not as root");
  if (host.cgroupVersion !== "v2") throw new Error(`Podman needs cgroups v2, found ${host.cgroupVersion}`);
  return `podman ${version.Version}, rootless, cgroups v2, ${host.networkBackend ?? "unknown"} networking`;
}

export async function checkPodman(): Promise<string> {
  return assertPodmanInfo(JSON.parse(await podman(["info", "--format", "json"])), process.getuid?.());
}

export const workspaceDir = (target: string, root = "pods"): string => resolve(root, target, "repo");

export async function checkout(target: Target, root = "pods", signal?: AbortSignal): Promise<string> {
  const repo = workspaceDir(target.name, root);
  mkdirSync(generatedDir(repo), { recursive: true });
  if (existsSync(join(repo, ".git"))) await git(["-C", repo, "fetch", "--prune", "origin"], signal);
  else await git(["clone", "--no-checkout", "--", target.git, repo], signal);
  await git(["-C", repo, "checkout", "--detach", `origin/${target.branch}`], signal);
  return repo;
}

function resolveInside(workspace: string, path: string): string {
  const absolute = resolve(workspace, path);
  if (!isRealWithin(workspace, absolute) && !isRealWithin(generatedDir(workspace), absolute)) {
    throw new Error(`Path escapes the workspace: ${path}`);
  }
  return absolute;
}

function buildArgs(plan: ContainerPlan, limits: Limits, runId: string, containerfile: string, context: string, ignorefile?: string): string[] {
  resourceName(plan.target, runId);
  return [
    "build",
    "-f",
    containerfile,
    "--memory",
    limits.memory,
    "--cpu-period",
    "100000",
    "--cpu-quota",
    String(Math.round(limits.cpus * 100_000)),
    ...labelArgs(runId, plan.target),
    "-t",
    imageTag(plan.target, runId),
    ...(ignorefile ? ["--ignorefile", ignorefile] : []),
    context,
  ];
}

function writeDefaultIgnore(workspace: string): string {
  const path = join(generatedDir(workspace), ".containerignore");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${defaultIgnore}\n`);
  return path;
}

export async function buildImage(plan: ContainerPlan, limits: Limits, workspace: string, runId: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  if (/\.ya?ml$/i.test(plan.containerfile)) throw new Error(`${plan.containerfile} is a compose file, not a Containerfile; Bedbug builds only Containerfiles and Dockerfiles`);
  const containerfile = resolveInside(workspace, plan.containerfile);
  const context = resolveInside(workspace, plan.buildContext);
  const hasIgnore = ignoreFileNames.some((name) => existsSync(join(context, name)));
  await podman(buildArgs(plan, limits, runId, containerfile, context, hasIgnore ? undefined : writeDefaultIgnore(workspace)), timeoutMs, signal);
  return imageTag(plan.target, runId);
}

export function podArgs(plan: ContainerPlan, limits: Limits, runId: string, allowEgress: boolean) {
  const name = resourceName(plan.target, runId);
  const container = `${name}-app`;
  const labels = labelArgs(runId, plan.target);
  const env = Object.entries(plan.env).flatMap(([key, value]) => {
    if (!envNamePattern.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    return ["--env", `${key}=${value}`];
  });
  return {
    pod: name,
    container,
    network: name,
    steps: [
      ["network", "create", ...(allowEgress ? [] : ["--internal"]), ...labels, name],
      ["pod", "create", "--name", name, "--network", name, "-p", `127.0.0.1::${plan.port}`, ...labels],
      [
        "run",
        "-d",
        "--pod",
        name,
        "--name",
        container,
        ...labels,
        "--read-only",
        "--tmpfs",
        "/tmp:rw,size=64m",
        "--cap-drop=all",
        "--security-opt",
        "no-new-privileges",
        "--cpus",
        String(limits.cpus),
        "--memory",
        limits.memory,
        "--pids-limit",
        String(limits.pids),
        ...env,
        imageTag(plan.target, runId),
      ],
    ],
  };
}

export async function startPod(plan: ContainerPlan, limits: Limits, runId: string, allowEgress: boolean, signal?: AbortSignal): Promise<RunningPod> {
  const { pod, container, network, steps } = podArgs(plan, limits, runId, allowEgress);
  for (const step of steps) await podman(step, undefined, signal);
  const format = `{{(index (index .InfraConfig.PortBindings "${plan.port}/tcp") 0).HostPort}}`;
  const hostPort = (await podman(["pod", "inspect", pod, "--format", format], undefined, signal)).trim();
  if (!/^\d+$/.test(hostPort)) throw new Error(`Pod ${pod} has no host port for ${plan.port}: ${hostPort}`);
  return { pod, container, network, baseUrl: `http://127.0.0.1:${hostPort}` };
}

export async function waitHealthy(baseUrl: string, healthPath: string, timeoutMs: number, signal?: AbortSignal): Promise<number> {
  const url = new URL(`${baseUrl}${healthPath.startsWith("/") ? "" : "/"}${healthPath}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now())));
      const response = await fetch(url, { redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      await response.body?.cancel();
      if (response.status < 500) return response.status;
    } catch {}
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())), undefined, signal ? { signal } : {});
  }
  throw new Error(`${url.href} not healthy after ${timeoutMs} ms`);
}

export async function podLogs(container: string, signal?: AbortSignal, lines = 80): Promise<string> {
  const { stdout, stderr } = await execute("podman", ["logs", "--tail", String(lines), container], 30_000, podmanEnv, signal);
  return [stdout, stderr].filter(Boolean).join("\n").trimEnd();
}

const cleanupSteps: { list: string[]; remove: string[][] }[] = [
  { list: ["pod", "ps", "-q"], remove: [["pod", "stop", "-t", "5"], ["pod", "rm", "-f"]] },
  { list: ["ps", "-aq"], remove: [["rm", "-f"]] },
  { list: ["network", "ls", "-q"], remove: [["network", "rm", "-f"]] },
  { list: ["images", "-q"], remove: [["rmi", "-f"]] },
];

export async function cleanup(label: string): Promise<string[]> {
  if (!cleanupLabelPattern.test(label)) return [`Invalid cleanup label: ${label}`];
  const errors: string[] = [];
  const attempt = async (args: string[]): Promise<string> => {
    try {
      return await podman(args, 60_000);
    } catch (error) {
      errors.push(errorMessage(error));
      return "";
    }
  };
  for (const { list, remove } of cleanupSteps) {
    const output = await attempt([...list, "--filter", `label=${label}`]);
    const ids = [...new Set(output.split("\n").map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) continue;
    for (const command of remove) await attempt([...command, ...ids]);
  }
  return errors;
}
