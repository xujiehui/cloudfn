import assert from "node:assert/strict";
import { test } from "node:test";
import { IngressGuard } from "../lib/ingress";
import { handleHostedAdmission, holdResponsePermit } from "../lib/hosted-admission";

const encoder = new TextEncoder();
const request = (body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) => new Request("https://cloudfn.test/api/functions", { method: "POST", body, headers, duplex: "half" } as RequestInit);

test("hosted ingress rejects before any identity/database callback and releases after response consumption", async () => {
  const guard = new IngressGuard({ httpInflightLimit: 1 });
  let calls = 0;
  const options = { guard, sourceKey: "dispatch", requestId: "trusted-request", handle: async () => { calls++; return Response.json({ ok: true }); } };
  const first = await handleHostedAdmission(new Request("https://cloudfn.test/api/functions"), options);
  assert.equal(guard.snapshot().inflight.http, 1);
  const second = await handleHostedAdmission(new Request("https://cloudfn.test/api/functions"), options);
  assert.equal(second.status, 503);
  assert.equal((await second.json() as { executionState: string }).executionState, "not_started");
  assert.equal(calls, 1);
  await first.json();
  assert.equal(guard.snapshot().inflight.http, 0);
});

test("hosted admission limits actual chunked bytes and body idle time before authentication", async () => {
  const guard = new IngressGuard();
  let calls = 0;
  const options = { guard, sourceKey: "dispatch", requestId: "test", bodyBytes: 4, bodyIdleMs: 15, bodyTotalMs: 40,
    handle: async () => { calls++; return Response.json({ ok: true }); } };
  let cancelled = 0;
  const oversized = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode("12345")); }, cancel() { cancelled++; } });
  const large = await handleHostedAdmission(request(oversized), options);
  assert.equal(large.status, 413); assert.equal(cancelled, 1); assert.equal(calls, 0);
  const slow = new ReadableStream<Uint8Array>({ cancel() { cancelled++; } });
  const timeout = await handleHostedAdmission(request(slow), options);
  assert.equal(timeout.status, 408); assert.equal(cancelled, 2); assert.equal(calls, 0);
  assert.equal(guard.snapshot().inflight.http, 0);
});

test("bounded hosted body preserves URL, headers, method and abort signal", async () => {
  const guard = new IngressGuard();
  const input = new Request("https://cloudfn.test/api/functions?x=1", { method: "POST", body: '{"hello":"世界"}', headers: { "content-type": "application/json", "x-test": "retained" } });
  const response = await handleHostedAdmission(input, { guard, sourceKey: "dispatch", requestId: "test", handle: async bounded => {
    assert.equal(bounded.url, input.url); assert.equal(bounded.method, "POST");
    assert.equal(bounded.headers.get("x-test"), "retained");
    assert.deepEqual(await bounded.json(), { hello: "世界" });
    assert.equal(bounded.signal.aborted, false);
    return Response.json({ ok: true });
  } });
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(guard.snapshot().inflight.http, 0);
});

test("response cancellation keeps transfer capacity until the underlying stream cancels", async () => {
  const guard = new IngressGuard({ fileTransferConcurrency: 1 });
  const permit = guard.enter("file", "dispatch");
  assert.equal(permit.ok, true); if (!permit.ok) return;
  let finishCancel!: () => void;
  const cancellation = new Promise<void>(resolve => { finishCancel = resolve; });
  const source = new ReadableStream<Uint8Array>({ cancel() { return cancellation; } });
  const controller = new AbortController();
  const response = holdResponsePermit(new Response(source), permit.release, controller.signal);
  const pending = response.body!.cancel("client disconnected");
  await Promise.resolve();
  assert.equal(guard.snapshot().inflight.file, 1);
  const next = guard.enter("file", "dispatch");
  assert.equal(next.ok, false);
  finishCancel(); await pending;
  assert.equal(guard.snapshot().inflight.file, 0);
  controller.abort();
  assert.equal(guard.snapshot().completed, 1, "each permit returns exactly once");
});

test("hosted streaming budget cancels a stalled response at its deadline", async () => {
  let cancelled = 0; let released = 0;
  const response = holdResponsePermit(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled++; } })), () => { released++; }, new AbortController().signal, 15);
  await assert.rejects(response.text(), /RESPONSE_CANCELLED/);
  await Promise.resolve();
  assert.equal(cancelled, 1); assert.equal(released, 1);
});
