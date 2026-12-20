# Task: a fun Morning Report and a local control panel

You are in the git worktree of branch `task/report-ui`. Read `AGENTS.md`, `docs/DESIGN.md` and `docs/PIPELINE.md` first and follow every rule in `AGENTS.md` (no comments in code, DRY, clear names, strict types, minimal code, no tests, keep docs accurate). Do not commit; I review and commit.

Working rules for this headless session:
- Use only plain shell commands. No `$(...)`, no backticks, no loops, no `eval`, no `node -e` or other inline interpreters, no heredocs.
- Never read or write outside this worktree (no `/tmp`). Use the file edit tools for edits.
- No network: do not add packages. Everything below is possible with the installed dependencies (`hono`, `markdown-it`, `yaml`, `zod`, Node built-ins).
- Check your work with `pnpm typecheck` and `pnpm build`; both must pass.

Two parts. Part A changes how the Morning Report reads. Part B turns `bb ui` into a control panel.

## Part A: Morning Report in the style of GitHub release notes

The report (`renderMarkdown` in `src/reporter.ts`) should read like a GitHub release / changelog page: an emoji-headed set of short sections, bullet items in the "* Fix X by @someone in <link>" voice, a tight summary at the top, and a light, playful tone. It must stay deterministic (same data, same text), escape target-controlled text exactly as today (`escapeMarkdown`, `codeSpan`), and keep working for nights with no targets.

### New data: what changed since the previous night

Add to `MorningReport` (built in `buildMorningReport`, from SQLite only):
- For each confirmed finding: `firstSeen` (the earliest night on which a run recorded that key as `confirmed`) so the report can tag it **new** (first seen tonight) or say `still here since <night>` / `seen N nights` (N = number of distinct nights with that key confirmed).
- `resolved`: findings that were `confirmed` on the previous night that has runs (the most recent night earlier than this one) for a target that **finished** tonight, and that are not confirmed tonight. These are "fixed since last night".
Add the needed prepared statements to `src/db.ts` (one query for first-seen night and night count per key, joining `run_findings` with `runs`; reuse `runsForNight`/`findingsForRun`/`reportFor` for the previous night). No N+1 queries per finding.

### Layout of the rendered Markdown

Roughly this shape (adapt wording, keep it short and fun; emoji only in headings and the title):

```
# 🌙 Night of 2026-12-20

> Bedbug checked 2 targets overnight and confirmed 3 API problems; 1 fix is ready for review.

**2 targets · 01:00 → 03:12 IST · 2 h 12 min · 14 checks passed**

## 🚀 Ready for review
* Fix missing 404 on GET /users/{id} by @tirion in <https://github.com/o/r/pull/12> · **high** · example-api
  Root cause: ...

## 🐛 Bugs found
* **critical** **new** example-api: POST /orders returns 500 · `curl ...`
  evidence summary
## 📚 Docs drift
## ✅ Fixed since last night
## 🧪 Needs a human        (gate failed, Tirion could not fix, drafts still waiting, skipped: each with its reason)
## 🚧 Couldn't check       (blocked / unverified)
## 🧰 Under the hood       (Bedbug's own mishaps: resumes, failures, cleanup, skips)
## 📊 Scoreboard           (the per-target table: status, started, took, confirmed, unverified, blocked, passed)

---
**Full night log**: `runs/2026-12-20-*.jsonl`
_closing line_
```

Rules:
- Sections with nothing in them are left out entirely, except: if nothing at all was found, show one cheerful line instead (e.g. "🎉 Quiet night. Every endpoint behaved and the docs told the truth."). The Scoreboard always shows when targets ran.
- Keep `headline()` as the one-sentence summary (it is also used by the web UI and Discord); you may polish its wording.
- Expand the closing lines to around 12 deterministic, night-picked one-liners with the same dry humour as today.
- The bold severity/status words (`**high**`, `**new**`, `**confirmed**`, ...) must stay exact lowercase words so the web UI can turn them into coloured labels.
- Update the Discord message (`src/discord.ts`) to the same voice: title line `🌙 **Bedbug · Night of <night>**`, the headline, a one-line count summary, top items under short emoji labels (🚀 ready, 🐛 bugs, 📚 docs, ✅ fixed), and the full-report link. Still under 2000 chars with the existing shrink loop, `allowed_mentions: { parse: [] }`, and no webhook URL in output.

## Part B: `bb ui` as a control panel

Make the web UI an intuitive local control panel from which the user can see everything and change everything, without the CLI. No client-side JavaScript and no external assets: plain HTML forms that POST and redirect (POST/redirect/GET), with an inline light/dark stylesheet. Split it so files stay focused: `src/server.ts` keeps the Hono app and routes; put the HTML layout, stylesheet and small view helpers in a new `src/ui.ts`.

### Pages (a top bar with the Bedbug name and nav: Overview, Reports, Targets, Settings, Secrets)

