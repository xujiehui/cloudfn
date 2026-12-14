import { test } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_BACKUP_FORMAT, RESTORE_MAP_FORMAT, INCOMPLETE_NAME, MANIFEST_NAME, backupApiPath, restoreJournalName, validateRestoreMap, restoreRequestId, revisionSnapshot, sha256, validateBackupManifest, validateBackupPath, verifyBackupDirectory, type BackupDirectory } from "../app/file-backup";
import { FILE_LIMITS } from "../lib/file-types";

const data = new TextEncoder().encode("a small private attachment\n");
async function fixture() {
  return { format: BROWSER_BACKUP_FORMAT, backupId: "backup_a", complete: true, createdAt: "2026-10-31T00:00:00.000Z",
    source: { functionId: "fn_a", functionName: "hello", environment: "test" }, count: 1, totalBytes: data.length, excludedPendingCount: 0,
    files: [{ oldFileId: "file_a", name: "附件.txt", contentType: "application/octet-stream", size: data.length, sha256: await sha256(data), path: "file_a.bin", revision: "rev_a", createdAt: "2026-10-31T00:00:00.000Z", updatedAt: "2026-10-31T00:00:00.000Z" }] };
}
function directory(entries: Record<string, string | Uint8Array<ArrayBuffer>>): BackupDirectory {
  return {
    name: "test-backup",
    async getFileHandle(name) {
      if (!(name in entries)) throw new DOMException("Missing", "NotFoundError");
      return { async getFile() { return new File([entries[name]], name); }, async createWritable() { throw new Error("Validation must never write"); } };
    },
    async getDirectoryHandle() { throw new Error("Validation must not traverse directories"); },
    async removeEntry() { throw new Error("Validation must not remove files"); },
    async *keys() { yield* Object.keys(entries); },
  };
}

test("browser backup preserves file metadata, validates a zero-byte attachment and totals", async () => {
  const value = await fixture();
  assert.deepEqual(validateBackupManifest(value).files[0], value.files[0]);
  value.files[0].size = 0; value.totalBytes = 0; value.files[0].sha256 = await sha256(new Uint8Array(0));
  assert.equal(validateBackupManifest(value).totalBytes, 0);
});
test("browser restore rejects manifest-only, offline, incomplete and duplicate-ID records", async () => {
  const value = await fixture();
  for (const format of ["cloudfn-files-manifest-v1", "cloudfn-files-backup-v1", "other"]) assert.throws(() => validateBackupManifest({ ...value, format }));
  assert.throws(() => validateBackupManifest({ ...value, complete: false }));
  assert.throws(() => validateBackupManifest({ ...value, files: [value.files[0], value.files[0]], count: 2, totalBytes: data.length * 2 }));
});
test("browser backup paths reject traversal, absolute paths, alternate names and separators", () => {
  assert.equal(validateBackupPath("file_a.bin", "file_a"), "file_a.bin");
  for (const path of ["../file_a.bin", "/file_a.bin", "a/file_a.bin", "a\\file_a.bin", "https://example.com/file_a.bin", "file_b.bin", "file_a.bin\0"]) assert.throws(() => validateBackupPath(path, "file_a"));
  assert.throws(() => validateBackupPath("../a.bin", "../a"));
});
test("browser backup rejects incorrect sizes, excessive total quota and malformed hashes", async () => {
  const value = await fixture();
  for (const totalBytes of [data.length + 1, -1, FILE_LIMITS.accountBytes + 1]) assert.throws(() => validateBackupManifest({ ...value, totalBytes }));
  for (const size of [-1, 1.5, FILE_LIMITS.fileBytes + 1]) assert.throws(() => validateBackupManifest({ ...value, files: [{ ...value.files[0], size }] }));
  assert.throws(() => validateBackupManifest({ ...value, files: [{ ...value.files[0], sha256: "not-a-hash" }] }));
  assert.throws(() => validateBackupManifest({ ...value, files: Array.from({ length: FILE_LIMITS.accountFiles + 1 }, (_, i) => ({ ...value.files[0], oldFileId: "file_" + i })) }));
});
test("restore request IDs are deterministic, file-specific and safely under the API length limit", async () => {
  const first = await restoreRequestId("b".repeat(128), "f".repeat(128));
  assert.equal(first, await restoreRequestId("b".repeat(128), "f".repeat(128)));
  assert.notEqual(first, await restoreRequestId("b".repeat(128), "other"));
  assert.match(first, /^[A-Za-z0-9_-]{1,128}$/);
  assert.ok((first + "_" + "a".repeat(32)).length <= 128);
});
test("backup snapshot comparison detects additions, deletion and revision changes without order dependence", () => {
  const items = [{ id: "file_a", revision: "one" }, { id: "file_b", revision: "two" }];
  assert.equal(revisionSnapshot(items), revisionSnapshot([...items].reverse()));
  assert.notEqual(revisionSnapshot(items), revisionSnapshot(items.slice(0, 1)));
  assert.notEqual(revisionSnapshot(items), revisionSnapshot([{ ...items[0], revision: "new" }, items[1]]));
});
test("browser backup directory verification reads every file and rejects the incomplete marker", async () => {
  const value = await fixture(); const files = { [MANIFEST_NAME]: JSON.stringify(value), "file_a.bin": data };
  assert.equal((await verifyBackupDirectory(directory(files), new AbortController().signal, () => {})).count, 1);
  await assert.rejects(verifyBackupDirectory(directory({ ...files, [INCOMPLETE_NAME]: "{}" }), new AbortController().signal, () => {}), /INCOMPLETE/);
});
test("browser restore detects missing, truncated and same-length corrupted bytes before upload", async () => {
  const value = await fixture(); const manifest = { [MANIFEST_NAME]: JSON.stringify(value) };
  await assert.rejects(verifyBackupDirectory(directory(manifest), new AbortController().signal, () => {}));
  await assert.rejects(verifyBackupDirectory(directory({ ...manifest, "file_a.bin": data.slice(1) }), new AbortController().signal, () => {}), /大小/);
  const altered = data.slice(); altered[0] ^= 1;
  await assert.rejects(verifyBackupDirectory(directory({ ...manifest, "file_a.bin": altered }), new AbortController().signal, () => {}), /SHA-256/);
});
test("browser restore validation respects cancellation before file content is used", async () => {
  const value = await fixture(); const controller = new AbortController(); controller.abort();
  await assert.rejects(verifyBackupDirectory(directory({ [MANIFEST_NAME]: JSON.stringify(value), "file_a.bin": data }), controller.signal, () => {}), { name: "AbortError" });
});

