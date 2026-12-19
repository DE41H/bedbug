import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type RunLog = { write(event: string, data?: Record<string, unknown>): void };

export function createRunLog(runId: string, night: string, dir = "runs"): RunLog {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${night}-${runId}.jsonl`);
  return {
    write(event, data = {}) {
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), runId, event, ...data })}\n`);
    },
  };
}
