import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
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

export const Target = z.strictObject({
  name: z.string().regex(idPattern, `must match ${idPattern.source}`),
  git: z.string().regex(githubUrlPattern, "must be a GitHub https or ssh URL"),
  branch: text,
  openapi: text.optional(),
  sonarProject: text.optional(),
  egress: z.boolean().default(false),
});
export type Target = z.infer<typeof Target>;

export const Config = z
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

export const editableSecrets = ["DISCORD_WEBHOOK_URL", "GITHUB_TOKEN", "SONAR_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"] as const;
export type SecretName = (typeof editableSecrets)[number];
export const isSecretName = (name: string): name is SecretName => (editableSecrets as readonly string[]).includes(name);

const readEnvText = (): string => (existsSync(envPath) ? readFileSync(envPath, "utf8") : "");
const envAssignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function writeAtomically(path: string, content: string, mode: number): void {
  const tempPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tempPath, content, { mode });
  renameSync(tempPath, path);
  chmodSync(path, mode);
}

export function loadConfig(): Config {
  if (!existsSync(configPath)) throw new Error(`${configPath} not found; run bb init first`);
  return parse(Config, parseYaml(readFileSync(configPath, "utf8")));
}

export function saveConfig(input: unknown): Config {
  const config = parse(Config, input);
  writeAtomically(configPath, stringifyYaml(config), 0o644);
  return config;
}

type EnvValues = ReturnType<typeof parseEnv>;
const secretFrom = (file: EnvValues, variable: string): string | undefined => file[variable] || process.env[variable] || undefined;

export const discordWebhookUrl = (): string | undefined => secretFrom(parseEnv(readEnvText()), secretNames.discordWebhookUrl);

export function secretStatus(): Record<SecretName, boolean> {
  const file = parseEnv(readEnvText());
  return Object.fromEntries(editableSecrets.map((name) => [name, Boolean(file[name] || process.env[name])])) as Record<SecretName, boolean>;
}

export function saveSecrets(updates: Record<string, string | null>): void {
  for (const [name, value] of Object.entries(updates)) {
    if (!isSecretName(name)) throw new Error(`${name} is not an editable secret`);
    if (value !== null && /[\r\n']/.test(value)) throw new Error(`${name} cannot contain newlines or single quotes`);
  }
  const assignment = (name: string, value: string | null | undefined): string => `${name}=${value ? `'${value}'` : ""}`;
  const written = new Set<string>();
  const lines = readEnvText()
    .split("\n")
    .flatMap((line) => {
      const name = envAssignment.exec(line)?.[1];
      if (name === undefined || !Object.hasOwn(updates, name)) return [line];
      if (written.has(name)) return [];
      written.add(name);
      return [assignment(name, updates[name])];
    });
  const added = Object.entries(updates).flatMap(([name, value]) => (written.has(name) || value === null ? [] : [assignment(name, value)]));
  writeAtomically(envPath, `${[lines.join("\n").replace(/\n+$/, ""), ...added].filter(Boolean).join("\n")}\n`, 0o600);
}

export function loadSecrets(): Secrets {
  const file = parseEnv(readEnvText());
  const secretVariables = new Set<string>(Object.values(secretNames));
  const secrets = Object.fromEntries(
    Object.entries(secretNames).flatMap(([name, variable]) => {
      const value = secretFrom(file, variable);
      return value ? [[name, value]] : [];
    }),
  );
  for (const variable of secretVariables) delete process.env[variable];
  for (const [variable, value] of Object.entries(file)) {
    if (!secretVariables.has(variable) && value !== undefined && process.env[variable] === undefined) process.env[variable] = value;
  }
  return secrets;
}
