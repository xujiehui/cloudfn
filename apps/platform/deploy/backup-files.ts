import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";

export const BACKUP_FORMAT = "cloudfn-files-backup-v1";
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
export interface BackupFile { path: string; bytes: number; sha256: string; mode: 0o400 | 0o600 }
export interface FilesBackupManifest {
  format: typeof BACKUP_FORMAT;
  version: "0.3.0";
  mode: "offline";
  createdAt: string;
  database: "database.sqlite";
  objects: "objects";
  directories: string[];
  files: BackupFile[];
}
export interface BackupFilesOptions {
  databasePath: string;
  filesDirectory: string;
  destination: string;
  /** The caller must stop the service, maintenance and all object writers. */
  offline: boolean;
}
export interface TreeEntry {
  path: string;
  directory: boolean;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
  mode: number;
}

export function codeOf(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}
export function backupFault(code: string): Error { return new Error(code); }
export function assertOffline(offline: boolean): void {
  if (offline !== true) throw backupFault("OFFLINE_REQUIRED: stop the service and all file maintenance, then pass --offline.");
}

/** Reject symlinks in every existing path component, including the root itself. */
export async function assertNoSymlinks(path: string, allowMissing = false): Promise<void> {
  const absolute = resolve(path);
  const parts: string[] = [];
  let current = absolute;
  for (;;) {
    parts.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const part of parts.reverse()) {
    try {
      const info = await lstat(part);
      if (info.isSymbolicLink()) throw backupFault("SYMLINK_REJECTED");
    } catch (error) {
      if (allowMissing && codeOf(error) === "ENOENT") return;
      throw error;
    }
  }
}

export function safeRelativePath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 2048 || isAbsolute(value) ||
      /[\\:\u0000-\u001f\u007f]/.test(value)) throw backupFault("INVALID_MANIFEST_PATH");
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) throw backupFault("INVALID_MANIFEST_PATH");
  return value;
}

function contained(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
export function ensureSeparatePaths(first: string, second: string): void {
  if (contained(first, second) || contained(second, first)) throw backupFault("OVERLAPPING_PATHS_REJECTED");
}

/** Inventory all directories and regular files; links and special files fail closed. */
export async function inventoryTree(root: string): Promise<TreeEntry[]> {
  await assertNoSymlinks(root);
  if (!(await lstat(root)).isDirectory()) throw backupFault("FILES_DIRECTORY_REQUIRED");
  const entries: TreeEntry[] = [];
  const visit = async (directory: string, prefix: string) => {
    for (const item of (await readdir(directory)).sort()) {
      const path = prefix ? `${prefix}/${item}` : item;
      safeRelativePath(path);
      const info = await lstat(join(directory, item));
      if (info.isSymbolicLink()) throw backupFault("SYMLINK_REJECTED");
      if (!info.isFile() && !info.isDirectory()) throw backupFault("SPECIAL_FILE_REJECTED");
      entries.push({ path, directory: info.isDirectory(), size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev, mode: info.mode & 0o7777 });
      if (entries.length > MAX_ENTRIES) throw backupFault("BACKUP_TOO_MANY_ENTRIES");
      if (info.isDirectory()) await visit(join(directory, item), path);
    }
  };
  await visit(root, "");
  return entries;
}

/** Hash while copying in fixed-size chunks; never buffers a complete object. */
export async function hashOrCopy(source: string, destination?: string): Promise<{ bytes: number; sha256: string; mode: 0o400 | 0o600 }> {
  await assertNoSymlinks(source);
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await input.stat();
    if (!before.isFile()) throw backupFault("REGULAR_FILE_REQUIRED");
    const mode = before.mode & 0o7777;
    if (mode !== 0o400 && mode !== 0o600) throw backupFault("UNSAFE_FILE_MODE: private files must use 0400 or 0600.");
    if (destination) {
      await assertNoSymlinks(destination, true);
      output = await open(destination, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, buffer.byteLength, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (!Number.isSafeInteger(bytes)) throw backupFault("FILE_TOO_LARGE");
      hash.update(buffer.subarray(0, bytesRead));
      if (output) {
        let offset = 0;
        while (offset < bytesRead) {
          const written = await output.write(buffer, offset, bytesRead - offset, null);
          if (!written.bytesWritten) throw backupFault("FILE_COPY_INCOMPLETE");
          offset += written.bytesWritten;
        }
      }
    }
    const after = await input.stat();
    const current = await lstat(source);
    if (!current.isFile() || current.isSymbolicLink() || before.size !== bytes || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        before.ino !== current.ino || before.dev !== current.dev || before.size !== current.size ||
        before.mtimeMs !== current.mtimeMs || before.ctimeMs !== current.ctimeMs || before.mode !== current.mode) {
      throw backupFault("SOURCE_CHANGED_DURING_COPY");
    }
    if (output) { await output.chmod(mode); await output.sync(); }
    return { bytes, sha256: hash.digest("hex"), mode };
  } finally {
    await output?.close();
    await input.close();
  }
}

export function checkDatabase(databasePath: string): void {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
    const integrity = database.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== "ok") throw backupFault("DATABASE_INTEGRITY_FAILED");
    if (database.prepare("PRAGMA foreign_key_check").all().length) throw backupFault("DATABASE_FOREIGN_KEYS_FAILED");
  } finally { database.close(); }
}

