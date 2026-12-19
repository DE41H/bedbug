import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, ["dist/cli.js"], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
