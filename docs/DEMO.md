# Demo

## Shot list (3 minutes max)

| Time | Shot |
| --- | --- |
| 0:00-0:20 | Tirion building part of Bedbug headless: show a `tirion-sessions/` prompt and the run. |
| 0:20-0:35 | `config/bedbug.yaml` and the target list. |
| 0:35-0:45 | Start a night run with `pnpm start run`. |
| 0:45-1:15 | The Omega workflow on one target: `containerize` and `inventory-docs` in parallel, then `probe` and `triage`. |
| 1:15-1:40 | A finding fixed by Tirion and a PR opened. |
| 1:40-2:00 | The SonarQube gate result on that PR and Bedbug marking it ready, or reporting the failure. |
| 2:00-2:30 | Pull-the-plug test: SIGKILL Bedbug mid-run (ideally during `probe` or `fix`), restart, show it resume from the last checkpoint with finished steps not re-run and no duplicate PR or Discord post. |
| 2:30-3:00 | The Morning Report in Discord and in the web UI. |

## Submission checklist

- [ ] Public repo created during the hackathon, with a license and a README listing the AI tools used.
- [ ] SonarQube Cloud project link with the quality gate passing on `main`.
- [ ] `runs/` log showing at least 6 unattended hours with timestamps, with no agent prompts answered during it.
- [ ] Demo video link.
- [ ] Feedback form, drawn from [FEEDBACK.md](FEEDBACK.md).
- [ ] Optional social posts tagging the sponsors.
