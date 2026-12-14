import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertOffline, backupFault, checkDatabase, createFreshDirectory, ensureSeparatePaths,
  hashOrCopy, inventoryTree, readBackupManifest, verifyBackup,
  type FilesBackupManifest,
} from "./backup-files";

export interface RestoreFilesOptions { backupDirectory: string; destination: string; offline: boolean }
export interface RestoredFiles { databasePath: string; filesDirectory: string; manifest: FilesBackupManifest }

/** Restore only into a new directory. Existing service data is never overwritten. */
export async function restoreFiles(options: RestoreFilesOptions): Promise<RestoredFiles> {
  assertOffline(options.offline);
  const source = resolve(options.backupDirectory);
  const destination = resolve(options.destination);
  ensureSeparatePaths(source, destination);
  const before = await inventoryTree(source);
  const manifest = await verifyBackup(source);
  let created = false;
  try {
    await createFreshDirectory(destination); created = true;
    const mapped = (path: string) => path === "objects" ? "files" : path.startsWith("objects/") ? `files/${path.slice(8)}` : path;
    for (const path of [...manifest.directories].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))) {
      await mkdir(join(destination, mapped(path)), { mode: 0o700 });
    }
    for (const file of manifest.files) {
      const result = await hashOrCopy(join(source, file.path), join(destination, mapped(file.path)));
      if (result.bytes !== file.bytes || result.sha256 !== file.sha256 || result.mode !== file.mode) throw backupFault("BACKUP_CHANGED_DURING_RESTORE");
    }
    const databasePath = join(destination, "database.sqlite");
    checkDatabase(databasePath);
    if (JSON.stringify(before) !== JSON.stringify(await inventoryTree(source)) ||
        JSON.stringify(manifest) !== JSON.stringify(await readBackupManifest(source))) throw backupFault("BACKUP_CHANGED_DURING_RESTORE");
    return { databasePath, filesDirectory: join(destination, "files"), manifest };
  } catch (error) {
    if (created) await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.umask(0o077);
    const args = process.argv.slice(2);
    const offline = args.includes("--offline");
    const paths = args.filter(arg => arg !== "--offline");
    if (paths.length !== 2 || paths.some(path => path.startsWith("--"))) {
      throw backupFault("Usage: restore-files.ts --offline BACKUP_DIRECTORY NEW_DATA_DIRECTORY");
    }
    const result = await restoreFiles({ offline, backupDirectory: paths[0], destination: paths[1] });
    console.log(JSON.stringify({ ok: true, databasePath: result.databasePath, filesDirectory: result.filesDirectory, files: result.manifest.files.length }));
  } catch (error) { console.error(error instanceof Error ? error.message : "RESTORE_FAILED"); process.exitCode = 1; }
}
