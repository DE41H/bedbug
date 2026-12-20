# Fixups for the report and control panel

I tested the UI and report. Fix these in the same worktree, following every rule in AGENTS.md. Same working rules as before: single plain shell commands only, no servers, no curl, no network, never read any .env file, never write outside the worktree. Finish with `pnpm typecheck` and `pnpm build` passing, and update docs where behaviour changes.

1. Clickjacking: another website can frame the panel and trick a click on Run now, Stop run or Remove. Add a middleware that sets on every response `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. Mention it in docs/DESIGN.md Isolation.
2. The UI calls `loadSecrets()` for "Send to Discord". That deletes secrets from the long-running UI process's env and copies model keys from config/.env into it, so a later "Run now" child inherits the old model key even after the user changes it on the Secrets page (the child's `loadSecrets` only fills unset variables). The UI must never mutate `process.env`: add a read-only way to get the Discord webhook (same precedence as `loadSecrets`: file value, then environment) in `src/config.ts`, reuse it inside `loadSecrets` so the precedence is written once, and use it in the server.
3. "Fixed since last night" wrongly lists a finding that is still present tonight as `blocked` or `unverified` (it was not checked, not fixed). Only count a previous confirmed key as resolved when tonight's finished run for that target has no non-`passed` finding with that key.
4. `headline()` should mention fixes since last night, e.g. "...; 2 problems from last night are fixed." when `resolved` is non-empty.
5. PR items with outcome `skipped` (over the fix limit, not enough time, not confirmed) do not need a human. Move them to their own section after "Needs a human": `## ⏭️ Saved for another night`, each with its reason. Keep `gate_failed`, `tirion_failed` and `pr_opened` in "Needs a human".
6. Secrets page layout is ragged: the set/not-set pill sits at the bottom left of each row and pushes the input so inputs do not line up. Put the pill inline right after the label text (inside the label row), keep every input left-aligned in one column, and the Save/Clear buttons aligned with the input.
7. Overview run log: the Event column shows `step.started` without the step. Show the step name too when the line has one (e.g. `step.started · probe`).
8. Discord count line shows zero counts like `0 bugs`. Leave out zero counts (keep `passed` always), and keep the rest of the message as is.

Print a short summary when done.
