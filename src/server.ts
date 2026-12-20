import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { serve as listen } from "@hono/node-server";
import { type Context, Hono } from "hono";
import {
  type Config,
  editableSecrets,
  isSecretName,
  loadConfig,
  discordWebhookUrl,
  repoSlug,
  saveConfig,
  saveSecrets,
  type SecretName,
  secretStatus,
  type Target,
} from "./config.ts";
import type { Db } from "./db.ts";
import { deliverDiscord } from "./discord.ts";
import { errorMessage } from "./exec.ts";
import { lockTakenAt, runningPid } from "./lock.ts";
import { nightOf } from "./night.ts";
import { buildMorningReport, clock, headline, type MorningReport, renderMarkdown, runLogs } from "./reporter.ts";
import {
  card,
  checkboxField,
  escapeHtml,
  type Flash,
  form,
  layout,
  linkButton,
  pill,
  postButton,
  reportHtml,
  type Section,
  submitButton,
  table,
  textField,
} from "./ui.ts";

const nightPattern = /^\d{4}-\d{2}-\d{2}$/;
const nightsWithHeadline = 30;
const recentEventCount = 30;
const refreshSeconds = 10;
const exampleSlug = "your-org/example-api";
const securityHeaders = [
  ["Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "no-referrer"],
] as const;

const okMessages = {
  run_started: "Run started. It shows up here once it takes the run lock.",
  run_stopped: "Stop signal sent. The next run resumes this night and removes its leftover pod.",
  discord_posted: "Posted the Morning Report to Discord.",
  discord_edited: "Updated this night's Morning Report on Discord.",
  target_added: "Target added.",
  target_saved: "Target saved.",
  target_removed: "Target removed.",
  settings_saved: "Settings saved.",
  secret_saved: "Secret saved.",
  secret_cleared: "Secret cleared.",
  secret_unchanged: "Nothing entered, so the secret was left unchanged.",
} as const;

const errorMessages = {
  run_active: "A run is already going.",
  run_idle: "No run is going, so there is nothing to stop.",
  stop_failed: "Could not signal the running process.",
  start_failed: "Could not start a run; see runs/ui.log.",
  last_target: "The config needs at least one target, so the last one cannot be removed.",
  unknown_target: "That target does not exist.",
  unknown_night: "There is no report for that night.",
  unknown_secret: "That secret cannot be edited here.",
  invalid_secret: "Secrets cannot contain newlines or single quotes.",
  discord_missing: "DISCORD_WEBHOOK_URL is not set.",
  discord_failed: "Discord delivery failed; the server log has the status code.",
} as const;

type Redirect = { ok: keyof typeof okMessages } | { error: keyof typeof errorMessages };
type HtmlStatus = 200 | 400 | 500;
type FormValues = (name: string) => string;
type TargetForm = { name: string; git: string; branch: string; openapi: string; sonarProject: string; egress: boolean };

const secretHints: Record<SecretName, string> = {
  DISCORD_WEBHOOK_URL: "Discord webhook the Morning Report is posted to (optional).",
  GITHUB_TOKEN: "Given to gh as GH_TOKEN to open, check and mark pull requests ready.",
  SONAR_TOKEN: "Reads SonarCloud issues when a pull request fails the quality gate.",
  ANTHROPIC_API_KEY: "Model key for anthropic: models.",
  OPENAI_API_KEY: "Model key for openai: models.",
  GEMINI_API_KEY: "Model key for gemini: models.",
};

const modelKeys: Record<string, SecretName> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY" };
const modelKey = (model: string): SecretName => modelKeys[model.split(":")[0] ?? ""] ?? "ANTHROPIC_API_KEY";

const limitFields = [
  ["cpus", "CPUs", "CPU cores each target's image build and pod may use.", "0.1"],
  ["memory", "Memory", "Memory limit for builds and pods, such as 2g.", undefined],
  ["pids", "Process limit", "Most processes a target's pod may run at once.", "1"],
  ["targetMinutes", "Minutes per target", "Whole time budget of one target, fixes and gate included.", "1"],
  ["maxFixes", "New fixes per run", "Most new pull requests Bedbug attempts for one target per night.", "1"],
  ["tirionMinutes", "Tirion minutes", "Time limit of one Tirion fix attempt.", "1"],
  ["gateMinutes", "Gate minutes", "How long to wait for the SonarQube check on a pull request.", "1"],
] as const satisfies readonly (readonly [keyof Config["limits"], string, string, string | undefined])[];

const targetHints = {
  name: "Lowercase letters, digits and dashes; names the pod and workspace.",
  git: "GitHub https or ssh URL of the repository.",
  branch: "Branch Bedbug checks out and opens pull requests against.",
  openapi: "Path of the OpenAPI file inside the repository (optional).",
  sonarProject: "SonarCloud project key, used to fix failed quality gates (optional).",
  egress: "Let the pod reach the internet. Leave off unless the API needs it to start.",
};

function startRun(): void {
  const script = process.argv[1];
  if (!script) throw new Error("cannot find the bb script to run");
  mkdirSync("runs", { recursive: true });
  const logFd = openSync(join("runs", "ui.log"), "a");
  try {
    spawn(process.execPath, [script, "run"], { detached: true, stdio: ["ignore", logFd, logFd], cwd: process.cwd() }).unref();
  } finally {
    closeSync(logFd);
  }
}

function stopRun(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    process.kill(pid, "SIGTERM");
  }
}

