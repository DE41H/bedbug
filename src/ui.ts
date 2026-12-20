import MarkdownIt from "markdown-it";
import { CheckStatus, Severity } from "./contracts.ts";
import { mishapKinds } from "./reporter.ts";

export type Flash = { kind: "ok" | "error"; message: string };
export type Section = "overview" | "reports" | "targets" | "settings" | "secrets";
type PageOptions = { title: string; section: Section; body: string; flash?: Flash | undefined; refreshSeconds?: number | undefined };
type ButtonVariant = "default" | "primary" | "danger";
type FieldOptions = {
  name: string;
  label: string;
  value?: string;
  hint?: string;
  type?: "text" | "number" | "url" | "password";
  required?: boolean;
  step?: string;
  idPrefix?: string;
  badge?: string;
  suffix?: string;
};

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => entities[char] ?? char);

const navItems: [Section, string, string][] = [
  ["overview", "Overview", "/"],
  ["reports", "Reports", "/nights"],
  ["targets", "Targets", "/targets"],
  ["settings", "Settings", "/settings"],
  ["secrets", "Secrets", "/secrets"],
];

const stylesheet = `
:root { color-scheme: light dark; --bg: #ffffff; --canvas: #f6f8fa; --fg: #1f2328; --muted: #59636e; --line: #d1d9e0; --accent: #0969da;
  --red: #d1242f; --amber: #9a6700; --blue: #0969da; --green: #1a7f37; --red-bg: #ffebe9; --green-bg: #dafbe1; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d1117; --canvas: #010409; --fg: #e6edf3; --muted: #9198a1; --line: #3d444d; --accent: #4493f8;
  --red: #ff7b72; --amber: #d29922; --blue: #58a6ff; --green: #3fb950; --red-bg: #2d1416; --green-bg: #11291a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--canvas); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; }
a { color: var(--accent); text-decoration: none; overflow-wrap: anywhere; }
a:hover { text-decoration: underline; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.topbar { background: var(--bg); border-bottom: 1px solid var(--line); }
.topbar-inner { max-width: 64rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1.5rem; }
.brand { font-weight: 600; font-size: 16px; color: var(--fg); }
.topbar nav { display: flex; flex-wrap: wrap; gap: .25rem; }
.topbar nav a { color: var(--muted); padding: .25rem .6rem; border-radius: 6px; }
.topbar nav a:hover { color: var(--fg); background: var(--canvas); text-decoration: none; }
.topbar nav a[aria-current="page"] { color: var(--fg); background: var(--canvas); font-weight: 600; }
main { max-width: 64rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; display: grid; gap: 1rem; }
.card { background: var(--bg); border: 1px solid var(--line); border-radius: 6px; min-width: 0; }
.card-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; padding: .6rem 1rem;
  background: var(--canvas); border-bottom: 1px solid var(--line); border-radius: 6px 6px 0 0; }
.card-header h2 { font-size: 14px; font-weight: 600; margin: 0; }
.card-body { padding: 1rem; overflow-wrap: anywhere; }
.card-body > :first-child { margin-top: 0; }
.card-body > :last-child { margin-bottom: 0; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.inline-form { display: inline; margin: 0; }
.btn { display: inline-block; font: inherit; font-weight: 500; line-height: 20px; padding: .25rem .75rem; border: 1px solid var(--line); border-radius: 6px;
  background: var(--canvas); color: var(--fg); cursor: pointer; }
.btn:hover { border-color: var(--muted); text-decoration: none; }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #ffffff; }
.btn-primary:hover { border-color: var(--fg); }
.btn-danger { color: var(--red); }
.field { display: grid; gap: .25rem; margin-bottom: 1rem; }
.field label { font-weight: 600; }
.field input { font: inherit; width: 100%; max-width: 32rem; padding: .3rem .6rem; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); }
.check { display: flex; align-items: flex-start; gap: .5rem; margin-bottom: 1rem; }
.check input { margin-top: .25rem; }
.check label { font-weight: 600; }
.hint { margin: 0; color: var(--muted); font-size: 12px; }
.fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: 0 1.25rem; }
.banner { padding: .6rem 1rem; border: 1px solid; border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
.banner-ok { background: var(--green-bg); border-color: var(--green); }
.banner-error { background: var(--red-bg); border-color: var(--red); }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { padding: .4rem .6rem; border-bottom: 1px solid var(--line); text-align: left; white-space: nowrap; vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
tr:last-child td { border-bottom: 0; }
td.wrap { white-space: normal; overflow-wrap: anywhere; }
.muted { color: var(--muted); }
.list { list-style: none; margin: 0; padding: 0; }
.list li { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem .6rem; padding: .45rem 0; border-bottom: 1px solid var(--line); }
.list li:last-child { border-bottom: 0; }
.field-label { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.input-row { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.input-row input { flex: 1 1 16rem; }
.list-form { flex: 1 1 auto; }
.list-form .field { margin: 0; }
.events { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
.pill { display: inline-block; padding: 0 .5rem; border: 1px solid currentColor; border-radius: 2em; font-size: 12px; font-weight: 500; line-height: 18px; white-space: nowrap; }
.pill-critical, .pill-high, .pill-confirmed, .pill-failed, .pill-podman, .pill-missing { color: var(--red); }
.pill-medium, .pill-blocked, .pill-unfinished, .pill-step-failed, .pill-cleanup { color: var(--amber); }
.pill-low, .pill-unrated, .pill-unverified, .pill-resumed, .pill-skipped, .pill-running { color: var(--blue); }
.pill-new, .pill-finished, .pill-set, .pill-done, .pill-idle { color: var(--green); }
.pill-not-set, .pill-optional { color: var(--muted); }
.report { line-height: 1.6; }
.report h2 { font-size: 16px; margin: 1.5rem 0 .5rem; padding-bottom: .3rem; border-bottom: 1px solid var(--line); }
.report blockquote { margin: 0 0 1rem; padding: 0 1rem; border-left: 3px solid var(--line); color: var(--muted); font-size: 16px; }
.report ul { padding-left: 1.25rem; }
.report li { margin: .35rem 0; }
.report code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--canvas); border-radius: 6px; padding: .1em .35em; overflow-wrap: anywhere; }
.report table { display: block; overflow-x: auto; }
.report hr { border: 0; border-top: 1px solid var(--line); margin: 1.5rem 0 1rem; }
.report em { color: var(--muted); }
@media (max-width: 40rem) { main { padding: 1rem .5rem 2rem; } .card-body { padding: .75rem; } }
`;

