import { parseArgs } from "node:util";
import { loadConfig, loadSecrets } from "./config.ts";
import { nightOf, runNight, type TargetResult } from "./daemon.ts";
import { openDb, type Db } from "./db.ts";
import { createFix } from "./fixer.ts";
import { errorMessage } from "./pod.ts";
import { buildMorningReport, createReport, deliverDiscord, renderMarkdown } from "./reporter.ts";
import { createServer, serve } from "./server.ts";

export type Command =
  | { command: "run" }
  | { command: "report"; night?: string; send: boolean }
  | { command: "ui"; port: number }
  | { command: "help"; error?: string };

export const defaultPort = 4848;
const commands = [
  ["run", "Check every target for tonight, then print the Morning Report"],
  ["report [--night YYYY-MM-DD] [--send]", "Rebuild the report (default: latest night); --send posts it to Discord"],
  [`ui [--port ${defaultPort}]`, "Serve the web UI on 127.0.0.1"],
];
export const usage = `Usage: pnpm start <command>\n\nCommands:\n${commands.map(([name = "", text = ""]) => `  ${name.padEnd(38)}${text}`).join("\n")}`;

const options = {
  night: { type: "string" },
  send: { type: "boolean", default: false },
  port: { type: "string", default: String(defaultPort) },
} as const;

export function parseCli(argv: string[]): Command {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    return { command: "help", error: errorMessage(error) };
  }
  const { positionals, values } = parsed;
  const [command, ...extra] = positionals;
  if (extra.length) return { command: "help", error: `Unexpected argument: ${extra.join(" ")}` };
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

async function publish(db: Db, night: string, send: boolean, discordWebhookUrl = loadSecrets().discordWebhookUrl): Promise<void> {
  const report = buildMorningReport(db, night);
  if (send && discordWebhookUrl) {
    try {
      const { sent } = await deliverDiscord(report, { webhookUrl: discordWebhookUrl, db, uiUrl: uiUrl(defaultPort) });
      console.error(sent ? "Posted the Morning Report to Discord." : "Discord already has this night's report.");
    } catch (error) {
      console.error(`Discord delivery failed: ${errorMessage(error)}`);
    }
  } else if (send) console.error("DISCORD_WEBHOOK_URL is not set; skipping Discord.");
  process.stdout.write(renderMarkdown(report));
}

async function run(): Promise<number> {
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
  await publish(db, nightOf(now), Boolean(secrets.discordWebhookUrl), secrets.discordWebhookUrl);
  db.close();
  return results.length && results.every((result) => result.status !== "failed") ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const command = parseCli(argv);
  if (command.command === "run") return run();
  if (command.command === "report") {
    const db = openDb();
    const night = command.night ?? db.nights()[0];
    if (!night) {
      console.error("No runs recorded yet.");
      return 1;
    }
    await publish(db, night, command.send);
    db.close();
    return 0;
  }
  if (command.command === "ui") {
    serve(createServer(openDb()), command.port);
    console.log(`Bedbug UI on ${uiUrl(command.port)}`);
    return 0;
  }
  if (command.error) console.error(command.error);
  console.log(usage);
  return command.error ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
