import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseClient } from "./database-client";
import { createLocalFileStore } from "./local-file-store";
import { reconcileFiles } from "../lib/file-reconcile";
import type { SqlDatabase } from "../lib/database";
import type { FileObjectStore } from "../lib/file-store";

export interface TenantMaintenanceOptions { limit?: number; tenantLimit?: number; tenantId?: string; afterTenantId?: string }

/** Operator-only bounded sweep; HTTP callers use the tenant-authorized repair route. */
export async function reconcileTenantFiles(db: SqlDatabase, store: FileObjectStore, options: TenantMaintenanceOptions = {}) {
  const limit = options.limit ?? 20;
  const tenantLimit = options.tenantLimit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("limit must be an integer from 1 to 20.");
  if (!Number.isInteger(tenantLimit) || tenantLimit < 1 || tenantLimit > 20) throw new Error("tenantLimit must be an integer from 1 to 20.");
  const rows = options.tenantId
    ? await db.all<{ id: string; storage_scope_id: string }>("SELECT id, storage_scope_id FROM tenants WHERE id = ? LIMIT 1", [options.tenantId])
    : await db.all<{ id: string; storage_scope_id: string }>("SELECT id, storage_scope_id FROM tenants WHERE id > ? ORDER BY id LIMIT ?", [options.afterTenantId ?? "", tenantLimit + 1]);
  if (options.tenantId && !rows.length) throw new Error("TENANT_NOT_FOUND");
  const hasMore = !options.tenantId && rows.length > tenantLimit;
  const selected = rows.slice(0, tenantLimit);
  const results = [];
  for (const tenant of selected) results.push({ tenantId: tenant.id, result: await reconcileFiles(db, store, { ownerId: tenant.storage_scope_id, limit }) });
  // The trusted bootstrap identity claims this namespace on its first login.
  // Cleaning an unclaimed legacy namespace never assigns it to an OIDC account.
  if (!options.tenantId && !options.afterTenantId && !await db.first("SELECT 1 FROM tenants WHERE storage_scope_id = ?", ["selfhost-owner"])) {
    results.push({ tenantId: null, result: await reconcileFiles(db, store, { ownerId: "selfhost-owner", limit }) });
  }
  return { tenants: results, nextTenantId: hasMore ? selected.at(-1)!.id : null };
}

export async function runFilesMaintenance(options: TenantMaintenanceOptions & { databasePath?: string; filesDirectory?: string } = {}) {
  const db = await DatabaseClient.open(
    resolve(options.databasePath ?? process.env.DB_PATH ?? "./data/cloudfn.sqlite"),
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
  try {
    const store = await createLocalFileStore(resolve(options.filesDirectory ?? process.env.FILES_DIR ?? "./data/files"));
    return await reconcileTenantFiles(db, store, options);
  } finally { await db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.umask(0o077);
    const args = process.argv.slice(2);
    const options: TenantMaintenanceOptions = {};
    for (let i = 0; i < args.length; i += 2) {
      const value = args[i + 1];
      if (!value) throw new Error("Missing maintenance option value.");
      if (args[i] === "--limit") options.limit = Number(value);
      else if (args[i] === "--tenants") options.tenantLimit = Number(value);
      else if (args[i] === "--tenant") options.tenantId = value;
      else if (args[i] === "--after") options.afterTenantId = value;
      else throw new Error("Usage: files-maintenance.ts [--limit 1..20] [--tenants 1..20] [--tenant ID | --after ID]");
    }
    if (options.tenantId && options.afterTenantId) throw new Error("Choose --tenant or --after, not both.");
    const result = await runFilesMaintenance(options);
    console.log(JSON.stringify(result));
  } catch (error) { console.error(error instanceof Error ? error.message : "MAINTENANCE_FAILED"); process.exitCode = 1; }
}
