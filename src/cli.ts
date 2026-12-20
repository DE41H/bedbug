#!/usr/bin/env node
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig, loadSecrets } from "./config.ts";
import { nightOf, runNight, type TargetResult } from "./daemon.ts";
import { openDb, type Db } from "./db.ts";
import { createFix } from "./fixer.ts";
import { errorMessage, execute } from "./pod.ts";
import { buildMorningReport, createReport, deliverDiscord, renderMarkdown } from "./reporter.ts";
import { createServer, serve } from "./server.ts";

type Command =
  | { command: "init" }
  | { command: "upgrade" }
  | { command: "run" }
  | { command: "report"; night?: string; send: boolean }
  | { command: "ui"; port: number }
  | { command: "help"; error?: string };

const defaultPort = 4848;
const commands = [
  ["init", "Create local config and secrets files in the current directory"],
  ["upgrade", "Upgrade the npm-global Bedbug install to the latest release"],
  ["run", "Check every target for tonight, then print the Morning Report"],
  ["report [--night YYYY-MM-DD] [--send]", "Rebuild the report (default: latest night); --send posts it to Discord"],
  [`ui [--port ${defaultPort}]`, "Serve the web UI on 127.0.0.1"],
];
const usage = `Usage: bb <command>\n\nCommands:\n${commands.map(([name = "", text = ""]) => `  ${name.padEnd(38)}${text}`).join("\n")}`;

const options = {
  night: { type: "string" },
  send: { type: "boolean", default: false },
  port: { type: "string", default: String(defaultPort) },
} as const;

function parseCli(argv: string[]): Command {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    return { command: "help", error: errorMessage(error) };
  }
  const { positionals, values } = parsed;
  const [command, ...extra] = positionals;
  if (extra.length) return { command: "help", error: `Unexpected argument: ${extra.join(" ")}` };
  if (command === "init") return { command };
  if (command === "upgrade") return { command };
  if (command === "run") return { command };
  if (command === "report") {
    if (values.night !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.night)) return { command: "help", error: "--night must be YYYY-MM-DD" };
    return { command, send: values.send, ...(values.night ? { night: values.night } : {}) };
  }
  if (command === "ui") {
    const port = Number(values.port);
    return Number.isInteger(port) && port > 0 && port < 65536 ? { command, port } : { command: "help", error: "--port must be a port number" };
  }
  return { command: "help", ...(command ? { error: `Unknown command: ${command}` } : {}) };
}

const uiUrl = (port: number): string => `http://127.0.0.1:${port}`;

function initializeProject(): number {
  const configDir = join(process.cwd(), "config");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(process.cwd(), "runs"), { recursive: true });
  const files = [
    { source: new URL("../config/bedbug.example.yaml", import.meta.url), name: "bedbug.yaml" },
    { source: new URL("../config/.env.example", import.meta.url), name: ".env" },
    { source: new URL("../config/.gitignore.example", import.meta.url), name: ".gitignore" },
  ];
  for (const { source, name } of files) {
    const destination = join(configDir, name);
    if (existsSync(destination)) {
      console.error(`${destination} already exists; leaving it unchanged.`);
      continue;
    }
    copyFileSync(fileURLToPath(source), destination);
    if (name === ".env") chmodSync(destination, 0o600);
    console.log(`Created ${destination}`);
  }
  console.log("Edit config/bedbug.yaml and config/.env before running Bedbug.");
  return 0;
}

async function upgrade(): Promise<number> {
  try {
    const { stdout, stderr } = await execute("npm", ["install", "--global", "@de41h/bedbug@latest"], 600_000);
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    return 0;
  } catch (error) {
    console.error(`Bedbug upgrade failed: ${errorMessage(error)}`);
    return 1;
  }
}

async function publish(db: Db, night: string, send: boolean, reportUrl: string, discordWebhookUrl = loadSecrets().discordWebhookUrl): Promise<void> {
  const report = buildMorningReport(db, night);
  if (send && discordWebhookUrl) {
    try {
      const { action } = await deliverDiscord(report, { webhookUrl: discordWebhookUrl, db, uiUrl: reportUrl });
      console.error(action === "posted" ? "Posted the Morning Report to Discord." : "Updated this night's Morning Report on Discord.");
    } catch (error) {
      console.error(`Discord delivery failed: ${errorMessage(error)}`);
    }
  } else if (send) console.error("DISCORD_WEBHOOK_URL is not set; skipping Discord.");
  process.stdout.write(renderMarkdown(report));
}

const lockPath = join("db", "run.lock");

const errorCode = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function readBootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

function readLock(): string | undefined {
  try {
    return readFileSync(lockPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function acquireLock(): boolean {
  mkdirSync("db", { recursive: true });
  const bootId = readBootId();
  const tempPath = `${lockPath}.${process.pid}`;
  writeFileSync(tempPath, `${process.pid} ${bootId}`);
  try {
    for (;;) {
      try {
        linkSync(tempPath, lockPath);
        return true;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      const content = readLock();
      if (content === undefined) continue;
      const [pidText = "", lockBootId = ""] = content.trim().split(" ");
      const pid = Number(pidText);
      if (lockBootId === bootId && Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        console.error(`another bb run is already running (pid ${pid})`);
        return false;
      }
      rmSync(lockPath, { force: true });
    }
  } finally {
    rmSync(tempPath, { force: true });
  }
}

async function run(): Promise<number> {
  if (!acquireLock()) return 1;
  try {
    const config = loadConfig();
    const secrets = loadSecrets();
    const db = openDb();
    const now = new Date();
    let results: TargetResult[] = [];
    try {
      results = await runNight({ config, db, fix: createFix({ config, secrets }), report: createReport() }, now);
    } catch (error) {
      console.error(`Bedbug run failed: ${errorMessage(error)}`);
    }
    await publish(db, nightOf(now), Boolean(secrets.discordWebhookUrl), config.uiUrl, secrets.discordWebhookUrl);
    db.close();
    return results.length && results.every((result) => result.status !== "failed") ? 0 : 1;
  } finally {
    rmSync(lockPath, { force: true });
  }
}

async function main(argv: string[]): Promise<number> {
  const command = parseCli(argv);
  if (command.command === "init") return initializeProject();
  if (command.command === "upgrade") return upgrade();
  if (command.command === "run") return run();
  if (command.command === "report") {
    const db = openDb();
    const night = command.night ?? db.nights()[0];
    if (!night) {
      console.error("No runs recorded yet.");
      return 1;
    }
    if (!db.runsForNight(night).length) {
      console.error(`No runs recorded for ${night}.`);
      return 1;
    }
    await publish(db, night, command.send, loadConfig().uiUrl);
    db.close();
    return 0;
  }
  if (command.command === "ui") {
    const allowedHosts = [`127.0.0.1:${command.port}`, `localhost:${command.port}`, new URL(loadConfig().uiUrl).host];
    serve(createServer(openDb(), allowedHosts), command.port);
    console.log(`Bedbug UI on ${uiUrl(command.port)}`);
    return 0;
  }
  if (command.error) console.error(command.error);
  console.log(usage);
  return command.error ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
