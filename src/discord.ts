import { z } from "zod";
import { clip, parse, severityRank } from "./contracts.ts";
import type { Db } from "./db.ts";
import { escapeMarkdown, headline, type MorningReport, plural, prLabels } from "./reporter.ts";

type DiscordOptions = { webhookUrl: string; db: Db; uiUrl: string };

const DiscordMessage = z.object({ id: z.string().min(1) }).describe("Discord message");
const discordLimit = 2000;

function discordMessage(report: MorningReport, uiUrl: string): string {
  const { api, docs } = report.findings;
  const counts = [
    `Confirmed: ${api.length} API, ${docs.length} docs`,
    `PRs: ${report.prs.pr_ready.length} ready, ${report.prs.gate_failed.length} gate failed, ${report.prs.tirion_failed.length} Tirion failed`,
    `Blocked or unverified: ${report.checks.length}`,
    `Passed: ${report.targets.reduce((sum, target) => sum + target.counts.passed, 0)}`,
  ].join(" · ");
  const topFindings = [...api, ...docs].sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  const topPrs = (["pr_ready", "gate_failed", "tirion_failed"] as const).flatMap((outcome) => report.prs[outcome]);
  const list = (title: string, lines: string[]): string[] => (lines.length ? ["", `**${title}**`, ...lines] : []);
  const build = (limit: number): string =>
    [
      `**Bedbug Morning Report · ${report.night}**`,
      headline(report),
      counts,
      ...(report.mishaps.length ? [`Bedbug itself hit ${plural(report.mishaps.length, "snag")}; details in the full report.`] : []),
      ...list(
        "Top findings",
        topFindings
          .slice(0, limit)
          .map((finding) => `- **${finding.severity ?? "unrated"}** ${escapeMarkdown(clip(finding.target, 40))}: ${escapeMarkdown(clip(finding.title, 120))}`),
      ),
      ...list(
        "Pull requests",
        topPrs.slice(0, limit).map((pr) => `- ${prLabels[pr.outcome]}: ${escapeMarkdown(clip(pr.title, 120))}${pr.prUrl ? ` <${pr.prUrl}>` : ""}`),
      ),
      "",
      `Full report: <${uiUrl.replace(/\/+$/, "")}/night/${report.night}>`,
    ].join("\n");
  for (let limit = 5; limit > 0; limit--) {
    const message = build(limit);
    if (message.length <= discordLimit) return message;
  }
  return clip(build(0), discordLimit);
}

export async function deliverDiscord(report: MorningReport, { webhookUrl, db, uiUrl }: DiscordOptions): Promise<"posted" | "edited"> {
  const key = `discord:${report.night}`;
  const body = JSON.stringify({ content: discordMessage(report, uiUrl), allowed_mentions: { parse: [] } });
  const send = async (url: URL, method: "POST" | "PATCH"): Promise<Response> => {
    try {
      return await fetch(url, { method, headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new Error(`Discord webhook request failed (${error instanceof Error ? error.name : "unknown error"})`);
    }
  };
  const action = db.getAction(key);
  if (action?.status === "done" && action.result) {
    const messageUrl = new URL(webhookUrl);
    messageUrl.pathname = `${messageUrl.pathname.replace(/\/+$/, "")}/messages/${encodeURIComponent(action.result)}`;
    const edited = await send(messageUrl, "PATCH");
    if (edited.ok) return "edited";
    if (edited.status !== 404) throw new Error(`Discord webhook returned ${edited.status} when editing the report`);
  }
  db.recordIntent(key, "discord");
  const url = new URL(webhookUrl);
  url.searchParams.set("wait", "true");
  const response = await send(url, "POST");
  if (!response.ok) {
    db.completeAction(key, "failed", `HTTP ${response.status}`);
    throw new Error(`Discord webhook returned ${response.status}`);
  }
  const { id } = parse(DiscordMessage, await response.json());
  db.completeAction(key, "done", id);
  return "posted";
}
