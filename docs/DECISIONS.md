# Architectural Decisions

## Use Omega for Agent Durability and SQLite for Domain Data

Omega owns durable agent execution. SQLite owns Bedbug's run stages, repositories, pods, findings, and pull-request status. Their reconciliation rules are in [STATE.md](STATE.md).

Use Omega's `@future-agi/omega-core` package for the SDK. Use Node's built-in `node:sqlite` with prepared SQL statements for domain data; do not assume Omega provides a SQLite durable-run store.

## Store Target Repositories Under `pods/<repo>/`

Each target repository and its generated container files live under ignored `pods/<repo>/` paths. Rootless Podman is defense in depth, not a VM boundary; see [ISOLATION.md](ISOLATION.md).

## Store Domain Data Under `db/`

Create Bedbug's SQLite database under `db/`; keep its schema and access code in `src/db.ts`. Keep Omega run data under `runs/`.

## Use `bedbug.yaml` for Top-Level Configuration

YAML is used for top-level configuration in `config/bedbug.yaml`; keep secrets in the ignored `config/.env`, never in example files. Per-target container metadata remains in `pods/<repo>/config.toml`.

## Analyze Documentation with Deterministic Checks

README and HTML findings should be supported by a missing local file, HTTP failure, broken anchor, or disagreement with the live API or OpenAPI contract.

Ambiguous checks use the `blocked` or `unverified` status from [CONTRACT.md](CONTRACT.md), not a confirmed finding. README commands must avoid destructive actions and run against the isolated target pod.

## Publish through npm and GCR

npm supports local CLI installs, while GCR supports containerized overnight runners.

## Use the Apache-2.0 License

The Apache license matches the project distribution goals and the Omega dependencies.
