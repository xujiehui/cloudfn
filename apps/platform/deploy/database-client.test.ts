import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseClient } from "./database-client";
import { openDatabase } from "./sqlite";

test("database thread applies migrations, preserves transactions and survives restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-db-thread-"));
  const filename = join(directory, "database.sqlite");
  let db: DatabaseClient | undefined;
  try {
    db = await DatabaseClient.open(filename, resolve("drizzle"));
    await db.run("CREATE TABLE thread_check (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    await db.run("INSERT INTO thread_check VALUES (?, ?)", ["one", "persisted"]);
    await assert.rejects(db.batch([
      { sql: "INSERT INTO thread_check VALUES (?, ?)", params: ["two", "rollback"] },
      { sql: "INSERT INTO thread_check VALUES (?, ?)", params: ["one", "duplicate"] },
    ]));
    assert.equal(await db.first("SELECT * FROM thread_check WHERE id = ?", ["two"]), null);
    await db.close();
    db = await DatabaseClient.open(filename, resolve("drizzle"));
    assert.deepEqual(await db.first("SELECT * FROM thread_check WHERE id = ?", ["one"]), { id: "one", value: "persisted" });
    assert.ok(await db.first("SELECT name FROM sqlite_master WHERE name = 'function_data'"));
  } finally { await db?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("SQLite write lock waiting leaves the host event loop free", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-db-lock-"));
  const filename = join(directory, "database.sqlite");
  const db = await DatabaseClient.open(filename, resolve("drizzle"));
  const blocker = openDatabase(filename);
  let unlocked = false;
  try {
    await db.run("CREATE TABLE lock_check (id INTEGER PRIMARY KEY)");
    blocker.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    const timer = setTimeout(() => { blocker.exec("ROLLBACK"); unlocked = true; }, 80);
    try { await db.run("INSERT INTO lock_check VALUES (1)"); }
    finally { clearTimeout(timer); }
    assert.equal(unlocked, true);
    assert.ok(Date.now() - started < 3000, "host timer must run while SQLite waits on its worker");
    assert.equal((await db.all("SELECT * FROM lock_check")).length, 1);
  } finally {
    if (!unlocked) { try { blocker.exec("ROLLBACK"); } catch {} }
    blocker.close(); await db.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test("timed-out SQLite writes retain their inbox budget until real completion", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-db-backpressure-"));
  const filename = join(directory, "database.sqlite");
  const db = await DatabaseClient.open(filename, resolve("drizzle"), { maxOutstanding: 3, requestTimeoutMs: 80 });
  const blocker = openDatabase(filename);
  let locked = false;
  try {
    await db.run("CREATE TABLE pressure_check (id INTEGER PRIMARY KEY)");
    blocker.exec("BEGIN IMMEDIATE"); locked = true;
    const writes = [1, 2, 3].map(id => db.run("INSERT INTO pressure_check VALUES (?)", [id]));
    const outcomes = await Promise.allSettled(writes);
    assert.ok(outcomes.every(result => result.status === "rejected" && /DATABASE_TIMEOUT/.test(result.reason.message)));
    assert.equal(db.snapshot().waitingCallers, 0);
    assert.equal(db.snapshot().outstanding, 3, "caller timeouts do not free SQLite inbox slots");
    await assert.rejects(db.run("INSERT INTO pressure_check VALUES (4)"), /DATABASE_BUSY/);
    blocker.exec("ROLLBACK"); locked = false;
    for (let attempt = 0; attempt < 200 && db.snapshot().outstanding; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(db.snapshot().outstanding, 0);
    assert.deepEqual(await db.all("SELECT id FROM pressure_check ORDER BY id"), [{ id: 1 }, { id: 2 }, { id: 3 }], "previously submitted writes may commit after caller timeout, exactly once without retries");
    assert.equal(db.snapshot().busy, 1);
  } finally {
    if (locked) blocker.exec("ROLLBACK");
    blocker.close(); await db.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test("database close has one reserved control slot and drains a full timed-out inbox", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-db-close-pressure-"));
  const filename = join(directory, "database.sqlite");
  const db = await DatabaseClient.open(filename, resolve("drizzle"), { maxOutstanding: 2, requestTimeoutMs: 200 });
  const blocker = openDatabase(filename);
  let locked = false;
  try {
    await db.run("CREATE TABLE close_pressure (id INTEGER PRIMARY KEY)");
    blocker.exec("BEGIN IMMEDIATE"); locked = true;
    const outcomes = await Promise.allSettled([1, 2].map(id => db.run("INSERT INTO close_pressure VALUES (?)", [id])));
    assert.ok(outcomes.every(result => result.status === "rejected"));
    assert.equal(db.snapshot().outstanding, 2);
    const closing = db.close();
    assert.equal(db.close(), closing, "concurrent close callers share the same completion");
    assert.equal(db.snapshot().outstanding, 3, "one bounded control message is allowed beyond work budget");
    blocker.exec("ROLLBACK"); locked = false;
    await closing;
    assert.deepEqual(blocker.prepare("SELECT id FROM close_pressure ORDER BY id").all().map(row => row.id), [1, 2]);
    assert.equal(db.snapshot().outstanding, 0);
  } finally {
    if (locked) blocker.exec("ROLLBACK");
    blocker.close(); await db.close(); rmSync(directory, { recursive: true, force: true });
  }
});
