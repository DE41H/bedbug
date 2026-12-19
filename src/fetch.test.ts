import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { isBlockedAddress, safeFetch } from "./fetch.ts";

test("isBlockedAddress refuses private, local and mapped addresses", () => {
  const blocked = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "169.254.1.1",
    "100.64.0.1",
    "0.0.0.0",
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
    "not-an-ip",
  ];
  const allowed = ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8"];
  for (const address of blocked) assert.equal(isBlockedAddress(address), true, address);
  for (const address of allowed) assert.equal(isBlockedAddress(address), false, address);
});

test("safeFetch re-checks every redirect hop", async (t) => {
  const server = createServer((request, response) => {
    const location = { "/private": "http://10.0.0.1/", "/hop": "/ok", "/loop": "/loop" }[request.url ?? ""];
    response.writeHead(location ? 302 : 200, location ? { location } : {}).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const options = { method: "GET", timeoutMs: 2000 } as const;
  const loopbackOnly = (address: string): boolean => address === "127.0.0.1";

  assert.deepEqual(await safeFetch(`${base}/hop`, options, loopbackOnly), { ok: true, status: 200, finalUrl: `${base}/ok` });
  const redirected = await safeFetch(`${base}/private`, options, loopbackOnly);
  assert.equal(redirected.ok, false);
  assert.equal(!redirected.ok && redirected.reason, "refused");
  assert.equal(redirected.finalUrl, "http://10.0.0.1/");
  const looped = await safeFetch(`${base}/loop`, options, loopbackOnly);
  assert.equal(!looped.ok && looped.reason, "failed");
  const direct = await safeFetch(`${base}/hop`, options);
  assert.equal(!direct.ok && direct.reason, "refused");
  const scheme = await safeFetch("file:///etc/passwd", options);
  assert.equal(!scheme.ok && scheme.reason, "refused");
});
