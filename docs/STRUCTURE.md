# Repository Structure

```text
bedbug/
├── config/                  # Local config and environment files (examples not present yet)
├── demo/                    # Demonstration target API (not present in this checkout yet)
├── docker/
│   ├── Dockerfile
│   └── Dockerfile.dockerignore
├── pods/
│   └── <repo>/              # Ignored target checkout and generated container files
├── db/
│   └── bedbug.sqlite        # Ignored domain database and WAL files
├── docs/
│   ├── PLAN.md
│   ├── OMEGA.md
│   ├── STATE.md
│   ├── CONTRACT.md
│   ├── ISOLATION.md
│   └── ...
├── runs/                    # Ignored Omega run store and artifacts
├── scripts/                 # Build, development, start, test and typecheck entry points
├── src/
│   ├── cli.ts
│   ├── config.ts
│   ├── db.ts
│   ├── daemon.ts
│   ├── pod.ts
│   ├── prober.ts
│   ├── agents.ts
│   ├── reporter.ts
│   └── server.ts
├── AGENTS.md
├── package.json
└── tsconfig.json
```

`src/` and `scripts/` are implementation scaffolds. The agent workflow and its persistence boundaries are documented in [OMEGA.md](OMEGA.md), [CONTRACT.md](CONTRACT.md), and [STATE.md](STATE.md).