function allowedHosts(port: number): Set<string> {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  try {
    hosts.add(new URL(loadConfig().uiUrl).host);
  } catch {
    return hosts;
  }
  return hosts;
}

function sameOrigin(origin: string | undefined, fetchSite: string | undefined, hosts: Set<string>): boolean {
  if (origin === undefined) return fetchSite === "same-origin";
  try {
    return hosts.has(new URL(origin).host);
  } catch {
    return false;
  }
}

const redirectTo = (c: Context, path: string, flash: Redirect): Response => c.redirect(`${path}?${new URLSearchParams(flash)}`, 303);

function flashFrom(c: Context): Flash | undefined {
  const ok = c.req.query("ok");
  const error = c.req.query("error");
  if (ok && Object.hasOwn(okMessages, ok)) return { kind: "ok", message: okMessages[ok as keyof typeof okMessages] };
  if (error && Object.hasOwn(errorMessages, error)) return { kind: "error", message: errorMessages[error as keyof typeof errorMessages] };
  return undefined;
}

const render = (c: Context, title: string, section: Section, body: string, options: { flash?: Flash; refresh?: boolean; status?: HtmlStatus } = {}) =>
  c.html(layout({ title, section, body, flash: options.flash ?? flashFrom(c), refreshSeconds: options.refresh ? refreshSeconds : undefined }), options.status ?? 200);

const failure = (error: unknown): Flash => ({ kind: "error", message: errorMessage(error) });

async function formValues(c: Context): Promise<FormValues> {
  const body = await c.req.parseBody();
  return (name) => {
    const value = body[name];
    return typeof value === "string" ? value.trim() : "";
  };
}

const targetFormOf = (target: Target): TargetForm => ({ ...target, openapi: target.openapi ?? "", sonarProject: target.sonarProject ?? "" });

const targetFormFrom = (values: FormValues): TargetForm => ({
  name: values("name"),
  git: values("git"),
  branch: values("branch"),
  openapi: values("openapi"),
  sonarProject: values("sonarProject"),
  egress: values("egress") === "on",
});

const targetFrom = ({ openapi, sonarProject, ...rest }: TargetForm) => ({ ...rest, ...(openapi ? { openapi } : {}), ...(sonarProject ? { sonarProject } : {}) });

function targetFields(target: TargetForm | undefined, submitLabel: string): string {
  const text = (name: keyof Omit<TargetForm, "egress">, label: string, required: boolean) =>
    textField({ name, label, value: target?.[name] ?? "", hint: targetHints[name], required });
  return (
    `<div class="fields">${text("name", "Name", true)}${text("git", "Git URL", true)}${text("branch", "Branch", true)}` +
    `${text("openapi", "OpenAPI path", false)}${text("sonarProject", "SonarCloud project", false)}</div>` +
    checkboxField({ name: "egress", label: "Allow internet access", checked: target?.egress ?? false, hint: targetHints.egress }) +
    submitButton(submitLabel)
  );
}

function targetsBody(config: Config, draft?: TargetForm): string {
  const rows = config.targets.map((target) => {
    const path = `/targets/${encodeURIComponent(target.name)}`;
    return [
      `<a href="${escapeHtml(path)}">${escapeHtml(target.name)}</a>`,
      escapeHtml(target.git),
      escapeHtml(target.branch),
      escapeHtml(target.openapi ?? "–"),
      escapeHtml(target.sonarProject ?? "–"),
      target.egress ? "on" : "off",
      `<div class="actions">${linkButton(path, "Edit")}${postButton(`${path}/remove`, "Remove", "danger")}</div>`,
    ];
  });
  return (
    card("Targets", table(["Name", "Git URL", "Branch", "OpenAPI", "SonarCloud", "Internet", ""], rows)) +
    card("Add target", form("/targets", targetFields(draft, "Add target")))
  );
}

