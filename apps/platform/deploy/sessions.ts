import { createHmac, randomBytes } from "node:crypto";
import type { SqlDatabase } from "../lib/database";
import { getUserPrincipal, TenantError } from "../lib/tenancy";
import type { UserPrincipal } from "../lib/tenant-types";
import { SESSION_SECONDS } from "./auth";

const SESSION_PATTERN = /^cfs_[A-Za-z0-9_-]{43}$/;

function tokenHash(value: string, secret: string): string {
  return createHmac("sha256", secret).update("cloudfn-session-v2\0").update(value).digest("hex");
}

/** Only a hash is persisted. Rotating ADMIN_TOKEN invalidates all existing sessions. */
export async function createLoginSession(db: SqlDatabase, userId: string, secret: string, now = Date.now()): Promise<string> {
  const value = `cfs_${randomBytes(32).toString("base64url")}`;
  const created = new Date(now).toISOString();
  await db.batch([
    { sql: "DELETE FROM tenant_sessions WHERE token_hash IN (SELECT token_hash FROM tenant_sessions WHERE expires_at <= ? LIMIT 100)", params: [created] },
    { sql: "DELETE FROM tenant_sessions WHERE token_hash IN (SELECT token_hash FROM tenant_sessions WHERE user_id = ? ORDER BY created_at DESC, token_hash DESC LIMIT -1 OFFSET 9)", params: [userId] },
    { sql: "INSERT INTO tenant_sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)", params: [tokenHash(value, secret), userId, new Date(now + SESSION_SECONDS * 1000).toISOString(), created] },
  ]);
  return value;
}

export async function loadLoginSession(db: SqlDatabase, value: string, secret: string, now = Date.now()): Promise<UserPrincipal | null> {
  if (!SESSION_PATTERN.test(value)) return null;
  const row = await db.first<{ user_id: string }>("SELECT user_id FROM tenant_sessions WHERE token_hash = ? AND expires_at > ?", [tokenHash(value, secret), new Date(now).toISOString()]);
  if (!row) return null;
  try { return await getUserPrincipal(db, row.user_id); }
  catch (error) { if (error instanceof TenantError && error.status === 401) return null; throw error; }
}

export async function revokeLoginSession(db: SqlDatabase, value: string, secret: string): Promise<void> {
  if (SESSION_PATTERN.test(value)) await db.run("DELETE FROM tenant_sessions WHERE token_hash = ?", [tokenHash(value, secret)]);
}
