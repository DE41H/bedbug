import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { now } from "./contracts.ts";

export type RunLog = { write(event: string, data?: Record<string, unknown>): void };

export function createRunLog(runId: string, night: string): RunLog {
  mkdirSync("runs", { recursive: true });
  const file = join("runs", `${night}-${runId}.jsonl`);
  return {
    write(event, data = {}) {
      appendFileSync(file, `${JSON.stringify({ at: now(), runId, event, ...data })}\n`);
    },
  };
}
