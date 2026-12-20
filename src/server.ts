import { serve as listen } from "@hono/node-server";
import { Hono } from "hono";
import MarkdownIt from "markdown-it";
import type { Db } from "./db.ts";
import { buildMorningReport, headline, type MorningReport, renderMarkdown } from "./reporter.ts";

const nightPattern = /^\d{4}-\d{2}-\d{2}$/;
const markdown = new MarkdownIt({ html: false, linkify: true });
const tags = new Set(["critical", "high", "medium", "low", "unrated", "confirmed", "unverified", "blocked", "finished", "failed", "unfinished", "step failed", "resumed", "podman", "cleanup", "skipped"]);

const style = `
:root { color-scheme: light dark; --bg: #fbfaf7; --fg: #1d1d1f; --muted: #6b6b70; --line: #e3e1dc; --card: #ffffff; --link: #1f5fbf;
  --bad: #b42318; --warn: #a15c00; --ok: #18794e; --info: #3e4c9c; }
@media (prefers-color-scheme: dark) { :root { --bg: #16171a; --fg: #e8e6e3; --muted: #9a9aa0; --line: #2c2e33; --card: #1e2024; --link: #8ab4ff;
  --bad: #ff8a80; --warn: #f5c26b; --ok: #6fdc9f; --info: #a7b4ff; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 52rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
h1 { font-size: 1.6rem; line-height: 1.25; margin: 0 0 .75rem; }
h1 + p { font-size: 1.15rem; }
h2 { font-size: 1.2rem; margin-top: 2rem; padding-bottom: .25rem; border-bottom: 1px solid var(--line); }
h3 { font-size: 1rem; color: var(--muted); }
a { color: var(--link); overflow-wrap: anywhere; }
code { font: .88em ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--card); border: 1px solid var(--line); border-radius: 4px; padding: .05em .3em; overflow-wrap: anywhere; }
ul { padding-left: 1.2rem; }
li { margin: .4rem 0; }
table { border-collapse: collapse; width: 100%; display: block; overflow-x: auto; font-size: .92rem; }
th, td { border: 1px solid var(--line); padding: .35rem .6rem; text-align: left; white-space: nowrap; }
th { background: var(--card); }
hr { border: 0; border-top: 1px solid var(--line); margin: 2rem 0 1rem; }
em { color: var(--muted); }
nav { margin-bottom: 1rem; font-size: .9rem; }
.tag { display: inline-block; font-size: .78em; font-weight: 600; text-transform: uppercase; letter-spacing: .03em; padding: 0 .45em; border-radius: 4px; border: 1px solid currentColor; }
.tag-critical, .tag-high, .tag-confirmed, .tag-failed, .tag-podman { color: var(--bad); }
.tag-medium, .tag-blocked, .tag-unfinished, .tag-step-failed, .tag-cleanup { color: var(--warn); }
.tag-finished { color: var(--ok); }
.tag-low, .tag-unrated, .tag-unverified, .tag-resumed, .tag-skipped { color: var(--info); }
`;

const tagged = (html: string): string =>
  html.replace(/<strong>([a-z ]+)<\/strong>/g, (match, word: string) => (tags.has(word) ? `<strong class="tag tag-${word.replace(" ", "-")}">${word}</strong>` : match));

const page = (title: string, body: string, home = false): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<title>${title}</title><style>${style}</style></head><body><main>${home ? "" : `<nav><a href="/">All nights</a></nav>`}${tagged(markdown.render(body))}</main></body></html>`;

const hasContent = (report: MorningReport): boolean => report.targets.length > 0 || report.mishaps.length > 0;
const nightsWithHeadline = 30;

export function createServer(db: Db, allowedHosts: string[], runsDir = "runs"): Hono {
  const app = new Hono();
  const hosts = new Set(allowedHosts);
  app.use(async (c, next) => {
    if (!hosts.has(c.req.header("host") ?? "")) return c.text("Forbidden", 403);
    return next();
  });
  const report = (night: string): MorningReport | undefined => {
    if (!nightPattern.test(night)) return undefined;
    const built = buildMorningReport(db, night, runsDir);
    return hasContent(built) ? built : undefined;
  };

  app.get("/", (c) => {
    const nights = db
      .nights()
      .map((night, index) => `- [${night}](/night/${night})${index < nightsWithHeadline ? `: ${headline(buildMorningReport(db, night, runsDir))}` : ""}`);
    return c.html(page("Bedbug Morning Reports", ["# Bedbug Morning Reports", "", ...(nights.length ? nights : ["No nights yet. Run `bb run` first."])].join("\n"), true));
  });

  app.get("/night/:night", (c) => {
    const found = report(c.req.param("night"));
    return found ? c.html(page(`Bedbug Morning Report ${found.night}`, renderMarkdown(found))) : c.notFound();
  });

  app.get("/api/nights/:night", (c) => {
    const found = report(c.req.param("night"));
    return found ? c.json(found) : c.json({ error: "no report for that night" }, 404);
  });

  return app;
}

export function serve(app: Hono, port: number) {
  return listen({ fetch: app.fetch, port, hostname: "127.0.0.1" });
}
