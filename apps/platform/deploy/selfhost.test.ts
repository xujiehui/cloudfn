import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import { equalSecret, cookieValue, validOrigin, SESSION_SECONDS } from "./auth";
import { createLoginSession, loadLoginSession, revokeLoginSession } from "./sessions";
import { ensureTenantIdentity } from "../lib/tenancy";
import { openDatabase, migrate, sqliteAdapter } from "./sqlite";
import { SandboxPool } from "./sandbox-pool";

const token = "this-is-a-test-token-not-for-production-123456789";

test("opaque sessions expire, revoke, reject tampering, and rotate with the administrator token", async () => {
  const now = 1_000_000;
  const database = openDatabase(":memory:");
  try {
    migrate(database, "drizzle");
    const db = sqliteAdapter(database);
    const user = await ensureTenantIdentity(db, { issuer: "test", subject: "session-user" });
    const session = await createLoginSession(db, user.userId, token, now);
    assert.equal((await loadLoginSession(db, session, token, now))?.userId, user.userId);
    assert.equal(await loadLoginSession(db, session, token, now + SESSION_SECONDS * 1000), null);
    assert.equal(await loadLoginSession(db, session + "x", token, now), null);
    assert.equal(await loadLoginSession(db, session, token + "rotated", now), null);
    assert.equal(await loadLoginSession(db, "malformed", token, now), null);
    const stored = await db.first<{ token_hash: string }>("SELECT token_hash FROM tenant_sessions");
    assert.match(stored!.token_hash, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(stored).includes(session), false);
    await revokeLoginSession(db, session, token);
    assert.equal(await loadLoginSession(db, session, token, now), null);
    const active = await createLoginSession(db, user.userId, token, now);
    await db.run("UPDATE tenant_users SET status='suspended' WHERE id=?", [user.userId]);
    assert.equal(await loadLoginSession(db, active, token, now), null);
    await db.run("UPDATE tenant_users SET status='active' WHERE id=?", [user.userId]);
    for (let i = 0; i < 12; i++) await createLoginSession(db, user.userId, token, now + i);
    assert.equal((await db.first<{ n: number }>("SELECT count(*) AS n FROM tenant_sessions WHERE user_id=?", [user.userId]))?.n, 10);
  } finally { database.close(); }
  assert.equal(equalSecret("a", "a"), true);
  assert.equal(equalSecret("a", "ab"), false);
  assert.equal(cookieValue("other=value; cloudfn_session=hello; another=x"), "hello");
});

test("cookie writes require an explicit matching origin", () => {
  assert.equal(validOrigin(undefined, "https://functions.example.com"), false);
  assert.equal(validOrigin("null", "https://functions.example.com"), false);
  assert.equal(validOrigin("https://evil.example", "https://functions.example.com"), false);
  assert.equal(validOrigin("https://functions.example.com", "https://functions.example.com"), true);
});

test("SQLite parameterization, atomic rollback, and immutable migration ledger", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-migration-"));
  const migrationPath = join(directory, "0000_initial.sql");
  writeFileSync(migrationPath, "CREATE TABLE example (id TEXT PRIMARY KEY, content TEXT NOT NULL);");
  const database = openDatabase(":memory:");
  try {
    migrate(database, directory);
    migrate(database, directory);
    const db = sqliteAdapter(database);
    await db.run("INSERT INTO example VALUES (?, ?)", ["first", "'); DROP TABLE example; --"]);
    assert.equal((await db.first<{ content: string }>("SELECT content FROM example WHERE id = ?", ["first"]))?.content, "'); DROP TABLE example; --");
    await assert.rejects(db.batch([
      { sql: "INSERT INTO example VALUES (?, ?)", params: ["second", "should roll back"] },
      { sql: "INSERT INTO example VALUES (?, ?)", params: ["first", "duplicate"] },
    ]));
    assert.equal(await db.first("SELECT * FROM example WHERE id = ?", ["second"]), null);
    writeFileSync(migrationPath, "CREATE TABLE example (changed TEXT);");
    assert.throws(() => migrate(database, directory), /Applied migration changed/);
  } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("worker wrapper loads the real sandbox and returns a JSON result", async () => {
  const pool = new SandboxPool(1);
  try {
    const validation = await pool.validate("export async function handler(event) { return {value:event.value+1}; }");
    assert.equal(validation.valid, true, JSON.stringify(validation));
    const result = await pool.execute({ code: "export async function handler(event) { return {value:event.value+1}; }", event: { value: 2 }, invocationId: "selfhost-test", functionName: "test", version: 1 });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(result.output, { value: 3 });
  } finally { await pool.shutdown(); }
});

test("SQLite backup contains committed WAL data", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-backup-"));
  const source = openDatabase(join(directory, "source.sqlite"));
  try {
    source.exec("CREATE TABLE example (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO example VALUES (1, 'persisted');");
    await backup(source, join(directory, "backup.sqlite"));
    const copy = openDatabase(join(directory, "backup.sqlite"));
    try { assert.equal(copy.prepare("SELECT value FROM example WHERE id = 1").get()?.value, "persisted"); }
    finally { copy.close(); }
  } finally { source.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("execution concurrency is bounded", async () => {
  const pool = new SandboxPool(1);
  const input = { code: "export function handler() { return 1; }", event: {}, invocationId: "slot-test", functionName: "test", version: 1 };
  try {
    const first = pool.execute(input);
    const second = await pool.execute(input);
    assert.equal(second.error?.code, "EXECUTION_BUSY");
    assert.equal((await first).success, true);
  } finally { await pool.shutdown(); }
});

test("hard deadline terminates a worker independently of guest execution", async () => {
  const pool = new SandboxPool(1, 1);
  try {
    const result = await pool.execute({ code: "export function handler() { while(true){} }", event: {}, invocationId: "deadline-test", functionName: "test", version: 1 });
    assert.equal(result.success, false);
    assert.equal(result.error?.code, "HARD_TIMEOUT");
    assert.ok(result.durationMs < 3000);
  } finally { await pool.shutdown(); }
});
