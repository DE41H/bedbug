# Bedbug

Overnight API and documentation checker with automated, SonarQube-gated fix PRs.

## How It Works

- Boots each target API repository in a rootless Podman pod.
- Probes the running API and checks its README, HTML, and OpenAPI docs against it.
- Sends confirmed findings to Tirion to open draft PRs, marking them ready only after SonarQube passes.
- Posts a release-notes-style Morning Report to Discord and serves it in a local control panel.

## Requirements

- Node.js >= 26.
- Git.
- Rootless Podman.
- Tirion.
- GitHub CLI (`gh`).
- SonarQube Cloud project for each target repository.

## Install

- After the npm release, install globally: `npm install --global @de41h/bedbug`.
- Upgrade an npm-global installation to the latest release with `bb upgrade`.
- For source development, run `pnpm install`, then use `pnpm dev <command>`.
- For maintainers, `npm pack` builds and inspects the publishable package tarball.

## Setup

- Create a Bedbug project directory and run `bb init` there to create `config/bedbug.yaml`, `config/.env`, a config-local `.gitignore` that protects the local config and secrets, and `runs/`.
- Edit `config/bedbug.yaml` with target entries and fill in secrets in `config/.env`.
- Run Bedbug commands from the project directory; configuration, database, run logs, and target workspaces are stored relative to it.

## Commands

- `bb init`: Create local config and secrets templates without overwriting existing files, and the `runs/` directory.
- `bb upgrade`: Install the latest published `@de41h/bedbug` version globally using npm.
- `bb run`: Check all targets now and print the Morning Report.
- `bb report --night YYYY-MM-DD`: Rebuild a night's report; add `--send` to post it to Discord or update the night's existing Discord message.
- `bb ui`: Start the local control panel on `http://127.0.0.1:4848`: run or stop Bedbug, follow tonight's run log, read and resend reports, and edit targets, settings and secrets without the CLI (saving rewrites `config/bedbug.yaml` without its comments; secrets show only set or not set). Set `uiUrl` in `config/bedbug.yaml` when the Discord link should point elsewhere (its host is also accepted by the UI, which rejects requests for any other `Host` and cross-site form posts).
- A run stopped from the control panel resumes on the next run, which removes its leftover pod.
- Only one `bb run` runs at a time; a second one exits 1 while `db/run.lock` names a live pid from the current boot.
- A night runs from noon to noon and is named after the evening it starts, so a 01:00 run on 2026-12-21 belongs to night `2026-12-20`.
- Report times use the host's local time zone.

## Scheduling

- Nightly crontab (`crontab -e`):

```crontab
PATH=/home/you/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin
XDG_RUNTIME_DIR=/run/user/<uid>
0 1 * * * cd /path/to/bedbug-project && mkdir -p runs && bb run >> runs/cron.log 2>&1
```

- Put the directories of `node`, `bb`, `tirion`, `gh`, `git` and `podman` (see `command -v <name>`) on that `PATH`, and replace `<uid>` with the output of `id -u`.

## Docs

- [Design](docs/DESIGN.md): Scope, layout, configuration, dependencies, isolation, and decisions.
- [Pipeline](docs/PIPELINE.md): Omega workflow, contracts, durability, Tirion, SonarQube, and Morning Report.
- [TODO](docs/TODO.md): Planned product, distribution, web UI, and workflow follow-ups.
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