const editBody = (name: string, draft: TargetForm): string =>
  card(`Edit ${name}`, form(`/targets/${encodeURIComponent(name)}`, targetFields(draft, "Save target")), linkButton("/targets", "Back to targets"));

const settingsOf = (config: Config): Record<string, string> => ({
  model: config.model,
  uiUrl: config.uiUrl,
  ...Object.fromEntries(limitFields.map(([key]) => [key, String(config.limits[key])])),
});

function settingsBody(values: Record<string, string>): string {
  const limits = limitFields
    .map(([name, label, hint, step]) => textField({ name, label, hint, value: values[name] ?? "", required: true, ...(step ? { type: "number", step } : {}) }))
    .join("");
  return card(
    "Settings",
    form(
      "/settings",
      `<div class="fields">${textField({ name: "model", label: "Model", value: values["model"] ?? "", hint: "Provider and model for containerize and triage, such as anthropic:claude-sonnet-5-5.", required: true })}` +
        `${textField({ name: "uiUrl", label: "UI address", type: "url", value: values["uiUrl"] ?? "", hint: "Address the Discord report links to; its host is also accepted by this UI." })}</div>` +
        `<h3>Limits</h3><div class="fields">${limits}</div>${submitButton("Save settings")}` +
        `<p class="hint">Saving rewrites config/bedbug.yaml; comments in that file are not kept.</p>`,
    ),
  );
}

function settingsInput(config: Config, values: Record<string, string>): unknown {
  const value = (name: string): string => values[name] ?? "";
  const numberOrUnset = (text: string): number | undefined => (text === "" ? undefined : Number(text));
  return {
    ...config,
    model: value("model"),
    uiUrl: value("uiUrl") || undefined,
    limits: Object.fromEntries(limitFields.map(([name, , , step]) => [name, step ? numberOrUnset(value(name)) : value(name)])),
  };
}

function recentEvents(night: string): string {
  const events = [...runLogs(night).values()]
    .flatMap((lines) => {
      const target = lines.find((line) => line.event === "started")?.target;
      return lines.map((line) => ({ at: line.at, target: line.target ?? target ?? "night", event: line.step ? `${line.event} · ${line.step}` : line.event, error: line.error ?? "" }));
    })
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-recentEventCount);
  if (!events.length) return `<p class="muted">No events logged for ${escapeHtml(night)} yet.</p>`;
  return table(
    ["Time", "Target", "Event", "Error"],
    events.map((event) => [escapeHtml(clock(event.at)), escapeHtml(event.target), escapeHtml(event.event), escapeHtml(event.error)]),
    "events",
  );
}

function setupChecklist(): string {
  const secrets = secretStatus();
  let config: Config | undefined;
  let configError = "";
  try {
    config = loadConfig();
  } catch (error) {
    configError = errorMessage(error);
  }
  const key = modelKey(config?.model ?? "");
  const items: [boolean | "optional", string, string, string][] = [
    [config !== undefined, configError ? `config/bedbug.yaml cannot be loaded: ${configError}` : "config/bedbug.yaml loads", "/settings", "Settings"],
    [Boolean(config?.targets.some((target) => repoSlug(target.git) !== exampleSlug)), "At least one real target, not the example", "/targets", "Targets"],
    [secrets[key], `${key} is set for the model`, "/secrets", "Secrets"],
    [secrets.GITHUB_TOKEN, "GITHUB_TOKEN is set for pull requests", "/secrets", "Secrets"],
    [secrets.SONAR_TOKEN, "SONAR_TOKEN is set for fixing failed quality gates", "/secrets", "Secrets"],
    [secrets.DISCORD_WEBHOOK_URL || "optional", "DISCORD_WEBHOOK_URL is set for Discord reports", "/secrets", "Secrets"],
  ];
  return `<ul class="list">${items
    .map(
      ([done, label, href, page]) =>
        `<li>${pill(done === true ? "done" : done === "optional" ? "optional" : "missing")}<span>${escapeHtml(label)}</span>${done === true ? "" : `<a href="${href}">Fix in ${page}</a>`}</li>`,
    )
    .join("")}</ul>`;
}

