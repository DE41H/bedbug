# Bedbug Plan

## Goal

Bedbug is an overnight API reliability and documentation checker. It starts a target API in an isolated environment, finds runtime and contract problems, analyzes documentation, suggests fixes, and produces a concise morning report.

## Desired Outcomes

- Containerize each target repository and run it in a rootless Podman pod.
- Store target repository workspaces under `pods/<repo>/` and Bedbug's SQLite database under `db/`.
- Keep untrusted target workloads isolated from Bedbug's worker and from other targets.
- Probe API endpoints for crashes, timeouts, authentication bypasses, and invalid behavior.
- Compare README examples and API documentation against the live OpenAPI contract and running API.
- Analyze README Markdown and repository or application HTML for dead, incorrect, or misleading links.
- Validate relative file links, route URLs, `curl` examples, and external HTTP targets.
- Mark checks that cannot run as blocked and uncertain results as unverified; never report either as confirmed dead.
- Keep read-only probes before mutation probes and exclude destructive documentation commands.
- Deduplicate repeated failures and produce copy-paste-ready reproduction commands.
- Suggest fixes and open pull requests with Triton when it is configured; report pull-request results in the Morning Report.
- Recover interrupted runs without restarting completed work.
- Produce a Morning Report with separate API and documentation findings.
- Send the report through Discord or Slack and provide a standalone HTML report and local web UI.

## Distribution

- Run directly from a cloned repository.
- Publish an npm package named `bedbug`.
- Publish a container image to Google Container Registry.
- Support repository configuration through `config/bedbug.yaml` and per-repository container configuration.

## User Experience

1. Initialize a target repository with `bedbug init`.
2. Run the analysis with `bedbug run` before leaving for the night.
3. Review a Morning Report for API failures, documentation drift, broken links, reproduction commands, and suggested fixes.
4. Use the HTML report or `bedbug ui` for triage.
5. Review any pull request opened by Triton.

See [Omega agents](OMEGA.md), [state and reconciliation](STATE.md), [agent contracts](CONTRACT.md), and [Podman isolation](ISOLATION.md) for implementation boundaries.

## Out of Scope

- Blind function-level fuzzing.
- Native desktop applications.
- SMTP or email as a required notification channel.
- Redis, message brokers, or external job queues.