test("tenant backups retain provenance while legacy manifests remain readable", async () => {
  const value = await fixture();
  const source = { ...value.source, tenantId: "tenant_one", tenantName: "研发团队" };
  assert.deepEqual(validateBackupManifest({ ...value, source }).source, source);
  assert.equal(validateBackupManifest(value).source.tenantId, undefined);
  assert.throws(() => validateBackupManifest({ ...value, source: { ...source, tenantId: "../tenant_other" } }));
});
test("restore targets and resumable journal identifiers are isolated by tenant, environment and origin", async () => {
  const target = { tenantId: "tenant_one", tenantName: "团队一", functionId: "fn_same", functionName: "files", environment: "test" as const, origin: "https://cloudfn.example" };
  const first = await restoreJournalName(target);
  const request = await restoreRequestId("backup_a", "file_a", target);
  for (const changed of [{ ...target, tenantId: "tenant_other" }, { ...target, environment: "production" as const }, { ...target, origin: "https://different.example" }, { ...target, functionId: "fn_other" }]) {
    assert.notEqual(first, await restoreJournalName(changed));
    assert.notEqual(request, await restoreRequestId("backup_a", "file_a", changed));
  }
  assert.equal(first, await restoreJournalName({ ...target, tenantName: "重命名不改变空间身份" }));
  assert.equal(backupApiPath(target, "/export"), "/api/tenants/tenant_one/functions/fn_same/files/export?environment=test");
  assert.throws(() => backupApiPath({ ...target, tenantId: "" }, "/export"));
  const manifest = validateBackupManifest(await fixture());
  const journal = { format: RESTORE_MAP_FORMAT, backupId: manifest.backupId, source: manifest.source, target, entries: [], complete: false, updatedAt: "2026-10-31T00:00:00.000Z" };
  assert.equal(validateRestoreMap(journal, manifest, target).target.tenantId, "tenant_one");
  assert.throws(() => validateRestoreMap({ ...journal, target: { ...target, tenantId: "tenant_other" } }, manifest, target));
  const oldTarget = { origin: target.origin, functionId: target.functionId, functionName: target.functionName, environment: target.environment };
  assert.throws(() => validateRestoreMap({ ...journal, target: oldTarget }, manifest, target));
});
