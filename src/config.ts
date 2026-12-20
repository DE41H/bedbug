import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { idPattern, parse, text } from "./contracts.ts";

const configPath = "config/bedbug.yaml";
const envPath = "config/.env";
const count = z.number().int().positive();

const githubUrlPattern = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/;

export function repoSlug(git: string): string {
  const match = githubUrlPattern.exec(git);
  if (!match) throw new Error(`Cannot parse owner/repo from ${git}`);
  return `${match[1]}/${match[2]}`;
}

const Target = z.strictObject({
  name: z.string().regex(idPattern, `must match ${idPattern.source}`),
  git: z.string().regex(githubUrlPattern, "must be a GitHub https or ssh URL"),
  branch: text,
  openapi: text.optional(),
  sonarProject: text.optional(),
  egress: z.boolean().default(false),
});

const Config = z
  .strictObject({
    model: text,
    uiUrl: z.url().default("http://127.0.0.1:4848"),
    limits: z.strictObject({
      cpus: z.number().positive(),
      memory: z.string().regex(/^\d+[kmg]?$/, "must be a size such as 2g"),
      pids: count,
      targetMinutes: count,
      maxFixes: count.default(3),
      tirionMinutes: count.default(20),
      gateMinutes: count.default(20),
    }),
    targets: z
      .array(Target)
      .min(1)
      .refine((targets: { name: string }[]) => new Set(targets.map((target) => target.name)).size === targets.length, "target names must be unique"),
  })
  .describe("Config");
export type Config = z.infer<typeof Config>;

export type Secrets = { discordWebhookUrl?: string; githubToken?: string; sonarToken?: string };

const secretNames = {
  discordWebhookUrl: "DISCORD_WEBHOOK_URL",
  githubToken: "GITHUB_TOKEN",
  sonarToken: "SONAR_TOKEN",
} as const;

export function loadConfig(): Config {
  if (!existsSync(configPath)) throw new Error(`${configPath} not found; run bb init first`);
  return parse(Config, parseYaml(readFileSync(configPath, "utf8")));
}

export function loadSecrets(): Secrets {
  const file = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  const secretVariables = new Set<string>(Object.values(secretNames));
  const secrets = Object.fromEntries(
    Object.entries(secretNames).flatMap(([name, variable]) => {
      const value = file[variable] || process.env[variable];
      return value ? [[name, value]] : [];
    }),
  );
  for (const variable of secretVariables) delete process.env[variable];
  for (const [variable, value] of Object.entries(file)) {
    if (!secretVariables.has(variable) && value !== undefined && process.env[variable] === undefined) process.env[variable] = value;
  }
  return secrets;
}
