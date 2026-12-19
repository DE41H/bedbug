# Omega Agents

Bedbug uses a five-agent Omega pipeline. **Alpha** and **Epsilon** work in parallel; their versioned outputs feed **Beta -> Gamma -> Delta**. Handoff schemas and status values are in [CONTRACT.md](CONTRACT.md).

## Alpha: Containerizer

Alpha inspects a target repository and prepares its API to run in an isolated pod.

- Reuse existing container artifacts before generating new ones.
- Generate missing container files and configuration in `pods/<repo>/`.
- Identify build commands, required services, ports, health checks, and startup requirements.
- Hand Beta the container configuration and any build or startup risks.

## Epsilon: Documentation Analyst

Epsilon works in parallel with Alpha, inspecting repository documentation without waiting for the API to start.

- Inventory README files, OpenAPI specifications, repository HTML, and static documentation.
- Extract Markdown and HTML links, local file references, and API routes or examples such as `curl` commands.
- Check static facts such as missing local targets, broken anchors, and external link status.
- Label uncertain checks as `unverified`; use `blocked` when a check cannot proceed, never report either as confirmed.
- Hand Beta a structured list of documentation sources, links, API examples, evidence, and checks needing live verification.

## Beta: Builder and Prober

Beta combines Alpha's runtime setup with Epsilon's documentation analysis.

- Build target images with a bounded concurrency pool and start target pods sequentially.
- Run read-only probes before mutation probes.
- Probe OpenAPI routes and discover undocumented route failures.
- Verify extracted README/API examples against the OpenAPI contract and isolated live API.
- Crawl explicitly configured application and documentation pages and check their links.
- Capture pod logs and HTTP evidence for failures.
- Pass verified findings with reproducible evidence to Gamma.

## Gamma: Triage and Fix

Gamma turns Beta's verified evidence into actionable findings and owns the fix/PR workflow.

- Deduplicate API failures and documentation problems.
- Determine the severity and root cause of each finding.
- Invoke the Triton CLI headlessly to generate a patch and open a pull request.
- Retry Triton once after a missing configuration or timeout.
- Record a report-only finding when Triton cannot produce a fix.
- Include the reproduction command or documentation location in every finding.

## Delta: Morning Reporter

Delta creates and delivers the final report; it does not generate patches or open pull requests.

- Summarize API crashes and documentation findings.
- Include copy-paste-ready reproduction commands.
- Include confirmed broken or inaccurate links, example corrections, and Gamma's pull-request links.
- Send Discord and Slack webhook notifications.
- Generate the standalone HTML report and local dashboard data.
- Clearly report when Triton failed or was not configured.

## Handoff

Alpha's container specification and Epsilon's documentation inventory are independent inputs to Beta. Epsilon can confirm static link and file issues directly, but API example or route claims that depend on runtime behavior remain provisional until Beta verifies them. Gamma receives evidence-backed findings from Beta; Delta reports Gamma's outcomes. Do not pass free-form agent prose as executable configuration or as the sole evidence for a finding.

## Durability and Recovery

Omega owns agent execution through `DurableRunController` and `DurableRunWorker`. Bedbug uses the supported `@future-agi/omega-core` SDK and a durable-run store documented by Omega; the current example uses `FileDurableRunStore`.

- Keep run-stage and domain records in `db/bedbug.sqlite`; keep Omega execution records in `runs/`.
- Reconcile the two stores idempotently after interruptions; do not claim atomic transactions across them.
- Follow [STATE.md](STATE.md) for lifecycle and recovery rules.
