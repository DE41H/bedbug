import { z } from "zod";
import { clip, parse, severityRank } from "./contracts.ts";
import type { Db } from "./db.ts";
import { escapeMarkdown, headline, isNewFinding, type MorningReport, plural } from "./reporter.ts";

type DiscordOptions = { webhookUrl: string; db: Db; uiUrl: string };

const DiscordMessage = z.object({ id: z.string().min(1) }).describe("Discord message");
const discordLimit = 2000;

function discordMessage(report: MorningReport, uiUrl: string): string {
  const { api, docs } = report.findings;
  const ready = report.prs.pr_ready;
  const needsHuman = report.prs.gate_failed.length + report.prs.tirion_failed.length;
  const countParts: [number, string][] = [
    [api.length, plural(api.length, "bug")],
    [docs.length, `${docs.length} docs drift`],
    [ready.length, `${ready.length} ready`],
    [report.resolved.length, `${report.resolved.length} fixed`],
    [needsHuman, `${needsHuman} need a human`],
    [report.checks.length, `${report.checks.length} couldn't check`],
  ];
  const counts = [
    ...countParts.flatMap(([count, text]) => (count ? [text] : [])),
    `${report.targets.reduce((sum, target) => sum + target.counts.passed, 0)} passed`,
  ].join(" · ");
  const bySeverity = (list: MorningReport["resolved"]) => [...list].sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  const subject = (target: string, title: string): string => `${escapeMarkdown(clip(target, 40))}: ${escapeMarkdown(clip(title, 120))}`;
  const findingLines = (list: MorningReport["resolved"], limit: number): string[] =>
    bySeverity(list)
      .slice(0, limit)
      .map((finding) => `- **${finding.severity ?? "unrated"}** ${subject(finding.target, finding.title)}${isNewFinding(report, finding) ? " (new)" : ""}`);
  const list = (label: string, lines: string[]): string[] => (lines.length ? ["", label, ...lines] : []);
  const build = (limit: number): string =>
    [
      `🌙 **Bedbug · Night of ${report.night}**`,
      headline(report),
      counts,
      ...(report.mishaps.length ? [`Bedbug itself hit ${plural(report.mishaps.length, "snag")}; details in the full report.`] : []),
      ...list("🚀 **Ready**", ready.slice(0, limit).map((pr) => `- ${subject(pr.target, pr.title)}${pr.prUrl ? ` <${pr.prUrl}>` : ""}`)),
      ...list("🐛 **Bugs**", findingLines(api, limit)),
      ...list("📚 **Docs**", findingLines(docs, limit)),
      ...list("✅ **Fixed**", bySeverity(report.resolved).slice(0, limit).map((finding) => `- ${subject(finding.target, finding.title)}`)),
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
