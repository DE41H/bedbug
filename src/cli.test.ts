import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { defaultPort, parseCli, usage } from "./cli.ts";

test("commands and options parse", () => {
  assert.deepEqual(parseCli(["run"]), { command: "run" });
  assert.deepEqual(parseCli(["report"]), { command: "report", send: false });
  assert.deepEqual(parseCli(["report", "--night", "2026-12-19", "--send"]), { command: "report", night: "2026-12-19", send: true });
  assert.deepEqual(parseCli(["ui"]), { command: "ui", port: defaultPort });
  assert.deepEqual(parseCli(["ui", "--port", "5000"]), { command: "ui", port: 5000 });
});

test("bad input falls back to usage with an error", () => {
  assert.deepEqual(parseCli([]), { command: "help" });
  for (const argv of [["deploy"], ["report", "--night", "last-night"], ["ui", "--port", "http"], ["run", "--force"], ["run", "extra"]]) {
    const parsed = parseCli(argv);
    assert.equal(parsed.command, "help", argv.join(" "));
    assert.ok("error" in parsed && parsed.error, argv.join(" "));
  }
});

test("no arguments prints usage and exits 0", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.ts", import.meta.url))], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), usage);
  assert.match(usage, /run[\s\S]*report[\s\S]*ui/);
});