export function layout({ title, section, body, flash, refreshSeconds }: PageOptions): string {
  const nav = navItems
    .map(([id, label, href]) => `<a href="${href}"${id === section ? ` aria-current="page"` : ""}>${label}</a>`)
    .join("");
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    (refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : "") +
    `<title>${escapeHtml(title)} · Bedbug</title><style>${stylesheet}</style></head><body>` +
    `<header class="topbar"><div class="topbar-inner"><a class="brand" href="/">Bedbug</a><nav aria-label="Main">${nav}</nav></div></header>` +
    `<main>${flash ? `<div class="banner banner-${flash.kind}" role="${flash.kind === "error" ? "alert" : "status"}">${escapeHtml(flash.message)}</div>` : ""}${body}</main></body></html>`
  );
}

export const pill = (word: string): string => `<span class="pill pill-${escapeHtml(word.replace(/ /g, "-"))}">${escapeHtml(word)}</span>`;

export const card = (title: string, body: string, actions = ""): string =>
  `<section class="card"><div class="card-header"><h2>${escapeHtml(title)}</h2>${actions ? `<div class="actions">${actions}</div>` : ""}</div><div class="card-body">${body}</div></section>`;

export const postButton = (action: string, label: string, variant: ButtonVariant = "default"): string =>
  `<form method="post" action="${escapeHtml(action)}" class="inline-form"><button type="submit" class="btn btn-${variant}">${escapeHtml(label)}</button></form>`;

export const linkButton = (href: string, label: string): string => `<a class="btn" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;

export const submitButton = (label: string, variant: ButtonVariant = "primary", value?: string): string =>
  `<button type="submit" class="btn btn-${variant}"${value ? ` name="action" value="${escapeHtml(value)}"` : ""}>${escapeHtml(label)}</button>`;

export const form = (action: string, body: string, className = ""): string =>
  `<form method="post" action="${escapeHtml(action)}"${className ? ` class="${className}"` : ""}>${body}</form>`;

const hintHtml = (id: string, hint?: string): string => (hint ? `<p class="hint" id="${id}-hint">${escapeHtml(hint)}</p>` : "");
const describedBy = (id: string, hint?: string): string => (hint ? ` aria-describedby="${id}-hint"` : "");

export function textField({ name, label, value, hint, type = "text", required = false, step, idPrefix = "field", badge = "", suffix = "" }: FieldOptions): string {
  const id = `${idPrefix}-${name}`;
  const attributes = [
    `id="${id}"`,
    `name="${escapeHtml(name)}"`,
    `type="${type}"`,
    value === undefined ? "" : `value="${escapeHtml(value)}"`,
    required ? "required" : "",
    step ? `step="${escapeHtml(step)}"` : "",
    type === "password" ? `autocomplete="new-password"` : "",
  ].filter(Boolean);
  const input = `<input ${attributes.join(" ")}${describedBy(id, hint)}>`;
  return (
    `<div class="field"><div class="field-label"><label for="${id}">${escapeHtml(label)}</label>${badge}</div>` +
    `${suffix ? `<div class="input-row">${input}${suffix}</div>` : input}${hintHtml(id, hint)}</div>`
  );
}

export function checkboxField({ name, label, checked, hint }: { name: string; label: string; checked: boolean; hint?: string }): string {
  const id = `field-${name}`;
  return `<div class="check"><input id="${id}" name="${escapeHtml(name)}" type="checkbox"${checked ? " checked" : ""}${describedBy(id, hint)}><div><label for="${id}">${escapeHtml(label)}</label>${hintHtml(id, hint)}</div></div>`;
}

export const table = (headers: string[], rows: string[][], className = ""): string =>
  `<div class="table-wrap"><table${className ? ` class="${className}"` : ""}><thead><tr>${headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("")}</tr></thead>` +
  `<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;

const markdown = new MarkdownIt({ html: false, linkify: true });
const pillWords = new Set<string>([...Severity.options, "unrated", ...CheckStatus.exclude(["passed"]).options, "finished", "new", ...mishapKinds]);

export const reportHtml = (text: string): string =>
  `<div class="report">${markdown
    .render(text)
    .replace(/<strong>([a-z ]+)<\/strong>/g, (match, word: string) => (pillWords.has(word) ? pill(word) : match))}</div>`;
