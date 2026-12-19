import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parse } from "./contracts.ts";

const text = z.string().min(1);
const count = z.number().int().positive();

const Target = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "must match ^[a-z0-9][a-z0-9-]*$"),
  git: text,
  branch: text,
  openapi: text.optional(),
  docsPages: z.array(text).optional(),
  sonarProject: text.optional(),
});

export const Config = z
  .strictObject({
    schedule: text,
    model: text,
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

export function loadConfig(path = "config/bedbug.yaml"): Config {
  return parse(Config, parseYaml(readFileSync(path, "utf8")));
}

export function loadSecrets(path = "config/.env"): Secrets {
  if (existsSync(path)) process.loadEnvFile(path);
  return Object.fromEntries(
    Object.entries(secretNames).flatMap(([name, variable]) => {
      const value = process.env[variable];
      return value ? [[name, value]] : [];
    }),
  );
}
