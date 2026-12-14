import { isIP } from "node:net";

function normalizedIp(value: string): string | null {
  if (!isIP(value) || value.includes("%")) return null;
  if (value.toLowerCase().startsWith("::ffff:") && isIP(value.slice(7)) === 4) return value.slice(7);
  if (isIP(value) === 6) {
    try { return new URL(`http://[${value}]/`).hostname.slice(1, -1); }
    catch { return null; }
  }
  return value;
}

/** Exact peer addresses only. A broad CIDR or a client-provided header is not trust. */
export function trustedProxyIps(value = ""): ReadonlySet<string> {
  if (!value.trim()) return new Set();
  const addresses = value.split(",").map(item => normalizedIp(item.trim()));
  if (addresses.length > 32 || addresses.some(address => address === null)) throw new Error("TRUSTED_PROXY_IPS must contain at most 32 comma-separated IP addresses.");
  return new Set(addresses as string[]);
}

export function requestSourceIp(remoteAddress: string | undefined, forwardedFor: string | string[] | undefined, trusted: ReadonlySet<string>): string {
  const peer = normalizedIp(remoteAddress ?? "") ?? "unknown";
  if (!trusted.has(peer)) return peer;
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
  if (!header || header.length > 1024) return peer;
  const addresses = header.split(",").map(value => normalizedIp(value.trim()));
  if (addresses.length > 16 || addresses.some(address => address === null)) return peer;
  // Walk from the verified socket towards the client, stopping at the first
  // untrusted hop. Forged left-most entries cannot jump an untrusted proxy.
  let source = peer;
  for (let i = addresses.length - 1; i >= 0 && trusted.has(source); i--) source = addresses[i]!;
  return source;
}
