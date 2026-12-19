# Task: Podman pods and the prober (docs inventory, safe fetch, API probes)

Work in this worktree on branch `task/pod-prober`. Do not commit. Read `AGENTS.md`, `docs/DESIGN.md`, `docs/PIPELINE.md`, then `src/contracts.ts`, `src/config.ts`, `src/db.ts`, `src/runlog.ts` and reuse them (schemas, `parse`, `findingKey`, `Config`). Follow the rules strictly: no comments in code, strict types, erasable TypeScript only, `.ts` import extensions, DRY, minimal code. `markdown-it`, `@types/markdown-it`, `cheerio` and `@apidevtools/swagger-parser` are already installed; do not add other packages and do not run `pnpm add` (the npm registry is unreachable from your sandbox).

## `src/pod.ts`

All Podman and git calls go through one helper using `node:child_process` `execFile` (never a shell) with a timeout and a bounded output buffer; it returns stdout and throws an error containing the command and the tail of stderr. Every Podman resource gets labels `bedbug.run=<runId>` and `bedbug.target=<target>`; names are `bedbug-<target>-<runId>` (runIds are short lowercase ids).

- `checkPodman()`: reads `podman info --format json`; throws if `host.security.rootless` is false or `process.getuid?.()` is 0, or if cgroups are not v2. Returns a short capability summary for the run log.
- `checkout(target, root = "pods")`: clones `target.git` into `pods/<name>/repo` if absent, else `git fetch`; then `git checkout --detach origin/<branch>`. Returns the repo path. Generated container files go in `pods/<name>/generated/`, never inside the repo.
- `buildImage(plan, workspace, runId, timeoutMs)`: `podman build` with `-f`, labels, tag `bedbug-<target>:<runId>`, and the context; never passes secrets or build args from the environment. If the context has no `.dockerignore`/`.containerignore`, pass `--ignorefile` pointing to a generated one in `pods/<name>/generated/` that excludes `.env*`, `*.pem`, `*.key`, `.git`.
- `startPod(plan, limits, runId, allowEgress)`: `podman network create` (`--internal` unless `allowEgress`), `podman pod create --network <net> -p 127.0.0.1::<plan.port>`, then `podman run -d --pod <pod> --read-only --tmpfs /tmp:rw,size=64m --cap-drop=all --security-opt no-new-privileges --cpus <cpus> --memory <memory> --pids-limit <pids>` with `--env` only from `plan.env`, and no volume mounts at all (the code is baked into the image). Read the host port with `podman pod inspect <pod> --format '{{(index (index .InfraConfig.PortBindings "<port>/tcp") 0).HostPort}}'`. Returns `{ pod, container, network, baseUrl }` with `baseUrl = http://127.0.0.1:<hostPort>`. These exact flags were verified on this machine: rootless netavark + pasta, internal network, port published on 127.0.0.1, egress blocked.
- `waitHealthy(baseUrl, healthPath, timeoutMs)`: polls with `fetch` until any response with status < 500, or throws on timeout.
- `podLogs(container, lines = 80)`: `podman logs --tail`.
- `cleanup(runId)`: for resources labelled `bedbug.run=<runId>`: `podman pod stop -t 5` first, then `podman pod rm -f`, then networks and images by label. Stopping before removing is required: on this machine `pod rm -f` on a running pod fails with "rootless netns: kill network process: permission denied". Cleanup never throws; it returns errors for the run log.

## `src/fetch.ts` (restricted egress client for documentation links)

`safeFetch(url, { method, timeoutMs })`: only `http:`/`https:`; resolve the host with `dns.promises.lookup(host, { all: true })` and refuse if any address is loopback, private (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10), unique-local (fc00::/7), unspecified, CGNAT (100.64/10), the metadata address 169.254.169.254, or an IPv4-mapped IPv6 form of those; follow redirects manually (`redirect: "manual"`, at most 5) re-checking every hop. Returns `{ status, finalUrl }` or a typed refusal/failure reason. Export the address check as a pure function and unit-test it.

## `src/prober.ts`

