# Triton CLI

Triton is the required CLI for Bedbug development. Developers and coding agents working on this project should use Triton during implementation.

Bedbug also uses Triton at runtime through Gamma:

- Gamma invokes the `triton` CLI headlessly for verified, deduplicated findings.
- Triton generates a patch and opens a pull request for the target repository.
- Gamma retries once after a missing configuration or timeout.
- If Triton remains unavailable or fails, Bedbug keeps the finding report-only and records the failure for the Morning Report.

Triton is the code-generation and pull-request tool; Omega coordinates Bedbug's agent workflow and durable runs. Only send Triton findings that Beta has verified and Gamma has triaged.