export async function createFreshDirectory(destination: string): Promise<void> {
  await assertNoSymlinks(destination, true);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await assertNoSymlinks(dirname(destination));
  try { await mkdir(destination, { mode: 0o700 }); }
  catch (error) {
    if (codeOf(error) === "EEXIST") throw backupFault("DESTINATION_EXISTS: choose a new, nonexistent directory.");
    throw error;
  }
}

export function validateManifest(value: unknown): FilesBackupManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw backupFault("INVALID_MANIFEST");
  const data = value as Record<string, unknown>;
  if (data.format !== BACKUP_FORMAT || data.version !== "0.3.0" || data.mode !== "offline" ||
      data.database !== "database.sqlite" || data.objects !== "objects" ||
      typeof data.createdAt !== "string" || !Number.isFinite(Date.parse(data.createdAt)) ||
      !Array.isArray(data.directories) || !Array.isArray(data.files) ||
      data.directories.length + data.files.length > MAX_ENTRIES) throw backupFault("INVALID_MANIFEST");
  const paths = new Set<string>();
  const directories = new Set<string>();
  const mark = (path: string) => {
    const normalized = path.toLowerCase();
    if (paths.has(normalized)) throw backupFault("DUPLICATE_MANIFEST_PATH");
    paths.add(normalized);
  };
  for (const value of data.directories) {
    const path = safeRelativePath(value);
    if (path !== "objects" && !path.startsWith("objects/")) throw backupFault("INVALID_MANIFEST_PATH");
    mark(path); directories.add(path);
  }
  if (!directories.has("objects")) throw backupFault("INVALID_MANIFEST");
  let databaseCount = 0;
  for (const value of data.files) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw backupFault("INVALID_MANIFEST");
    const entry = value as Record<string, unknown>;
    const path = safeRelativePath(entry.path);
    if (path === "database.sqlite") databaseCount++;
    else if (!path.startsWith("objects/")) throw backupFault("INVALID_MANIFEST_PATH");
    if (!Number.isSafeInteger(entry.bytes) || Number(entry.bytes) < 0 || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        (entry.mode !== 0o400 && entry.mode !== 0o600)) throw backupFault("INVALID_MANIFEST");
    mark(path);
  }
  if (databaseCount !== 1) throw backupFault("INVALID_MANIFEST");
  for (const path of [...directories, ...(data.files as BackupFile[]).map(entry => entry.path)]) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (!directories.has(parts.slice(0, i).join("/"))) throw backupFault("INVALID_MANIFEST_DIRECTORY");
    }
  }
  return data as unknown as FilesBackupManifest;
}

export async function readBackupManifest(root: string): Promise<FilesBackupManifest> {
  const file = join(root, "manifest.json");
  await assertNoSymlinks(file);
  const info = await lstat(file);
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) throw backupFault("INVALID_MANIFEST");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const text = await handle.readFile("utf8");
    if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw backupFault("INVALID_MANIFEST");
    try { return validateManifest(JSON.parse(text)); }
    catch (error) { if (error instanceof SyntaxError) throw backupFault("INVALID_MANIFEST"); throw error; }
  } finally { await handle.close(); }
}

export async function verifyBackup(root: string): Promise<FilesBackupManifest> {
  const manifest = await readBackupManifest(root);
  const actual = await inventoryTree(root);
  const expected = new Map<string, boolean>([
    ["manifest.json", false],
    ...manifest.directories.map(path => [path, true] as [string, boolean]),
    ...manifest.files.map(file => [file.path, false] as [string, boolean]),
  ]);
  if (actual.length !== expected.size || actual.some(entry => expected.get(entry.path) !== entry.directory)) throw backupFault("BACKUP_CONTENTS_MISMATCH");
  for (const file of manifest.files) {
    const result = await hashOrCopy(join(root, file.path));
    if (result.bytes !== file.bytes || result.sha256 !== file.sha256 || result.mode !== file.mode) throw backupFault("BACKUP_CHECKSUM_MISMATCH");
  }
  checkDatabase(join(root, "database.sqlite"));
  return manifest;
}

