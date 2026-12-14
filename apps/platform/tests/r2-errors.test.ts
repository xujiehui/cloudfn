import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { R2FileStore } from "../lib/r2-file-store";
import { FileError } from "../lib/file-types";

// These tests control provider/stream failure ordering using real Web Streams.
// Fixed-length accounting and conditional writes are covered by r2-runtime.mjs
// against the actual workerd R2 binding.
function installStream(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "FixedLengthStream");
  Object.defineProperty(globalThis, "FixedLengthStream", {
    configurable: true,
    value: class extends TransformStream<Uint8Array, Uint8Array> { constructor(_size: number) { super(); } },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "FixedLengthStream", original);
    else Reflect.deleteProperty(globalThis, "FixedLengthStream");
  });
}

test("R2 preserves definite source validation failures when the provider reports a generic error after accepting bytes", async t => {
  installStream(t);
  for (const code of ["FILE_SIZE_MISMATCH", "FILE_TYPE_MISMATCH", "FILE_INVALID_REQUEST"]) {
    await t.test(code, async () => {
      const invalid = new FileError(400, code, "invalid source");
      const provider = new Error("provider response lost after commit");
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        source = controller;
        controller.enqueue(new Uint8Array(16));
      } });
      let committed = false;
      const bucket = { async put(_key: string, input: ReadableStream<Uint8Array>) {
        const reader = input.getReader();
        try {
          assert.equal((await reader.read()).value!.byteLength, 16);
          committed = true;
          source.error(invalid);
          throw provider;
        } finally { reader.releaseLock(); }
      } } as unknown as R2Bucket;
      await assert.rejects(new R2FileStore(bucket).putNew("objects/test", body, { size: 16, contentType: "application/octet-stream" }), error => error === invalid);
      assert.equal(committed, true);
    });
  }
});

test("R2 preserves an ordinary provider error and cancels its source", async t => {
  installStream(t);
  const provider = new Error("provider unavailable");
  let canceled: unknown;
  const body = new ReadableStream<Uint8Array>({ cancel(reason) { canceled = reason; } });
  const bucket = { async put() { throw provider; } } as unknown as R2Bucket;
  await assert.rejects(new R2FileStore(bucket).putNew("objects/test", body, { size: 1, contentType: "application/octet-stream" }), error => error === provider);
  assert.equal(canceled, provider);
});

test("R2 does not wait indefinitely for an uncooperative source cancellation", { timeout: 3000 }, async t => {
  installStream(t);
  const provider = new Error("provider unavailable");
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({ cancel() {
    canceled = true;
    return new Promise<void>(() => {});
  } });
  const bucket = { async put() { throw provider; } } as unknown as R2Bucket;
  await assert.rejects(new R2FileStore(bucket).putNew("objects/test", body, { size: 1, contentType: "application/octet-stream" }), error => error === provider);
  assert.equal(canceled, true);
});
