import { spawnSync } from "node:child_process";

const result = spawnSync("tsc", ["--noEmit"], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
