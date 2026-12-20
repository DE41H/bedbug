# Task: add one TODO point

Do not commit. Change only `docs/TODO.md`.

Add a new section `## Model providers` after `## Workflow coverage` with this single bullet:

- Support OpenAI and Gemini API keys alongside Anthropic: Omega's `createProviderFromModel` already routes `openai:` and `gemini:` model strings and reads `OPENAI_API_KEY` and `GEMINI_API_KEY`, so add those keys to `config/.env.example`, document the model strings, and verify structured output for `containerize` and `triage` on each provider.
