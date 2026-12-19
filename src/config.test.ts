import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, loadSecrets } from "./config.ts";
import { tempDir } from "./testing.ts";

const example = readFileSync("config/bedbug.example.yaml", "utf8");

function writeConfig(contents: string): string {
  const path = join(tempDir(), "bedbug.yaml");
  writeFileSync(path, contents);
  return path;
}

test("loads the example config", () => {
  const config = loadConfig("config/bedbug.example.yaml");
  assert.equal(config.limits.targetMinutes, 60);
  assert.deepEqual(config.targets[0]?.docsPages, ["/docs"]);
});

test("fills fix limits with defaults and keeps an optional sonarProject", () => {
  const minimal = example.replace(/  (maxFixes|tirionMinutes|gateMinutes): \d+\n/g, "").replace(/    sonarProject: .*\n/, "");
  const config = loadConfig(writeConfig(minimal));
  assert.deepEqual(
    [config.limits.maxFixes, config.limits.tirionMinutes, config.limits.gateMinutes, config.targets[0]?.sonarProject],
    [3, 20, 20, undefined],
  );
  assert.equal(loadConfig("config/bedbug.example.yaml").targets[0]?.sonarProject, "your-org_example-api");
});

test("rejects a zero fix limit", () => {
  assert.throws(() => loadConfig(writeConfig(example.replace("maxFixes: 3", "maxFixes: 0"))), /Invalid Config/);
});

test("rejects duplicate target names", () => {
  const duplicate = `${example}  - name: example-api\n    git: https://github.com/your-org/other.git\n    branch: main\n`;
  assert.throws(() => loadConfig(writeConfig(duplicate)), /unique/);
});

test("rejects target names that are not safe directory names", () => {
  assert.throws(() => loadConfig(writeConfig(example.replace("name: example-api", "name: ../Api"))), /Invalid Config/);
});

test("rejects unknown keys", () => {
  assert.throws(() => loadConfig(writeConfig(`${example}extra: true\n`)), /Invalid Config/);
});

test("loadSecrets reads the env file and skips empty values", () => {
  const path = join(tempDir(), ".env");
  writeFileSync(path, "GITHUB_TOKEN=gh-test\nSONAR_TOKEN=\n");
  delete process.env.DISCORD_WEBHOOK_URL;
  assert.deepEqual(loadSecrets(path), { githubToken: "gh-test" });
  assert.deepEqual(loadSecrets(join(tempDir(), "missing.env")), { githubToken: "gh-test" });
});
