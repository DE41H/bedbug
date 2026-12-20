# TODO

## Runtime and distribution

- Support Docker alongside Podman while preserving rootless execution, resource limits, network isolation, and safe cleanup.
- Provide an optional managed daemon or OS service for scheduled runs, status, logs, and restart recovery while retaining one-shot operation.
- Refine the CLI around clear run, report, UI, and service commands, and expose the command as `bb`.
- Publish `@de41h/bedbug` to npm and document the release process after confirming registry scope ownership and credentials.

## Web UI

- Expand the local web UI into a complete information and control panel for starting, monitoring, resuming, and stopping runs and accessing reports without the CLI.
- Keep the control panel bound to localhost by default and define access protections before exposing any run-control endpoints beyond the local machine.

## Workflow coverage

- Validate requested report dates and return a clear error when no run or report exists for that night.
- Verify the full nightly workflow against a configured target, including container startup, Tirion PR creation, SonarQube gating, Discord delivery, and crash recovery.

## Model providers

- Support OpenAI and Gemini API keys alongside Anthropic: Omega's `createProviderFromModel` already routes `openai:` and `gemini:` model strings and reads `OPENAI_API_KEY` and `GEMINI_API_KEY`, so add those keys to `config/.env.example`, document the model strings, and verify structured output for `containerize` and `triage` on each provider.
