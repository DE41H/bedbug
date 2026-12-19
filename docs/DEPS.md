# TypeScript Dependencies

Use Node.js >= 22.18, TypeScript, and pnpm. Keep the dependency list small and add packages as their features are implemented.

| Purpose | Recommended package |
| --- | --- |
| Omega agents and durable runs | `@future-agi/omega-core` |
| CLI commands | `commander` |
| YAML/TOML config and validation | `yaml`, `@iarna/toml`, `zod` |
| SQLite database | Node.js built-in `node:sqlite` |
| OpenAPI parsing | `@apidevtools/swagger-parser` |
| README Markdown parsing | `markdown-it` |
| HTML parsing | `cheerio` |
| Local dashboard | `hono` |
| TypeScript build and development | `typescript`, `tsx`, `@types/node` |
| Formatting and linting | `@biomejs/biome` |

The manifest uses `@future-agi/omega-core` for SDK imports. The separate `@future-agi/omega` package installs the `omega` CLI and is not required by the runtime. `@future-agi/omega-sdk` is a higher-level public API; Bedbug's durable-run API is documented in `omega-core`. Add either package only if Bedbug imports it directly.

Use Node's built-in `fetch`, `node:sqlite`, `node:child_process`, and `node:fs` for HTTP, persistence, Podman/Triton subprocesses, and files. Use prepared SQL statements for Bedbug's small domain schema.

Add feature packages when implemented; Playwright is only needed if documentation pages require JavaScript rendering. The durable-run docs currently demonstrate `FileDurableRunStore`; Bedbug must not assume a `SqliteDurableRunStore` exists. See [STATE.md](STATE.md) for persistence boundaries.

References: [Omega durable runs](https://docs.futureagi.com/docs/omega/orchestration/durable-runs) · [Omega core package](https://www.npmjs.com/package/@future-agi/omega-core) · [Node SQLite](https://nodejs.org/api/sqlite.html)