import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const lockPath = join("db", "run.lock");

const errorCode = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function readBootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

function readLock(): string | undefined {
  try {
    return readFileSync(lockPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function livePid(content: string | undefined, bootId: string): number | undefined {
  if (content === undefined) return undefined;
  const [pidText = "", lockBootId = ""] = content.trim().split(" ");
  const pid = Number(pidText);
  return lockBootId === bootId && Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : undefined;
}

export const runningPid = (): number | undefined => livePid(readLock(), readBootId());

export function lockTakenAt(): Date | undefined {
  try {
    return statSync(lockPath).mtime;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export function acquireLock(): boolean {
  mkdirSync("db", { recursive: true });
  const bootId = readBootId();
  const tempPath = `${lockPath}.${process.pid}`;
  writeFileSync(tempPath, `${process.pid} ${bootId}`);
  try {
    for (;;) {
      try {
        linkSync(tempPath, lockPath);
        return true;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      const content = readLock();
      if (content === undefined) continue;
      const pid = livePid(content, bootId);
      if (pid !== undefined) {
        console.error(`another bb run is already running (pid ${pid})`);
        return false;
      }
      rmSync(lockPath, { force: true });
    }
  } finally {
    rmSync(tempPath, { force: true });
  }
}

export function releaseLock(): void {
  rmSync(lockPath, { force: true });
}
