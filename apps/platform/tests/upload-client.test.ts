import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { handler } from "../examples/function-upload.js";
import { templates } from "../lib/templates";

const metadata = { id: "file_one", status: "ready", name: "attachment.bin", size: 128 * 1024, contentType: "application/octet-stream", revision: "rev_one" };

test("upload template is identical to the standalone example", async () => {
  assert.equal(templates.upload.trim(), (await readFile(new URL("../examples/function-upload.js", import.meta.url), "utf8")).trim());
});
test("completeUpload creates a stable JSON reference and safely reuses it under a race", async () => {
  const records = new Map<string, unknown>(); let writes = 0;
  const context = {
    files: { getUpload: async () => ({ status: "ready", file: metadata }) },
    storage: {
      get: async (key: string) => records.get(key) ?? null,
      set: async (key: string, value: unknown, options: { ifRevision: unknown }) => {
        assert.equal(options.ifRevision, null);
        if (records.has(key)) throw Object.assign(new Error("Conflict"), { code: "STORAGE_CONFLICT" });
        writes++; records.set(key, { key, value, revision: "business_rev" });
      },
    },
  };
  const results = await Promise.all([handler({ method: "POST", body: { action: "completeUpload", uploadId: "upload_one" } }, context), handler({ method: "POST", body: { action: "completeUpload", uploadId: "upload_one" } }, context)]);
  assert.deepEqual(results.map((item) => item.statusCode).sort(), [200, 201]); assert.equal(writes, 1);
  const before = records.get("file:file_one");
  records.set("file:file_one", { key: "file:file_one", value: { kind: "another-business-record", fileId: "different" }, revision: "new" });
  const conflict = await handler({ method: "POST", body: { action: "completeUpload", uploadId: "upload_one" } }, context);
  assert.equal(conflict.statusCode, 409); assert.equal(conflict.body.error.code, "FILE_REFERENCE_CONFLICT"); assert.equal(writes, 1); assert.notEqual(records.get("file:file_one"), before);
});


test("published browser SDK matches the independent package", async () => {
  const installed = await readFile(new URL(import.meta.resolve("@cloudfn/upload-client")), "utf8");
  const browser = await readFile(new URL("../public/cloudfn-upload.js", import.meta.url), "utf8");
  assert.equal(browser, installed, "Run the workspace asset preparation before publishing the platform.");
});
