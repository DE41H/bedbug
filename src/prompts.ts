import type { TriageDraftItem } from "./agents.ts";
import type { Finding } from "./contracts.ts";
import type { SonarIssue } from "./fixer.ts";
import type { Target } from "./pod.ts";

export const containerizeInstructions = (target: Target): string => `You prepare the API repository "${target.name}" to run in a rootless Podman container.
Inspect it with list_files and read_file; paths are relative to the repository root.
If it has a Containerfile or Dockerfile, reuse it: set source "existing" and containerfile to its path.
If it has only a compose file, read it: when the API service has build.context and dockerfile, set source "existing", containerfile to that dockerfile and buildContext to that context, both relative to the repository root.
Otherwise write a Containerfile with write_generated_file, set source "generated" and containerfile to the path it returns.
containerfile must never point at a compose file.
buildContext is the repository-relative build directory, usually ".".
Find the port the API listens on and a health path that answers GET without authentication.
env holds only non-secret settings the API needs to start; never put secrets, tokens or passwords in it.
List backing services such as databases in services, and anything that may stop the API from starting in risks.`;

export const triageInstructions = (target: Target): string => `You triage confirmed findings from automated checks of the API repository "${target.name}".
The input is a JSON list of findings. Return one item per distinct problem: the findingKey of a finding from the input,
a severity (low, medium, high or critical) and a one-sentence rootCause based only on its evidence.
When several findings share a root cause, return only the most representative one.`;

function details(finding: Finding, item: TriageDraftItem): string[] {
  const evidence = finding.evidence.map((entry) => {
    const request = entry.request ? ` (${entry.request.method} ${entry.request.url})` : "";
    const response = entry.response ? ` → ${entry.response.status}` : "";
    const location = entry.location ? ` at ${entry.location}` : "";
    return `- ${entry.kind}${location}${request}${response}: ${entry.summary}`;
  });
  const reproduction = finding.reproduction ? ["", "## Reproduction", "", "```sh", finding.reproduction, "```"] : [];
  return [
    `Severity: ${item.severity}`,
    `Root cause: ${item.rootCause}`,
    "",
    "## Evidence",
    "",
    ...(evidence.length ? evidence : ["- none recorded"]),
    ...reproduction,
  ];
}

const instructions = [
  "",
  "## Instructions",
  "",
  "- Make the smallest change that fixes this problem.",
  "- If the repository has tests, add or update a test that covers the fix.",
  "- Do not touch anything unrelated.",
  "- Do not commit; Bedbug commits and opens the pull request.",
];

export const fixPrompt = (finding: Finding, item: TriageDraftItem): string =>
  [`# Fix: ${finding.title}`, "", ...details(finding, item), ...instructions].join("\n");

export const gatePrompt = (finding: Finding, issues: SonarIssue[]): string =>
  [
    `# Fix SonarQube issues for: ${finding.title}`,
    "",
    "The SonarQube quality gate failed on this branch. Open issues:",
    "",
    ...(issues.length
      ? issues.map((issue) => `- ${issue.component}${issue.line ? `:${issue.line}` : ""} [${issue.rule}${issue.severity ? `, ${issue.severity}` : ""}] ${issue.message}`)
      : ["- SonarCloud listed no open issues; check coverage and duplication on the changed code."]),
    ...instructions,
  ].join("\n");

export const prBody = (finding: Finding, item: TriageDraftItem): string =>
  [
    ...details(finding, item),
    "",
    "---",
    "Bedbug opened this pull request as a draft. It marks it ready for review only after the SonarQube quality gate passes, and never merges it.",
  ].join("\n");
