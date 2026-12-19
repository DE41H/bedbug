import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContainerPlan } from "./contracts.ts";
import {
  assertPodmanInfo,
  buildArgs,
  checkPodman,
  cleanup,
  cleanupSteps,
  generatedDir,
  labelArgs,
  podArgs,
  resourceName,
  runFilter,
} from "./pod.ts";

const plan: ContainerPlan = {
  schemaVersion: 1,
  runId: "plan",
  target: "demo",
  source: "generated",
  containerfile: "Containerfile",
  buildContext: ".",
  port: 3000,
  healthPath: "/health",
  env: { NODE_ENV: "production" },
  services: [],
  risks: [],
};
const limits = { cpus: 2, memory: "2g", pids: 512, targetMinutes: 60, maxFixes: 3, tirionMinutes: 20, gateMinutes: 20 };

test("names, labels and filters are derived from target and run id", () => {
  assert.equal(resourceName("demo", "r1"), "bedbug-demo-r1");
  assert.throws(() => resourceName("demo", "R1; rm"), /Invalid/);
  assert.deepEqual(labelArgs("r1", "demo"), ["--label", "bedbug.run=r1", "--label", "bedbug.target=demo"]);
  assert.equal(runFilter("r1"), "label=bedbug.run=r1");
  assert.equal(generatedDir("/x/pods/demo/repo"), "/x/pods/demo/generated");
});

test("buildArgs tags, labels and adds the ignore file only when given", () => {
  assert.deepEqual(buildArgs(plan, "r1", "/w/Containerfile", "/w", "/g/.containerignore"), [
    "build",
    "-f",
    "/w/Containerfile",
    ...labelArgs("r1", "demo"),
    "-t",
    "bedbug-demo:r1",
    "--ignorefile",
    "/g/.containerignore",
    "/w",
  ]);
  assert.ok(!buildArgs(plan, "r1", "/w/Containerfile", "/w").includes("--ignorefile"));
});

test("podArgs isolates the container and publishes only on loopback", () => {
  const { pod, container, network, steps } = podArgs(plan, limits, "r1", false);
  assert.deepEqual([pod, container, network], ["bedbug-demo-r1", "bedbug-demo-r1-app", "bedbug-demo-r1"]);
  const [net, podCreate, run] = steps;
  assert.ok(net?.includes("--internal"));
  assert.ok(!podArgs(plan, limits, "r1", true).steps[0]?.includes("--internal"));
  assert.deepEqual(podCreate?.slice(podCreate.indexOf("-p"), podCreate.indexOf("-p") + 2), ["-p", "127.0.0.1::3000"]);
  for (const flag of ["--read-only", "--cap-drop=all", "no-new-privileges", "/tmp:rw,size=64m", "NODE_ENV=production", "bedbug-demo:r1"]) {
    assert.ok(run?.includes(flag), flag);
  }
  assert.ok(!run?.some((arg) => arg === "-v" || arg === "--volume" || arg === "--mount"));
  assert.throws(() => podArgs({ ...plan, env: { "BAD NAME": "x" } }, limits, "r1", false), /Invalid environment/);
});

test("cleanup stops pods before removing them", () => {
  assert.deepEqual(cleanupSteps[0]?.remove, [["pod", "stop", "-t", "5"], ["pod", "rm", "-f"]]);
});

test("assertPodmanInfo requires rootless cgroups v2", () => {
  const info = (rootless: boolean, cgroupVersion: string) => ({
    host: { cgroupVersion, networkBackend: "netavark", security: { rootless } },
    version: { Version: "5.4.0" },
  });
  assert.match(assertPodmanInfo(info(true, "v2"), 1000), /rootless, cgroups v2, netavark/);
  assert.throws(() => assertPodmanInfo(info(false, "v2"), 1000), /rootless/);
  assert.throws(() => assertPodmanInfo(info(true, "v2"), 0), /rootless/);
  assert.throws(() => assertPodmanInfo(info(true, "v1"), 1000), /cgroups v2/);
});

test("real podman", { skip: process.env.BEDBUG_PODMAN_TESTS !== "1" }, async () => {
  assert.match(await checkPodman(), /rootless/);
  assert.deepEqual(await cleanup("bedbugnone"), []);
});
