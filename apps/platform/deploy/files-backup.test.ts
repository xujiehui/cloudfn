import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { backupFiles, hashOrCopy, validateManifest, verifyBackup } from "./backup-files";
import { restoreFiles } from "./restore-files";
import { createLocalFileStore } from "./local-file-store";

const objectKey = "objects/owner/function/test/file_alpha/attempt_alpha";
const fenceKey = "objects/owner/function/test/file_cancelled/attempt_cancelled";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cloudfn-file-backup-"));
  const data = join(root, "data");
  await mkdir(data, { mode: 0o700 });
  const databasePath = join(data, "cloudfn.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    CREATE TABLE parents (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE children (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id));
    INSERT INTO parents VALUES ('parent-1', '持久文件业务数据');
    INSERT INTO children VALUES ('child-1', 'parent-1');
  `);
  database.close();
  await chmod(databasePath, 0o600);
  const filesDirectory = join(data, "files");
  const store = await createLocalFileStore(filesDirectory);
  const content = randomBytes(320 * 1024 + 7);
  await store.putNew(objectKey, new Blob([content]).stream(), { size: content.length, contentType: "application/octet-stream" });
  await store.seal(fenceKey);
  await mkdir(join(filesDirectory, "empty-directory"), { mode: 0o700 });
  const destination = join(root, "backup");
  return { root, databasePath, filesDirectory, store, content, destination, options: { databasePath, filesDirectory, destination, offline: true } };
}
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } }

test("offline full backup restores SQLite, private objects, empty directories and permanent fences", async () => {
  const f = await fixture();
  try {
    const manifest = await backupFiles(f.options);
    assert.equal(manifest.format, "cloudfn-files-backup-v1");
    assert.equal(manifest.mode, "offline");
    assert.equal(manifest.files.length, 3);
    assert.equal(manifest.files.find(file => file.path === `objects/${fenceKey}`)?.mode, 0o400);
    assert.equal(manifest.files.find(file => file.path === `objects/${objectKey}`)?.mode, 0o600);
    assert.ok(manifest.directories.includes("objects/empty-directory"));
    assert.doesNotMatch(await readFile(join(f.destination, "manifest.json"), "utf8"), /ADMIN_TOKEN|password|secretAccessKey/);
    assert.deepEqual(await verifyBackup(f.destination), manifest);

    // Simulate loss of the original directory; the snapshot must stand alone.
    await rm(join(f.root, "data"), { recursive: true, force: true });
    const restored = await restoreFiles({ backupDirectory: f.destination, destination: join(f.root, "restored"), offline: true });
    const db = new DatabaseSync(restored.databasePath, { readOnly: true });
    assert.equal(db.prepare("SELECT value FROM parents WHERE id='parent-1'").get()?.value, "持久文件业务数据");
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    db.close();
    const store = await createLocalFileStore(restored.filesDirectory);
    const object = await store.get(objectKey);
    assert.ok(object);
    assert.deepEqual(Buffer.from(await new Response(object.body).arrayBuffer()), f.content);
    assert.equal((await store.head(fenceKey))?.sealed, true);
    assert.equal(await store.get(fenceKey), null);
    await assert.rejects(store.putNew(fenceKey, new Blob(["x"]).stream(), { size: 1, contentType: "application/octet-stream" }), { code: "FILE_CONFLICT" });
    assert.equal((await lstat(join(restored.filesDirectory, fenceKey))).mode & 0o7777, 0o400);
    assert.equal((await lstat(join(restored.filesDirectory, objectKey))).mode & 0o7777, 0o600);
    assert.ok((await lstat(join(restored.filesDirectory, "empty-directory"))).isDirectory());
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("backup and restore require offline acknowledgment and never overwrite a destination", async () => {
  const f = await fixture();
  try {
    await assert.rejects(backupFiles({ ...f.options, offline: false }), /OFFLINE_REQUIRED/);
    assert.equal(await exists(f.destination), false);
    await backupFiles(f.options);
    const before = await readFile(join(f.destination, "manifest.json"));
    await assert.rejects(backupFiles(f.options), /DESTINATION_EXISTS/);
    assert.deepEqual(await readFile(join(f.destination, "manifest.json")), before);
    const restored = join(f.root, "restored");
    await assert.rejects(restoreFiles({ backupDirectory: f.destination, destination: restored, offline: false }), /OFFLINE_REQUIRED/);
    assert.equal(await exists(restored), false);
    await mkdir(restored);
    await writeFile(join(restored, "preserve"), "untouched");
    await assert.rejects(restoreFiles({ backupDirectory: f.destination, destination: restored, offline: true }), /DESTINATION_EXISTS/);
    assert.equal(await readFile(join(restored, "preserve"), "utf8"), "untouched");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("backup refuses overlapping trees and symlink sources or destination parents", async () => {
  const f = await fixture();
  try {
    await assert.rejects(backupFiles({ ...f.options, destination: join(f.filesDirectory, "nested-backup") }), /OVERLAPPING_PATHS/);
    const external = join(f.root, "outside");
    await writeFile(external, "private", { mode: 0o600 });
    await symlink(external, join(f.filesDirectory, "unsafe-link"));
    await assert.rejects(backupFiles(f.options), /SYMLINK_REJECTED/);
    assert.equal(await exists(f.destination), false);
    await rm(join(f.filesDirectory, "unsafe-link"));
    await symlink(f.filesDirectory, join(f.root, "linked-files"));
    await assert.rejects(backupFiles({ ...f.options, filesDirectory: join(f.root, "linked-files") }), /SYMLINK_REJECTED/);
    await symlink(f.root, join(f.root, "linked-parent"));
    await assert.rejects(backupFiles({ ...f.options, destination: join(f.root, "linked-parent", "backup") }), /SYMLINK_REJECTED/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("restore rejects byte, permission and unlisted-file tampering before creating output", async () => {
  const f = await fixture();
  try {
    await backupFiles(f.options);
    const destination = join(f.root, "restored");
    const backupObject = join(f.destination, "objects", objectKey);
    await writeFile(backupObject, "tampered", { mode: 0o600 });
    await assert.rejects(restoreFiles({ backupDirectory: f.destination, destination, offline: true }), /CHECKSUM_MISMATCH/);
    assert.equal(await exists(destination), false);
    await writeFile(backupObject, f.content, { mode: 0o600 });
    await chmod(join(f.destination, "objects", fenceKey), 0o600);
    await assert.rejects(restoreFiles({ backupDirectory: f.destination, destination, offline: true }), /CHECKSUM_MISMATCH/);
    await chmod(join(f.destination, "objects", fenceKey), 0o400);
    await writeFile(join(f.destination, "unlisted"), "unexpected", { mode: 0o600 });
    await assert.rejects(restoreFiles({ backupDirectory: f.destination, destination, offline: true }), /CONTENTS_MISMATCH/);
    assert.equal(await exists(destination), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("manifest rejects traversal, absolute paths, duplicate paths, executable modes and file/directory collisions", async () => {
  const f = await fixture();
  try {
    const original = await backupFiles(f.options);
    for (const path of ["../escaped", "/tmp/escaped", "objects/../../escaped", "objects\\escaped", "objects/C:/escaped", "objects//escaped", "objects/./escaped"]) {
      const manifest = structuredClone(original);
      manifest.files[1].path = path;
      assert.throws(() => validateManifest(manifest), /INVALID_MANIFEST_PATH/);
    }
    const duplicate = structuredClone(original);
    duplicate.files.push(duplicate.files[0]);
    assert.throws(() => validateManifest(duplicate), /DUPLICATE_MANIFEST_PATH/);
    const executable = structuredClone(original) as unknown as { files: Array<{ mode: number }> };
    executable.files[0].mode = 0o755;
    assert.throws(() => validateManifest(executable), /INVALID_MANIFEST/);
    const collision = structuredClone(original);
    collision.directories.push(collision.files[1].path);
    assert.throws(() => validateManifest(collision), /DUPLICATE_MANIFEST_PATH/);
    const traversal = structuredClone(original);
    traversal.files[1].path = "../escaped";
    await writeFile(join(f.destination, "manifest.json"), JSON.stringify(traversal), { mode: 0o600 });
    await assert.rejects(restoreFiles({ backupDirectory: f.destination, destination: join(f.root, "restored"), offline: true }), /INVALID_MANIFEST_PATH/);
    assert.equal(await exists(join(f.root, "escaped")), false);
    assert.equal(await exists(join(f.root, "restored")), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("restore validates SQLite integrity and foreign keys even if file hashes were recomputed", async () => {
  const f = await fixture();
  try {
    const manifest = await backupFiles(f.options);
    const databasePath = join(f.destination, "database.sqlite");
    const db = new DatabaseSync(databasePath);
    db.exec("PRAGMA foreign_keys=OFF; INSERT INTO children VALUES ('invalid', 'missing-parent');");
    db.close();
    const entry = manifest.files.find(file => file.path === "database.sqlite")!;
    Object.assign(entry, await hashOrCopy(databasePath));
    await writeFile(join(f.destination, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
    await assert.rejects(restoreFiles({ backupDirectory: f.destination, destination: join(f.root, "restored"), offline: true }), /FOREIGN_KEYS_FAILED/);
    assert.equal(await exists(join(f.root, "restored")), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("backup acquires a SQLite writer reservation and fails safely while another writer holds it", async () => {
  const f = await fixture();
  const writer = new DatabaseSync(f.databasePath);
  try {
    writer.exec("BEGIN IMMEDIATE;");
    await assert.rejects(backupFiles(f.options), /locked|busy/i);
    assert.equal(await exists(f.destination), false);
  } finally { writer.exec("ROLLBACK"); writer.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("backup rejects invalid databases and unsafe permissions without leaving partial output", async () => {
  const f = await fixture();
  try {
    const db = new DatabaseSync(f.databasePath);
    db.exec("PRAGMA foreign_keys=OFF; INSERT INTO children VALUES ('invalid', 'missing-parent');");
    db.close();
    await assert.rejects(backupFiles(f.options), /FOREIGN_KEYS_FAILED/);
    assert.equal(await exists(f.destination), false);
    const repair = new DatabaseSync(f.databasePath);
    repair.exec("DELETE FROM children WHERE id='invalid'"); repair.close();
    await chmod(join(f.filesDirectory, objectKey), 0o755);
    await assert.rejects(backupFiles(f.options), /UNSAFE_FILE_MODE/);
    assert.equal(await exists(f.destination), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("backup, restore and bounded maintenance command-line entrypoints work on isolated data", async () => {
  const f = await fixture();
  const exec = promisify(execFile);
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  try {
    await exec(process.execPath, ["--import", "tsx", "deploy/backup-files.ts", "--offline", "--db", f.databasePath, "--files", f.filesDirectory, f.destination], { cwd, timeout: 15_000 });
    assert.equal((await verifyBackup(f.destination)).format, "cloudfn-files-backup-v1");
    await exec(process.execPath, ["--import", "tsx", "deploy/restore-files.ts", "--offline", f.destination, join(f.root, "restored-cli")], { cwd, timeout: 15_000 });
    const result = { databasePath: join(f.root, "restored-cli", "database.sqlite"), filesDirectory: join(f.root, "restored-cli", "files") };
    assert.equal((await lstat(join(result.filesDirectory, fenceKey))).mode & 0o7777, 0o400);
    await exec(process.execPath, ["--import", "tsx", "deploy/files-maintenance.ts", "--limit", "20"], {
      cwd, timeout: 15_000, env: { ...process.env, DB_PATH: result.databasePath, FILES_DIR: result.filesDirectory },
    });
    const maintained = new DatabaseSync(result.databasePath, { readOnly: true });
    assert.ok(maintained.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='file_operations'").get());
    maintained.close();
    await assert.rejects(exec(process.execPath, ["--import", "tsx", "deploy/backup-files.ts", join(f.root, "without-ack")], { cwd, timeout: 15_000 }), (error: unknown) => (error as { code?: number }).code === 1);
    assert.equal(await exists(join(f.root, "without-ack")), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