- **Overview `/`**: Status card: idle, or running (pid and since when) read from `db/run.lock`. Buttons: "Run now" (when idle) and "Stop run" (when running). The latest night's headline with a link to its report and a "Send to Discord" button. While a run is going, show the last 30 lines of tonight's run logs (`runs/<night>-*.jsonl`, newest last, as a compact event list: time, target, event, error) and add `<meta http-equiv="refresh" content="10">` so the page updates without JS. A setup checklist that shows what is missing (no targets, model key not set, `GITHUB_TOKEN` / `DISCORD_WEBHOOK_URL` / `SONAR_TOKEN` not set) with links to the page that fixes it.
- **Reports `/nights`** and **`/night/<night>`**: the list of nights (headlines for the 30 most recent) and each rendered report, styled like a GitHub release card: a header row with the night, a "Send to Discord" button and a link to the JSON; the Markdown body below with severity/status words shown as coloured pills. Keep `GET /api/nights/<night>` returning JSON exactly as today (404 on invalid/missing night).
- **Targets `/targets`**: a table of targets with edit and remove; an "Add target" form; an edit form per target (`/targets/<name>`) with every target field (`name`, `git`, `branch`, `openapi`, `sonarProject`, `egress` as a checkbox). Removing the last target is refused with a clear message, since the config needs at least one.
- **Settings `/settings`**: one form for `model`, `uiUrl` and every `limits` field, each with a one-line hint explaining it.
- **Secrets `/secrets`**: for `DISCORD_WEBHOOK_URL`, `GITHUB_TOKEN`, `SONAR_TOKEN` and the model provider key (`ANTHROPIC_API_KEY`; also show `OPENAI_API_KEY` and `GEMINI_API_KEY`), show only "set" or "not set", never any part of the value. Each has a password input to replace it and a "Clear" button. Empty submit leaves a value unchanged.

Every POST redirects back with a short flash message in the query string (`?ok=...` or `?error=...` with a fixed set of message codes mapped to text, never echoing user input unescaped) and the page shows it as a banner. Validation errors show the zod issue messages (escaped).

### Writing config and secrets (in `src/config.ts`)

- `saveConfig(config)`: validate with the existing `Config` schema, then write `config/bedbug.yaml` with `yaml`'s `stringify`, atomically (write `config/bedbug.yaml.<pid>.tmp`, then `renameSync`). Invalid input never reaches the file. Comments in the file are not kept; say so in the docs.
- `saveSecrets(updates: Record<string, string | null>)`: only for the allowed variable names above; rewrite `config/.env` keeping every other line and variable as is, set or clear the given ones, write atomically, `chmod 600`. Values containing newlines are rejected. Never log or render values.
- Reuse the existing `Config`/`Target` schemas; do not duplicate field rules. Export what the UI needs.

### Running and stopping from the UI

- "Run now" spawns the same CLI detached: `spawn(process.execPath, [process.argv[1], "run"], { detached: true, stdio: ["ignore", logFd, logFd], cwd: process.cwd() })` appending to `runs/ui.log`, then `unref()`. Refuse when the lock is held by a live pid. The run lock in `bb run` stays the single guard against double runs.
- Add to `src/lock.ts` an exported `runningPid(): number | undefined` that reuses its existing parsing and liveness/boot-id check (refactor `acquireLock` to share it, no duplicated parsing), and expose when the lock was taken (the lock file's mtime) for "running since".
- "Stop run" sends SIGTERM to the process group `-pid` when possible (runs started from the UI are group leaders, so Podman, git and Tirion children stop too), falling back to `pid`. The docs must say that a stopped run resumes on the next run and its leftover pod is removed then.

### Security (required)

- Keep the existing `Host` allowlist middleware.
- Every POST must also pass a same-origin check: require an `Origin` header whose host is in the allowed host set, or, when `Origin` is absent, `Sec-Fetch-Site: same-origin`; otherwise 403. This blocks cross-site form posts from other websites to `127.0.0.1`.
- Escape every value rendered into HTML (target names, URLs, zod messages, log lines). Use Hono's `html` tagged template or one shared `escapeHtml` helper, not ad-hoc replaces in many places.
- Secrets never appear in HTML, redirects, logs or `runs/`.
- `bb ui` still binds only `127.0.0.1`.
- `createServer` will need the config path's loader for each request (config can change while the UI runs): read config with `loadConfig()` per request rather than once at startup, and let the server report a readable error page if the config file is invalid.

### Visual design

Make it look designed, not generated: a calm, dense, tool-like interface in the spirit of GitHub's own UI. System font stack, one accent colour, neutral greys, 1px borders, 6px radius, clear focus styles, real `<label>`s for every input, buttons that say exactly what they do ("Save settings", "Add target", "Run now"). No gradients, glows, emoji in the panel chrome, or uppercase tracked labels. Severity pills: critical/high red, medium amber, low/unverified blue, blocked amber, new green, finished green. Must work on a phone width and in dark mode.

## Docs

Update `docs/DESIGN.md` (layout entry for `src/ui.ts`, the `bb ui` command and its pages, POST same-origin check, config/secrets writing, run/stop behaviour), `docs/PIPELINE.md` (Morning Report sections, first-seen and resolved data, Discord voice, web UI routes), `README.md` (`bb ui` as the control panel) and `docs/TODO.md` (remove the Web UI item this delivers; keep anything still undone). Keep everything accurate.

When done, print a short summary of the files you changed.
