# Demo

3-minute demo shot list and hackathon submission checklist.

## Shot List

- `0:00-0:20`: Tirion building part of Bedbug headless (`tirion-sessions/` prompt and run).
- `0:20-0:35`: `config/bedbug.yaml` and target list.
- `0:35-0:45`: Start a night run with `pnpm start run`.
- `0:45-1:15`: Omega workflow on one target: `containerize` and `inventory-docs` in parallel, then `probe` and `triage`.
- `1:15-1:40`: Finding fixed by Tirion and draft PR opened.
- `1:40-2:00`: SonarQube gate result and Bedbug marking the PR ready or reporting failure.
- `2:00-2:30`: Pull-the-plug test: SIGKILL mid-run, restart, verify resume from checkpoint with no duplicate PR or Discord post.
- `2:30-3:00`: Morning Report in Discord and the local web UI.

## Submission Checklist

- [ ] Public repo created during the hackathon with a license and README listing AI tools used.
- [ ] SonarQube Cloud project link with quality gate passing on `main`.
- [ ] `runs/` log showing at least 6 unattended hours with timestamps and no answered prompts.
- [ ] Demo video link.
- [ ] Feedback form drawn from `FEEDBACK.md`.
- [ ] Optional social posts tagging the sponsors.
