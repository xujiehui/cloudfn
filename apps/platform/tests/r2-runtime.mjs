import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { realpathSync } from "node:fs";

// Use the pinned Wrangler runtime, not a mock of R2's conditional streaming API.
const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(realpathSync(resolve(project, "node_modules/wrangler/package.json")));
const { Miniflare } = require("miniflare");
const { build } = require("esbuild");
const built = await build({
  stdin: { contents: `import { R2FileStore } from ${JSON.stringify(resolve(project, "lib/r2-file-store.ts"))};
    export default { async fetch(request, env) {
      const store = new R2FileStore(env.FILES);
      const url = new URL(request.url), key = url.searchParams.get('key') ?? 'objects/test';
      try {
        if (url.pathname === '/put') return Response.json(await store.putNew(key, request.body, { size: Number(url.searchParams.get('size')), contentType: 'application/octet-stream', signal: request.signal }));
        if (url.pathname === '/seal') return Response.json(await store.seal(key));
        if (url.pathname === '/head') return Response.json(await store.head(key));
        if (url.pathname === '/delete') { await store.delete(key); return Response.json({deleted:true}); }
        if (url.pathname === '/get') { const object = await store.get(key); return object ? new Response(object.body) : new Response(null,{status:404}); }
        return new Response(null,{status:404});
      } catch (error) { return Response.json({ code: error.code ?? 'TEST_RUNTIME_ERROR', message: error.message },{status: error.status ?? 500}); }
    } };`, loader: "ts", resolveDir: project },
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", logLevel: "silent",
});
const runtime = new Miniflare({ script: built.outputFiles[0].text, modules: true, compatibilityDate: "2026-05-15", r2Buckets: ["FILES"] });
const call = (path, options) => runtime.dispatchFetch("http://file-runtime.test" + path, options);
const digest = value => createHash("sha256").update(value).digest("hex");
try {
  const bytes = randomBytes(512 * 1024 + 11);
  let result = await call(`/put?key=objects/normal&size=${bytes.length}`, { method: "PUT", body: bytes });
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal((await result.json()).size, bytes.length);
  result = await call("/get?key=objects/normal");
  assert.equal(digest(Buffer.from(await result.arrayBuffer())), digest(bytes));
  result = await call("/put?key=objects/normal&size=3", { method: "PUT", body: "new" });
  assert.equal(result.status, 409, await result.text());
  const existing = await (await call("/seal?key=objects/normal", { method: "POST" })).json();
  assert.equal(existing.size, bytes.length);
  assert.equal(existing.sealed, undefined);

  const guard = await (await call("/seal?key=objects/canceled", { method: "POST" })).json();
  assert.equal(guard.sealed, true);
  assert.equal(guard.size, 0);
  assert.equal((await call("/get?key=objects/canceled")).status, 404);
  result = await call("/put?key=objects/canceled&size=4", { method: "PUT", body: "late" });
  assert.equal(result.status, 409, await result.text());
  assert.equal((await (await call("/head?key=objects/canceled")).json()).sealed, true);

  let finish;
  const delayedBody = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array([1]));
    finish = () => { controller.enqueue(new Uint8Array([2])); controller.close(); };
  } });
  const delayed = call("/put?key=objects/delayed&size=2", { method: "PUT", body: delayedBody, duplex: "half" });
  const sealed = await (await call("/seal?key=objects/delayed", { method: "POST" })).json();
  assert.equal(sealed.sealed, true);
  finish();
  const delayedResult = await delayed;
  assert.equal(delayedResult.status, 409, await delayedResult.text());

  for (const [key, size, body] of [["short", 5, "ab"], ["long", 2, "abc"]]) {
    result = await call(`/put?key=objects/${key}&size=${size}`, { method: "PUT", body });
    assert.ok(result.status >= 400, await result.text());
    assert.equal(await (await call(`/head?key=objects/${key}`)).json(), null);
  }
  await call("/delete?key=objects/normal", { method: "DELETE" });
  assert.equal(await (await call("/head?key=objects/normal")).json(), null);
  console.log("Actual R2 runtime passed: known-length streaming, 512KiB exact-byte readback, conditional create, short/long-body rejection, persistent write fence, and delayed write losing to cancellation.");
} finally { await runtime.dispose(); }