export function createServer(db: Db, port: number): Hono {
  const app = new Hono();

  app.use(async (c, next) => {
    await next();
    for (const [name, value] of securityHeaders) c.res.headers.set(name, value);
  });

  app.use(async (c, next) => {
    const hosts = allowedHosts(port);
    if (!hosts.has(c.req.header("host") ?? "")) return c.text("Forbidden", 403);
    if (c.req.method === "POST" && !sameOrigin(c.req.header("origin"), c.req.header("sec-fetch-site"), hosts)) return c.text("Forbidden", 403);
    return next();
  });

  app.onError((error, c) =>
    c.html(layout({ title: "Error", section: "overview", body: card("Something went wrong", `<p>${escapeHtml(errorMessage(error))}</p>`) }), 500),
  );

  const report = (night: string): MorningReport | undefined => {
    if (!nightPattern.test(night)) return undefined;
    const built = buildMorningReport(db, night);
    return built.targets.length > 0 || built.mishaps.length > 0 ? built : undefined;
  };
  const nightPath = (night: string): string => `/night/${night}`;
  const sendButton = (night: string): string => postButton(`${nightPath(night)}/send`, "Send to Discord");

  app.get("/", (c) => {
    const pid = runningPid();
    const since = pid === undefined ? undefined : lockTakenAt();
    const latest = db.nights()[0];
    const status =
      pid === undefined
        ? card("Status", `<p>${pill("idle")} No run is going.</p>`, postButton("/run", "Run now", "primary"))
        : card("Status", `<p>${pill("running")} pid ${pid}${since ? ` since ${escapeHtml(clock(since.toISOString()))}` : ""}</p>`, postButton("/stop", "Stop run", "danger"));
    const latestCard = latest
      ? card(
          `Night of ${latest}`,
          `<p>${escapeHtml(headline(buildMorningReport(db, latest)))}</p>`,
          `${linkButton(nightPath(latest), "Open report")}${sendButton(latest)}`,
        )
      : card("Latest report", `<p class="muted">No nights yet. Press Run now to check your targets.</p>`);
    const tonight = nightOf(new Date());
    const events = pid === undefined ? "" : card(`Run log for ${tonight}`, recentEvents(tonight));
    return render(c, "Overview", "overview", status + events + latestCard + card("Setup", setupChecklist()), { refresh: pid !== undefined });
  });

  app.post("/run", (c) => {
    if (runningPid() !== undefined) return redirectTo(c, "/", { error: "run_active" });
    try {
      startRun();
    } catch (error) {
      console.error(`Could not start a run: ${errorMessage(error)}`);
      return redirectTo(c, "/", { error: "start_failed" });
    }
    return redirectTo(c, "/", { ok: "run_started" });
  });

  app.post("/stop", (c) => {
    const pid = runningPid();
    if (pid === undefined) return redirectTo(c, "/", { error: "run_idle" });
    try {
      stopRun(pid);
    } catch {
      return redirectTo(c, "/", { error: "stop_failed" });
    }
    return redirectTo(c, "/", { ok: "run_stopped" });
  });

  app.get("/nights", (c) => {
    const nights = db.nights();
    const items = nights.map(
      (night, index) =>
        `<li><a href="${nightPath(night)}">${night}</a>${index < nightsWithHeadline ? `<span class="muted">${escapeHtml(headline(buildMorningReport(db, night)))}</span>` : ""}</li>`,
    );
    return render(c, "Reports", "reports", card("Reports", items.length ? `<ul class="list">${items.join("")}</ul>` : `<p class="muted">No nights yet.</p>`));
  });

  app.get("/night/:night", (c) => {
    const found = report(c.req.param("night"));
    if (!found) return c.notFound();
    const body = renderMarkdown(found).split("\n").slice(1).join("\n");
    return render(
      c,
      `Night of ${found.night}`,
      "reports",
      card(`Night of ${found.night}`, reportHtml(body), `${sendButton(found.night)}${linkButton(`/api/nights/${found.night}`, "JSON")}`),
    );
  });

  app.post("/night/:night/send", async (c) => {
    const found = report(c.req.param("night"));
    if (!found) return redirectTo(c, "/nights", { error: "unknown_night" });
    const path = nightPath(found.night);
    const webhookUrl = discordWebhookUrl();
    if (!webhookUrl) return redirectTo(c, path, { error: "discord_missing" });
    try {
      const action = await deliverDiscord(found, { webhookUrl, db, uiUrl: loadConfig().uiUrl });
      return redirectTo(c, path, { ok: action === "posted" ? "discord_posted" : "discord_edited" });
    } catch (error) {
      console.error(`Discord delivery failed: ${errorMessage(error)}`);
      return redirectTo(c, path, { error: "discord_failed" });
    }
  });

  app.get("/api/nights/:night", (c) => {
    const found = report(c.req.param("night"));
    return found ? c.json(found) : c.json({ error: "no report for that night" }, 404);
  });

  app.get("/targets", (c) => render(c, "Targets", "targets", targetsBody(loadConfig())));

  app.post("/targets", async (c) => {
    const config = loadConfig();
    const draft = targetFormFrom(await formValues(c));
    try {
      saveConfig({ ...config, targets: [...config.targets, targetFrom(draft)] });
    } catch (error) {
      return render(c, "Targets", "targets", targetsBody(config, draft), { flash: failure(error), status: 400 });
    }
    return redirectTo(c, "/targets", { ok: "target_added" });
  });

  app.get("/targets/:name", (c) => {
    const name = c.req.param("name");
    const target = loadConfig().targets.find((candidate) => candidate.name === name);
    return target ? render(c, `Edit ${name}`, "targets", editBody(name, targetFormOf(target))) : redirectTo(c, "/targets", { error: "unknown_target" });
  });

  app.post("/targets/:name", async (c) => {
    const name = c.req.param("name");
    const config = loadConfig();
    if (!config.targets.some((target) => target.name === name)) return redirectTo(c, "/targets", { error: "unknown_target" });
    const draft = targetFormFrom(await formValues(c));
    try {
      saveConfig({ ...config, targets: config.targets.map((target) => (target.name === name ? targetFrom(draft) : target)) });
    } catch (error) {
      return render(c, `Edit ${name}`, "targets", editBody(name, draft), { flash: failure(error), status: 400 });
    }
    return redirectTo(c, "/targets", { ok: "target_saved" });
  });

  app.post("/targets/:name/remove", (c) => {
    const name = c.req.param("name");
    const config = loadConfig();
    if (!config.targets.some((target) => target.name === name)) return redirectTo(c, "/targets", { error: "unknown_target" });
    if (config.targets.length === 1) return redirectTo(c, "/targets", { error: "last_target" });
    saveConfig({ ...config, targets: config.targets.filter((target) => target.name !== name) });
    return redirectTo(c, "/targets", { ok: "target_removed" });
  });

  app.get("/settings", (c) => render(c, "Settings", "settings", settingsBody(settingsOf(loadConfig()))));

  app.post("/settings", async (c) => {
    const config = loadConfig();
    const read = await formValues(c);
    const values = Object.fromEntries(["model", "uiUrl", ...limitFields.map(([name]) => name)].map((name) => [name, read(name)]));
    try {
      saveConfig(settingsInput(config, values));
    } catch (error) {
      return render(c, "Settings", "settings", settingsBody(values), { flash: failure(error), status: 400 });
    }
    return redirectTo(c, "/settings", { ok: "settings_saved" });
  });

  app.get("/secrets", (c) => {
    const status = secretStatus();
    const rows = editableSecrets.map(
      (name) =>
        `<li>${form(
          `/secrets/${name}`,
          textField({
            name: "value",
            label: name,
            type: "password",
            hint: secretHints[name],
            idPrefix: name,
            badge: pill(status[name] ? "set" : "not set"),
            suffix: `<div class="actions">${submitButton("Save", "primary", "save")}${submitButton("Clear", "danger", "clear")}</div>`,
          }),
          "list-form",
        )}</li>`,
    );
    return render(
      c,
      "Secrets",
      "secrets",
      card("Secrets", `<p class="hint">Values are stored in config/.env and never shown. Leave a field empty to keep its value.</p><ul class="list">${rows.join("")}</ul>`),
    );
  });

  app.post("/secrets/:name", async (c) => {
    const name = c.req.param("name");
    if (!isSecretName(name)) return redirectTo(c, "/secrets", { error: "unknown_secret" });
    const values = await formValues(c);
    if (values("action") === "clear") {
      saveSecrets({ [name]: null });
      return redirectTo(c, "/secrets", { ok: "secret_cleared" });
    }
    const value = values("value");
    if (!value) return redirectTo(c, "/secrets", { ok: "secret_unchanged" });
    try {
      saveSecrets({ [name]: value });
    } catch {
      return redirectTo(c, "/secrets", { error: "invalid_secret" });
    }
    return redirectTo(c, "/secrets", { ok: "secret_saved" });
  });

  return app;
}

export function serve(app: Hono, port: number) {
  return listen({ fetch: app.fetch, port, hostname: "127.0.0.1" });
}
