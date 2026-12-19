import { lookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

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

type Hop = { status: number; location: string | undefined };

class RefusedError extends Error {}

function refusal(url: URL, isAllowed: (address: string) => boolean): string | undefined {
  if (url.protocol !== "http:" && url.protocol !== "https:") return `scheme ${url.protocol} not allowed`;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isAllowed(host)) return `${host} resolves to disallowed address ${host}`;
  return undefined;
}

const checkedLookup =
  (isAllowed: (address: string) => boolean): LookupFunction =>
  (hostname, options, callback) => {
    lookup(hostname, { all: true }, (error, addresses) => {
      if (error) return callback(error, "");
      const denied = addresses.find((entry) => !isAllowed(entry.address));
      const first = addresses[0];
      if (denied) return callback(new RefusedError(`${hostname} resolves to disallowed address ${denied.address}`), "");
      if (!first) return callback(new RefusedError(`${hostname} did not resolve`), "");
      if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };

function requestHop(url: URL, method: SafeFetchOptions["method"], signal: AbortSignal, checked: LookupFunction): Promise<Hop> {
  return new Promise((done, fail) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(url, { method, signal, lookup: checked, headers: { "user-agent": "bedbug", accept: "*/*" } }, (response) => {
      response.destroy();
      done({ status: response.statusCode ?? 0, location: response.headers.location });
    });
    request.on("error", fail);
    request.end();
  });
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
  const checked = checkedLookup(isAllowed);
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const refused = refusal(url, isAllowed);
      if (refused) return { ok: false, reason: "refused", detail: refused, finalUrl: url.href };
      const { status, location } = await requestHop(url, method, signal, checked);
      if (!redirectStatuses.has(status) || location === undefined) return { ok: true, status, finalUrl: url.href };
      url = new URL(location, url);
    }
    return { ok: false, reason: "failed", detail: `more than ${maxRedirects} redirects`, finalUrl: url.href };
  } catch (error) {
    if (error instanceof RefusedError) return { ok: false, reason: "refused", detail: error.message, finalUrl: url.href };
    const timedOut = signal.aborted;
    return {
      ok: false,
      reason: timedOut ? "timeout" : "failed",
      detail: timedOut ? `timed out after ${timeoutMs} ms` : error instanceof Error ? error.message : String(error),
      finalUrl: url.href,
    };
  }
}
