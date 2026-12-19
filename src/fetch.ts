import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export type FetchResult =
  | { ok: true; status: number; finalUrl: string }
  | { ok: false; reason: "refused" | "failed" | "timeout"; detail: string; finalUrl: string };

export type SafeFetchOptions = { method: "GET" | "HEAD"; timeoutMs: number };

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

const isPublic = (address: string): boolean => !isBlockedAddress(address);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 5;

async function refusal(url: URL, isAllowed: (address: string) => boolean): Promise<string | undefined> {
  if (url.protocol !== "http:" && url.protocol !== "https:") return `scheme ${url.protocol} not allowed`;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((entry) => entry.address);
  const denied = addresses.find((address) => !isAllowed(address));
  if (denied !== undefined) return `${host} resolves to disallowed address ${denied}`;
  if (addresses.length === 0) return `${host} did not resolve`;
  return undefined;
}

export async function safeFetch(
  input: string,
  { method, timeoutMs }: SafeFetchOptions,
  isAllowed: (address: string) => boolean = isPublic,
): Promise<FetchResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "failed", detail: "invalid URL", finalUrl: input };
  }
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const refused = await refusal(url, isAllowed);
      if (refused) return { ok: false, reason: "refused", detail: refused, finalUrl: url.href };
      const response = await fetch(url, { method, redirect: "manual", signal });
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!redirectStatuses.has(response.status) || location === null) {
        return { ok: true, status: response.status, finalUrl: url.href };
      }
      url = new URL(location, url);
    }
    return { ok: false, reason: "failed", detail: `more than ${maxRedirects} redirects`, finalUrl: url.href };
  } catch (error) {
    const timedOut = signal.aborted;
    return {
      ok: false,
      reason: timedOut ? "timeout" : "failed",
      detail: timedOut ? `timed out after ${timeoutMs} ms` : error instanceof Error ? error.message : String(error),
      finalUrl: url.href,
    };
  }
}
