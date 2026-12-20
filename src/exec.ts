import { execFile } from "node:child_process";

export type Output = { stdout: string; stderr: string };

export class CommandError extends Error {
  readonly stdout: string;
  readonly timedOut: boolean;
  constructor(message: string, stdout: string, timedOut: boolean) {
    super(message);
    this.stdout = stdout;
    this.timedOut = timedOut;
  }
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function execute(command: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Output> {
  return new Promise((done, fail) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", ...(env ? { env } : {}), ...(signal ? { signal } : {}) },
      (error, stdout, stderr) => {
        if (error) {
          const message = `${command} ${args.join(" ")} failed: ${(stderr.trim() || error.message).slice(-2000)}`;
          fail(new CommandError(message, stdout, error.killed === true));
        } else done({ stdout, stderr });
      },
    );
  });
}