/**
 * Offline snapshot only. The SQLite writer lock prevents new DB writes while
 * copying; it cannot stop an already-running external object writer. --offline
 * is therefore mandatory, and an inventory comparison detects ordinary races.
 */
export async function backupFiles(options: BackupFilesOptions): Promise<FilesBackupManifest> {
  assertOffline(options.offline);
  const databasePath = resolve(options.databasePath);
  const filesDirectory = resolve(options.filesDirectory);
  const destination = resolve(options.destination);
  ensureSeparatePaths(filesDirectory, destination);
  ensureSeparatePaths(databasePath, destination);
  ensureSeparatePaths(databasePath, filesDirectory);
  await assertNoSymlinks(databasePath);
  if (!(await lstat(databasePath)).isFile()) throw backupFault("DATABASE_FILE_REQUIRED");
  const inventory = await inventoryTree(filesDirectory);
  let guard: DatabaseSync | undefined;
  let source: DatabaseSync | undefined;
  let created = false;
  try {
    guard = new DatabaseSync(databasePath);
    guard.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    source = new DatabaseSync(databasePath, { readOnly: true });
    checkDatabase(databasePath);
    await createFreshDirectory(destination); created = true;
    await mkdir(join(destination, "objects"), { mode: 0o700 });
    const snapshot = join(destination, "database.sqlite");
    await backup(source, snapshot);
    await chmod(snapshot, 0o600);
    // A backup of a WAL database inherits its journal mode. Make the private
    // snapshot self-contained so even read-only verification needs no -wal/-shm.
    const standalone = new DatabaseSync(snapshot);
    try { standalone.exec("PRAGMA journal_mode=DELETE;"); }
    finally { standalone.close(); }
    checkDatabase(snapshot);
    const files: BackupFile[] = [{ path: "database.sqlite", ...await hashOrCopy(snapshot) }];
    const directories = ["objects"];
    for (const entry of inventory) {
      const path = `objects/${entry.path}`;
      const output = join(destination, path);
      if (entry.directory) { await mkdir(output, { mode: 0o700 }); directories.push(path); }
      else files.push({ path, ...await hashOrCopy(join(filesDirectory, entry.path), output) });
    }
    if (JSON.stringify(inventory) !== JSON.stringify(await inventoryTree(filesDirectory))) throw backupFault("SOURCE_CHANGED_DURING_BACKUP");
    const manifest: FilesBackupManifest = { format: BACKUP_FORMAT, version: "0.3.0", mode: "offline", createdAt: new Date().toISOString(), database: "database.sqlite", objects: "objects", directories, files };
    validateManifest(manifest);
    const json = JSON.stringify(manifest, null, 2) + "\n";
    if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw backupFault("BACKUP_MANIFEST_TOO_LARGE");
    await writeFile(join(destination, "manifest.json"), json, { flag: "wx", mode: 0o600 });
    return manifest;
  } catch (error) {
    if (created) await rm(destination, { recursive: true, force: true });
    throw error;
  } finally {
    source?.close();
    if (guard) { try { guard.exec("ROLLBACK"); } catch { /* No transaction if acquiring the lock failed. */ } guard.close(); }
  }
}

function parseArguments(args: string[]) {
  let offline = false;
  let databasePath = process.env.DB_PATH ?? "./data/cloudfn.sqlite";
  let filesDirectory = process.env.FILES_DIR ?? "./data/files";
  let destination: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--offline") { offline = true; continue; }
    if (arg === "--db" || arg === "--files") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw backupFault("Missing option value");
      if (arg === "--db") databasePath = value; else filesDirectory = value;
      continue;
    }
    if (arg.startsWith("--") || destination) throw backupFault("Usage: backup-files.ts --offline [--db DATABASE] [--files FILES_DIR] NEW_BACKUP_DIRECTORY");
    destination = arg;
  }
  if (!destination) throw backupFault("Usage: backup-files.ts --offline [--db DATABASE] [--files FILES_DIR] NEW_BACKUP_DIRECTORY");
  return { offline, databasePath, filesDirectory, destination };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.umask(0o077);
    const options = parseArguments(process.argv.slice(2));
    const manifest = await backupFiles(options);
    console.log(JSON.stringify({ ok: true, directory: resolve(options.destination), files: manifest.files.length, bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0) }));
  } catch (error) { console.error(error instanceof Error ? error.message : "BACKUP_FAILED"); process.exitCode = 1; }
}
