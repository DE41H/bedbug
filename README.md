# Bedbug

Bedbug checks your API repositories overnight. For each target it boots the API in a rootless Podman pod, probes it, and checks its README, HTML and OpenAPI docs against the running API. Confirmed findings go to Tirion, which fixes them in pull requests that only become ready once the SonarQube quality gate passes. In the morning you get a short report in Discord and a local web UI.

Status: built during the Night Shift hackathon.

## Requirements

- Node.js >= 22.18 and pnpm
- Rootless Podman
- Tirion
- GitHub CLI (`gh`)
- A SonarQube Cloud project for each target repository

## Quick start

```sh
pnpm install
cp config/bedbug.example.yaml config/bedbug.yaml
cp config/.env.example config/.env
pnpm start run                          # check every target now and print the Morning Report
pnpm start report --night 2026-12-19    # rebuild a night's report; add --send to post it to Discord
pnpm start ui                           # web UI on http://127.0.0.1:4848
```

Edit `config/bedbug.yaml` to list your targets and fill in the secrets in `config/.env` before running.

To run nightly, add a cron entry:

```cron
0 1 * * * cd /path/to/bedbug && pnpm start run >> runs/cron.log 2>&1
```

## Docs

- [Design](docs/DESIGN.md): scope, layout, configuration, dependencies, isolation, decisions
- [Pipeline](docs/PIPELINE.md): Omega workflow, contracts, durability, Tirion, SonarQube, Morning Report
- [Demo](docs/DEMO.md): demo video shot list and submission checklist
- [Feedback](docs/FEEDBACK.md): notes on Tirion and Omega

## Built with

- **Tirion**: the main build tool; each task runs headless in its own git worktree.
- **Omega** (`@future-agi/omega-core`): the agent runtime.
- **SonarQube Cloud**: the quality gate on `main` and on fix pull requests.

AI tools used:

- Tirion with Claude models through its Claude provider.
- Claude Code for planning, reviewing Tirion's output, and writing Tirion prompts.

## License

Apache-2.0
