# Bedbug

Overnight API and documentation checker with automated, SonarQube-gated fix PRs.

## How It Works

- Boots each target API repository in a rootless Podman pod.
- Probes the running API and checks its README, HTML, and OpenAPI docs against it.
- Sends confirmed findings to Tirion to open draft PRs, marking them ready only after SonarQube passes.
- Posts a Morning Report to Discord and serves it in a local web UI.

## Requirements

- Node.js >= 26 and pnpm.
- Rootless Podman.
- Tirion.
- GitHub CLI (`gh`).
- SonarQube Cloud project for each target repository.

## Setup

- Install dependencies: `pnpm install`
- Copy config: `cp config/bedbug.example.yaml config/bedbug.yaml` and edit target entries.
- Copy secrets: `cp config/.env.example config/.env` and fill in provider and token values.

## Commands

- `pnpm start run`: Check all targets now and print the Morning Report.
- `pnpm start report --night YYYY-MM-DD`: Rebuild a night's report; add `--send` to post to Discord.
- `pnpm start ui`: Start the local web UI on `http://127.0.0.1:4848`.

## Scheduling

- Nightly cron: `0 1 * * * cd /path/to/bedbug && pnpm start run >> runs/cron.log 2>&1`

## Docs

- [Design](docs/DESIGN.md): Scope, layout, configuration, dependencies, isolation, and decisions.
- [Pipeline](docs/PIPELINE.md): Omega workflow, contracts, durability, Tirion, SonarQube, and Morning Report.
- [Demo](docs/DEMO.md): Demo video shot list and submission checklist.
- [Feedback](docs/FEEDBACK.md): Notes on Tirion and Omega.

## Built With

- Tirion: Main build tool; each task runs headless in its own git worktree.
- Omega (`@future-agi/omega-core`): Agent workflow runtime.
- SonarQube Cloud: Quality gate on `main` and fix pull requests.

## AI Tools

- Tirion with Claude models through its Claude provider.
- Claude Code for planning, reviewing Tirion's output, and writing Tirion prompts.

## License

- Apache-2.0 (built during the Night Shift hackathon).