1. `inventoryDocs(workspace, runId, target, openapiPath?)` → `DocsInventory`. Sources: `README*.md` at the root, `docs/**/*.md`, and `*.html` outside `node_modules`, `.git`, `dist`, `build`, `vendor` (cap at 200 files). Use `markdown-it` tokens (line numbers from `token.map`) for links and fenced code blocks, and `cheerio` for `a[href]` in HTML. Classify links as `local`, `anchor` (`#x` or `file.md#x`) or `external`. Extract `curl` examples from code blocks: method (`-X`/`--request`, default GET, POST when `-d`/`--data` is present), URL, body. Keep only examples whose host is `localhost`, `127.0.0.1`, `0.0.0.0` or a `$BASE`/`${...}` placeholder, store the path only, and skip `DELETE` (destructive). Static checks, each a `Finding` with `category: "docs"`, evidence and `location` `file:line`:
   - local link target missing → `confirmed`; a path escaping the workspace → `blocked`;
   - anchor missing in the target Markdown file, using GitHub-style heading slugs → `confirmed`;
   - external links via `safeFetch` (HEAD, falling back to GET on 405/501), deduped by URL with a small concurrency limit: 404/410 → `confirmed`; refused address → `blocked`; other errors, timeouts and other 4xx/5xx → `unverified`; success → `passed`.
2. `probeApi({ runId, target, baseUrl, workspace, inventory, logs })` → `Findings`:
   - If an OpenAPI file exists (config path or inventory), dereference it with swagger-parser. Probe every GET (read-only) operation first, then POST/PUT/PATCH with a sample body built from the request schema (use `example`, `default`, first `enum`, else a type-based sample); never DELETE. Fill path params the same way. Timeout each request (10 s).
   - Status >= 500 → `confirmed` api finding, severity `high`, with response excerpt and `podLogs` tail as evidence. Timeout → `confirmed`, severity `medium`. An operation with a `security` requirement that returns 2xx without credentials → `confirmed` "auth bypass", severity `critical`. Any other status not listed in the operation's responses → `unverified`. Documented status → `passed`.
   - Each docs example: path not matching any OpenAPI path template → `confirmed` docs finding "example uses an undocumented route"; live 404/405 → `confirmed` docs finding; live >= 500 → `confirmed` api finding.
   - Include the inventory's static checks in the returned findings.
   - Keys come from `findingKey(target, category, location, signature)` with a signature that ignores volatile values (ports, timestamps), so the same bug gets the same key every night. Every non-passed finding gets `reproduction` as `curl -i -X <METHOD> "$BASE_URL<path>"` (plus `-H 'content-type: application/json' -d '<body>'` when there is a body) or the `file:line` for docs findings.
   - `baseUrl` must be a `127.0.0.1` URL; refuse anything else.
3. Validate both outputs with `parse` before returning.

## Tests (`src/*.test.ts`, `node:test`)

- `fetch.test.ts`: the address check over IPv4/IPv6 private, public and mapped cases; redirect to a private address refused (use a local `node:http` server on 127.0.0.1 only through the pure redirect-check function, since `safeFetch` refuses loopback by design).
- `prober.test.ts`: a fixture workspace in a temp dir with a README (good and missing local links, a broken anchor, a curl example, a DELETE example that must be skipped), an OpenAPI file, and a tiny `node:http` API on 127.0.0.1 with a route that returns 500, one that requires auth but returns 200, and one that is fine; assert statuses, severities and that keys are stable across two runs. Stub external link checks so tests never touch the network.
- `pod.test.ts`: pure parts only (argument building, label filters). Real Podman tests go in the same file behind `process.env.BEDBUG_PODMAN_TESTS === "1"` and are skipped otherwise; I will run them outside your sandbox.

## Docs

Update `docs/DESIGN.md`: add `fetch.ts` to the layout, and in Isolation replace "Mount the checkout read-only; keep generated files in a separate path" with "No volume mounts: the code is baked into the image; generated container files live in `pods/<repo>/generated/`", and add "Stop pods before removing them". Keep PIPELINE.md consistent if anything you build differs from it.

## Done when

`pnpm typecheck` and `pnpm test` pass. Print a short summary with the test count and anything you could not verify.
