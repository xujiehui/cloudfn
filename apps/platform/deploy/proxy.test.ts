import assert from "node:assert/strict";
import test from "node:test";
import { requestSourceIp, trustedProxyIps } from "./proxy";

test("forwarded IP is ignored until the exact socket peer is trusted", () => {
  assert.equal(requestSourceIp("203.0.113.8", "198.51.100.7", trustedProxyIps()), "203.0.113.8");
  assert.equal(requestSourceIp("203.0.113.8", "198.51.100.7", trustedProxyIps("127.0.0.1")), "203.0.113.8");
  assert.equal(requestSourceIp("::ffff:127.0.0.1", "198.51.100.7", trustedProxyIps("127.0.0.1")), "198.51.100.7");
});

test("trusted proxy chain is traversed from the socket and stops before forged leftmost sources", () => {
  const trusted = trustedProxyIps("127.0.0.1,10.0.0.4");
  assert.equal(requestSourceIp("127.0.0.1", "192.0.2.99, 198.51.100.7, 10.0.0.4", trusted), "198.51.100.7");
  assert.equal(requestSourceIp("127.0.0.1", "192.0.2.99, 10.0.0.5", trusted), "10.0.0.5");
});

test("malformed, oversized or excessively long proxy chains fall back to the verified socket", () => {
  const trusted = trustedProxyIps("127.0.0.1");
  for (const header of ["attacker", "198.51.100.7:8080", "198.51.100.7, unknown", "fe80::1%eth0", "x".repeat(1025), Array(17).fill("192.0.2.1").join(",")]) assert.equal(requestSourceIp("127.0.0.1", header, trusted), "127.0.0.1");
  assert.equal(requestSourceIp(undefined, "198.51.100.7", trusted), "unknown");
});

test("IPv6 trust compares normalized exact addresses; unsafe configuration fails startup", () => {
  assert.equal(requestSourceIp("0:0:0:0:0:0:0:1", "2001:0db8:0:0:0:0:0:7", trustedProxyIps("::1")), "2001:db8::7");
  assert.throws(() => trustedProxyIps("0.0.0.0/0"), /TRUSTED_PROXY_IPS/);
  assert.throws(() => trustedProxyIps("127.0.0.1,"), /TRUSTED_PROXY_IPS/);
  assert.throws(() => trustedProxyIps(Array(33).fill("127.0.0.1").join(",")), /TRUSTED_PROXY_IPS/);
});
