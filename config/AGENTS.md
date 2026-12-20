# config

Runtime configuration and secrets loaded by `src/config.ts`.

## Files

- `bedbug.example.yaml`: Tracked example config showing `model`, `uiUrl`, `limits`, and `targets` (`git` must be a GitHub https or ssh URL).
- `bedbug.yaml`: Local runtime config (gitignored); copied from `bedbug.example.yaml` by `bb init`.
- `.env.example`: Tracked list of required and optional secret names.
- `.env`: Local secrets file (gitignored); copied from `.env.example` by `bb init` and parsed only on the host; the three Bedbug secrets stay out of `process.env`, other variables (such as the model provider key) are copied in when unset.
- `.gitignore.example`: Template copied to `.gitignore` by `bb init` to protect local config and secrets.

## Secrets

- `DISCORD_WEBHOOK_URL`: Posts the nightly Morning Report to Discord and edits it on later runs that night (optional).
- `GITHUB_TOKEN`: Passed to `gh` as `GH_TOKEN` for PR checks, creation, and ready state.
- `SONAR_TOKEN`: Queries SonarCloud issues when a PR quality gate fails.
- `ANTHROPIC_API_KEY`: Authenticates the model provider for `containerize` and `triage` agent steps.

## Rules

- Never commit `bedbug.yaml` or `.env`.
- Never pass `.env`, `GITHUB_TOKEN`, or `SONAR_TOKEN` into target pods, Tirion, or run logs.
- Update `bedbug.example.yaml` and `.env.example` when config keys or secret names change.
