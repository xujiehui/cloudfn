import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, migrate, sqliteAdapter } from "../deploy/sqlite";
import type { SqlDatabase, SqlValue } from "../lib/database";
import type { JsonValue } from "../lib/sandbox-types";
import { createStorageService, STORAGE_LIMITS, StorageError } from "../lib/storage";
import type { StorageRequest, StorageScope } from "../lib/storage-types";

interface Stored { key: string; value: JsonValue; revision: string; bytes: number; createdAt: string; updatedAt: string }
interface Written { key: string; revision: string; bytes: number; updatedAt: string }
interface Page { items: Omit<Stored, "value">[]; nextCursor: string | null }
interface Exported { format: string; functionId: string; environment: string; count: number; totalBytes: number; items: Stored[] }

function seed(sqlite: DatabaseSync) {
  const statement = sqlite.prepare("INSERT INTO functions (id, owner_id, name, draft_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const [id, owner] of [["alice-one", "alice"], ["alice-two", "alice"], ["bob-one", "bob"]]) {
    statement.run(id, owner, id, "export function handler(){return null}", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  }
}
function fixture(filename = ":memory:") {
  const sqlite = openDatabase(filename);
  migrate(sqlite, resolve("drizzle"));
  seed(sqlite);
  const db = sqliteAdapter(sqlite);
  const store = (overrides: Partial<StorageScope> = {}) => createStorageService(db, { ownerId: "alice", functionId: "alice-one", environment: "test", ...overrides });
  const send = (request: StorageRequest, overrides: Partial<StorageScope> = {}) => store(overrides).dispatch(request);
  return { sqlite, db, store, send };
}
async function rejected(promise: Promise<unknown>, code: string, status?: number) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof StorageError);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}
function assertFailure(result: PromiseSettledResult<unknown>, code: string) {
  assert.equal(result.status, "rejected");
  if (result.status === "rejected") {
    assert.ok(result.reason instanceof StorageError);
    assert.equal(result.reason.code, code);
  }
}

test("storage CRUD distinguishes missing keys from JSON null and returns bounded metadata", async () => {
  const { sqlite, send, store } = fixture();
  try {
    assert.equal(await send({ op: "get", key: "missing" }), null);
    assert.deepEqual(await store().stats(), { count: 0, totalBytes: 0 });
    const empty = await store().exportData() as unknown as Exported;
    assert.deepEqual(empty.items, []);
    const first = await send({ op: "set", key: "nullable", value: null }) as unknown as Written;
    assert.equal(first.bytes, 4);
    const read = await send({ op: "get", key: "nullable" }) as unknown as Stored;
    assert.equal(read.value, null);
    assert.equal(read.key, "nullable");
    assert.equal(read.revision, first.revision);
    assert.equal(read.createdAt, read.updatedAt);
    const payload = JSON.parse('{"__proto__":{"safe":true},"list":[0,false,"雪",null]}') as JsonValue;
    const next = await send({ op: "set", key: "nullable", value: payload }) as unknown as Written;
    assert.notEqual(next.revision, first.revision);
    assert.equal(next.bytes, Buffer.byteLength(JSON.stringify(payload), "utf8"));
    const updated = await send({ op: "get", key: "nullable" }) as unknown as Stored;
    assert.deepEqual(updated.value, payload);
    assert.equal(updated.createdAt, read.createdAt);
    assert.deepEqual(await store().stats(), { count: 1, totalBytes: next.bytes });
    const exported = await store().exportData() as unknown as Exported;
    assert.equal(exported.format, "cloudfn-data-export-v1");
    assert.equal(exported.functionId, "alice-one");
    assert.equal(exported.environment, "test");
    assert.equal(exported.count, 1);
    assert.equal(exported.totalBytes, next.bytes);
    assert.deepEqual(exported.items, [updated]);
    assert.equal(await send({ op: "delete", key: "nullable" }), true);
    assert.equal(await send({ op: "delete", key: "nullable" }), false);
    assert.deepEqual(await store().stats(), { count: 0, totalBytes: 0 });
  } finally { sqlite.close(); }
});

test("storage values and revision tokens survive closing and reopening the database", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-storage-restart-"));
  const filename = join(directory, "cloudfn.sqlite");
  let sqlite: DatabaseSync | undefined;
  try {
    const initial = fixture(filename);
    sqlite = initial.sqlite;
    const written = await initial.send({ op: "set", key: "persisted", value: { count: 7 } }) as unknown as Written;
    sqlite.close();
    sqlite = openDatabase(filename);
    migrate(sqlite, resolve("drizzle"));
    const reopened = createStorageService(sqliteAdapter(sqlite), { ownerId: "alice", functionId: "alice-one", environment: "test" });
    const data = await reopened.dispatch({ op: "get", key: "persisted" }) as unknown as Stored;
    assert.deepEqual(data.value, { count: 7 });
    assert.equal(data.revision, written.revision);
    assert.equal(data.bytes, written.bytes);
    await reopened.dispatch({ op: "set", key: "persisted", value: { count: 8 }, ifRevision: written.revision });
  } finally {
    sqlite?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("owner, function and environment form independent namespaces for all operations", async () => {
  const { sqlite, send, store, db } = fixture();
  try {
    const scopes: Partial<StorageScope>[] = [{}, { environment: "production" }, { functionId: "alice-two" }, { ownerId: "bob", functionId: "bob-one" }];
    for (let i = 0; i < scopes.length; i++) await send({ op: "set", key: "same-key", value: i }, scopes[i]);
    for (let i = 0; i < scopes.length; i++) {
      assert.equal((await send({ op: "get", key: "same-key" }, scopes[i]) as unknown as Stored).value, i);
      assert.deepEqual(await store(scopes[i]).stats(), { count: 1, totalBytes: 1 });
      assert.equal((await store(scopes[i]).exportData() as unknown as Exported).items[0].value, i);
      assert.equal((await send({ op: "list" }, scopes[i]) as unknown as Page).items.length, 1);
    }
    for (const inaccessible of [{ ownerId: "bob" }, { functionId: "does-not-exist" }]) {
      for (const request of [{ op: "get", key: "same-key" }, { op: "set", key: "same-key", value: 999 }, { op: "delete", key: "same-key" }, { op: "list" }] as StorageRequest[]) {
        await rejected(send(request, inaccessible), "STORAGE_NAMESPACE_NOT_FOUND", 404);
      }
      await rejected(store(inaccessible).stats(), "STORAGE_NAMESPACE_NOT_FOUND", 404);
      await rejected(store(inaccessible).exportData(), "STORAGE_NAMESPACE_NOT_FOUND", 404);
    }
    await rejected(send({ op: "get", key: "same-key", ownerId: "bob" } as StorageRequest), "STORAGE_INVALID_REQUEST", 400);
    const mutable: StorageScope = { ownerId: "alice", functionId: "alice-one", environment: "test" };
    const captured = createStorageService(db, mutable);
    mutable.ownerId = "bob";
    mutable.functionId = "bob-one";
    assert.equal((await captured.dispatch({ op: "get", key: "same-key" }) as unknown as Stored).value, 0);
    assert.throws(() => sqlite.prepare("UPDATE functions SET owner_id = ? WHERE id = ?").run("mallory", "alice-one"), /STORAGE_IMMUTABLE_NAMESPACE/);
  } finally { sqlite.close(); }
});

test("conditional create, update and delete are atomic and revisions prevent delete/recreate ABA", async () => {
  const { sqlite, send } = fixture();
  try {
    const first = await send({ op: "set", key: "counter", value: 0, ifRevision: null }) as unknown as Written;
    await rejected(send({ op: "set", key: "counter", value: 99, ifRevision: null }), "STORAGE_CONFLICT", 409);
    await rejected(send({ op: "set", key: "missing", value: 99, ifRevision: first.revision }), "STORAGE_CONFLICT", 409);
    const updates = await Promise.allSettled([1, 2].map(value => send({ op: "set", key: "counter", value, ifRevision: first.revision })));
    assert.equal(updates.filter(result => result.status === "fulfilled").length, 1);
    assertFailure(updates.find(result => result.status === "rejected")!, "STORAGE_CONFLICT");
    const current = await send({ op: "get", key: "counter" }) as unknown as Stored;
    assert.notEqual(current.revision, first.revision);
    await rejected(send({ op: "delete", key: "counter", ifRevision: first.revision }), "STORAGE_CONFLICT", 409);
    assert.equal(await send({ op: "delete", key: "counter", ifRevision: current.revision }), true);
    await rejected(send({ op: "delete", key: "counter", ifRevision: current.revision }), "STORAGE_CONFLICT", 409);
    const recreated = await send({ op: "set", key: "counter", value: 3, ifRevision: null }) as unknown as Written;
    assert.notEqual(recreated.revision, first.revision);
    assert.notEqual(recreated.revision, current.revision);
    await rejected(send({ op: "set", key: "counter", value: 999, ifRevision: first.revision }), "STORAGE_CONFLICT", 409);
    await rejected(send({ op: "delete", key: "counter", ifRevision: current.revision }), "STORAGE_CONFLICT", 409);
    assert.equal((await send({ op: "get", key: "counter" }) as unknown as Stored).value, 3);
    await rejected(send({ op: "delete", key: "counter", ifRevision: null }), "STORAGE_INVALID_REVISION", 400);
    await rejected(send({ op: "set", key: "counter", value: 4, ifRevision: "" }), "STORAGE_INVALID_REVISION", 400);
    await rejected(send({ op: "set", key: "counter", value: 4, ifRevision: "x".repeat(129) }), "STORAGE_INVALID_REVISION", 400);
  } finally { sqlite.close(); }
});

test("list treats prefixes literally, paginates without duplicates and binds cursors to scope and prefix", async () => {
  const { sqlite, send } = fixture();
  try {
    const keys = ["%_p%", "%_pa", "%_pb", "%xp", "A", "a", "雪_1", "雪_2", "雪%3", "🌱x", "quote' OR 1=1 --", "back\\slash"];
    for (const key of keys) await send({ op: "set", key, value: key });
    const seen: string[] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    do {
      const page = await send({ op: "list", prefix: "%_p", limit: 1, cursor }) as unknown as Page;
      assert.equal(page.items.length, 1);
      assert.equal(Object.hasOwn(page.items[0], "value"), false);
      seen.push(page.items[0].key);
      cursor = page.nextCursor;
      firstCursor ??= cursor;
    } while (cursor);
    assert.deepEqual(seen, ["%_p%", "%_pa", "%_pb"]);
    assert.ok(firstCursor);
    for (const scope of [{ functionId: "alice-two" }, { environment: "production" as const }, { ownerId: "bob", functionId: "bob-one" }]) {
      await rejected(send({ op: "list", prefix: "%_p", cursor: firstCursor }, scope), "STORAGE_INVALID_CURSOR", 400);
    }
    await rejected(send({ op: "list", prefix: "%", cursor: firstCursor }), "STORAGE_INVALID_CURSOR", 400);
    for (const invalid of ["", "%%%", "x".repeat(2_049), firstCursor + "=", btoa("[]")]) {
      await rejected(send({ op: "list", prefix: "%_p", cursor: invalid }), "STORAGE_INVALID_CURSOR", 400);
    }
    assert.deepEqual((await send({ op: "list", prefix: "A" }) as unknown as Page).items.map(row => row.key), ["A"]);
    assert.deepEqual((await send({ op: "list", prefix: "雪_" }) as unknown as Page).items.map(row => row.key), ["雪_1", "雪_2"]);
    assert.deepEqual(await send({ op: "list", prefix: "nothing" }), { items: [], nextCursor: null });
    assert.equal((await send({ op: "get", key: "quote' OR 1=1 --" }) as unknown as Stored).value, "quote' OR 1=1 --");
    for (const limit of [0, -1, 51, 1.5, NaN, "2"]) await rejected(send({ op: "list", limit } as StorageRequest), "STORAGE_INVALID_REQUEST", 400);
    for (let i = 0; i < 52; i++) await send({ op: "set", key: `page-${String(i).padStart(2, "0")}`, value: i });
    const page = await send({ op: "list", prefix: "page-" }) as unknown as Page;
    assert.equal(page.items.length, 50);
    assert.ok(page.nextCursor);
    const tail = await send({ op: "list", prefix: "page-", cursor: page.nextCursor }) as unknown as Page;
    assert.deepEqual(tail.items.map(row => row.key), ["page-50", "page-51"]);
    assert.equal(tail.nextCursor, null);
  } finally { sqlite.close(); }
});

test("host validation measures UTF-8 JSON bytes and rejects non-JSON values without coercion", async () => {
  const { sqlite, send } = fixture();
  try {
    const utf8Key = "é".repeat(128);
    await send({ op: "set", key: utf8Key, value: false });
    for (const key of ["", "é".repeat(129), "🌱".repeat(65), "a\0b", "\ud800"]) await rejected(send({ op: "get", key }), "STORAGE_INVALID_KEY", 400);
    await rejected(send({ op: "list", prefix: "a\0" }), "STORAGE_INVALID_KEY", 400);
    await rejected(send({ op: "list", prefix: null } as unknown as StorageRequest), "STORAGE_INVALID_KEY", 400);
    for (const value of ["x".repeat(32_766), "雪".repeat(10_922), "\n".repeat(16_383)]) {
      const written = await send({ op: "set", key: "boundary", value }) as unknown as Written;
      assert.equal(written.bytes, 32_768);
    }
    for (const value of ["x".repeat(32_767), "雪".repeat(10_923), "🌱".repeat(8_192)]) await rejected(send({ op: "set", key: "boundary", value }), "STORAGE_VALUE_TOO_LARGE", 413);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const sparse = Array(2);
    const extraArray = Object.assign([1], { extra: 2 });
    let getterCalls = 0;
    const getter = Object.defineProperty({}, "secret", { enumerable: true, get() { getterCalls++; return 1; } });
    const nonEnumerable = Object.defineProperty({}, "hidden", { value: 1 });
    const invalid: unknown[] = [undefined, NaN, Infinity, -Infinity, BigInt(1), Symbol("x"), () => 1, new Date(), new Map(), /x/, { missing: undefined }, [undefined], sparse, cycle, { toJSON: () => 1 }, getter, nonEnumerable, extraArray, "\ud800"];
    for (const value of invalid) await rejected(send({ op: "set", key: "invalid", value } as StorageRequest), "STORAGE_INVALID_VALUE", 400);
    assert.equal(getterCalls, 0);
    let nested: JsonValue = 0;
    for (let i = 0; i < 64; i++) nested = [nested];
    await send({ op: "set", key: "depth", value: nested });
    await rejected(send({ op: "set", key: "depth", value: [nested] }), "STORAGE_INVALID_VALUE", 400);
    const dense = Array.from({ length: 16_383 }, () => 0);
    assert.equal((await send({ op: "set", key: "dense", value: dense }) as unknown as Written).bytes, 32_767);
    await rejected(send({ op: "set", key: "dense", value: [...dense, 0] }), "STORAGE_VALUE_TOO_LARGE", 413);
    assert.equal(await send({ op: "get", key: "invalid" }), null);
  } finally { sqlite.close(); }
});

test("operation budget is enforced by the host and close prevents later work", async () => {
  const { sqlite, db, store, send } = fixture();
  try {
    const budget = store();
    await rejected(budget.dispatch({ op: "get", key: "" }), "STORAGE_INVALID_KEY", 400);
    for (let i = 1; i < 20; i++) assert.equal(await budget.dispatch({ op: "get", key: "missing" }), null);
    await rejected(budget.dispatch({ op: "get", key: "missing" }), "STORAGE_OPERATION_LIMIT", 429);
    assert.equal(await send({ op: "get", key: "missing" }), null);
    const closed = store();
    closed.close();
    closed.close();
    await rejected(closed.dispatch({ op: "set", key: "late", value: true }), "STORAGE_CLOSED", 409);
    await rejected(closed.stats(), "STORAGE_CLOSED", 409);
    await rejected(closed.exportData(), "STORAGE_CLOSED", 409);
    assert.equal(await send({ op: "get", key: "late" }), null);

    let queries = 0;
    const tracked: SqlDatabase = { ...db, async all<T>(sql: string, params?: SqlValue[]) { queries++; return db.all<T>(sql, params); } };
    const hashing = createStorageService(tracked, { ownerId: "alice", functionId: "alice-one", environment: "test" });
    const pendingList = hashing.dispatch({ op: "list" });
    hashing.close();
    await rejected(pendingList, "STORAGE_CLOSED", 409);
    assert.equal(queries, 0, "an operation paused before SQL must not start SQL after close");

    let release!: () => void;
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    let committed!: () => void;
    const committedGate = new Promise<void>(resolveGate => { committed = resolveGate; });
    const delayed: SqlDatabase = { ...db, async first<T>(sql: string, params?: SqlValue[]) {
      const value = await db.first<T>(sql, params);
      committed();
      await gate;
      return value;
    } };
    const running = createStorageService(delayed, { ownerId: "alice", functionId: "alice-one", environment: "test" });
    const alreadySubmitted = running.dispatch({ op: "set", key: "committed", value: true });
    await committedGate;
    running.close();
    release();
    await rejected(alreadySubmitted, "STORAGE_CLOSED", 409);
    assert.equal((await send({ op: "get", key: "committed" }) as unknown as Stored).value, true, "a committed write cannot be retroactively cancelled");
    await rejected(running.dispatch({ op: "set", key: "after-close", value: true }), "STORAGE_CLOSED", 409);
    assert.equal(await send({ op: "get", key: "after-close" }), null);
  } finally { sqlite.close(); }
});

test("database errors are translated without SQL, paths or host messages", async () => {
  const { sqlite, db } = fixture();
  try {
    const leaking: SqlDatabase = { ...db, async first() { throw new Error("SELECT * FROM function_data; /private/token SECRET"); } };
    const service = createStorageService(leaking, { ownerId: "alice", functionId: "alice-one", environment: "test" });
    await assert.rejects(service.dispatch({ op: "get", key: "x" }), (error: unknown) => {
      assert.ok(error instanceof StorageError);
      assert.equal(error.code, "STORAGE_UNAVAILABLE");
      assert.equal(error.status, 503);
      assert.doesNotMatch(error.message, /SELECT|function_data|private|SECRET/);
      return true;
    });
  } finally { sqlite.close(); }
});

test("RESTRICT blocks deleting functions with data and removed namespaces cannot receive orphan writes", async () => {
  const { sqlite, send, store, db } = fixture();
  try {
    await send({ op: "set", key: "test-key", value: 1 });
    await send({ op: "set", key: "live-key", value: 2 }, { environment: "production" });
    const remove = sqlite.prepare("DELETE FROM functions WHERE id = ? AND owner_id = ?");
    assert.throws(() => remove.run("alice-one", "alice"), /FOREIGN KEY/);
    await send({ op: "delete", key: "test-key" });
    assert.throws(() => remove.run("alice-one", "alice"), /FOREIGN KEY/);
    await send({ op: "delete", key: "live-key" }, { environment: "production" });
    const existingCapability = store();
    remove.run("alice-one", "alice");
    await rejected(existingCapability.dispatch({ op: "set", key: "orphan", value: true }), "STORAGE_NAMESPACE_NOT_FOUND", 404);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM function_data WHERE function_id = ?").get("alice-one")?.count, 0);

    let deleted = false;
    const racing: SqlDatabase = { ...db, async first<T>(sql: string, params?: SqlValue[]) {
      if (!deleted && sql.startsWith("INSERT INTO function_data")) {
        deleted = true;
        remove.run("alice-two", "alice");
      }
      return db.first<T>(sql, params);
    } };
    const raced = createStorageService(racing, { ownerId: "alice", functionId: "alice-two", environment: "test" });
    await rejected(raced.dispatch({ op: "set", key: "racing-orphan", value: 1 }), "STORAGE_NAMESPACE_NOT_FOUND", 404);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM function_data").get()?.count, 0);
    const insert = sqlite.prepare("INSERT INTO function_data (owner_id,function_id,environment,key,value_json,revision,bytes,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)");
    assert.throws(() => insert.run("alice", "bob-one", "test", "foreign", "0", crypto.randomUUID(), 1, "now", "now"), /STORAGE_NAMESPACE_NOT_FOUND/);
    assert.throws(() => insert.run("alice", "deleted", "test", "orphan", "0", crypto.randomUUID(), 1, "now", "now"), /STORAGE_NAMESPACE_NOT_FOUND/);
  } finally { sqlite.close(); }
});

const quotaWorker = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { randomUUID } = require("node:crypto");
const db = new DatabaseSync(workerData.filename);
db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;");
const barrier = new Int32Array(workerData.barrier);
const insert = db.prepare("INSERT INTO function_data (owner_id,function_id,environment,key,value_json,revision,bytes,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)");
const value = workerData.bytes === 32768 ? JSON.stringify("x".repeat(32766)) : "0";
parentPort.postMessage({ ready: true });
Atomics.wait(barrier, 0, 0);
let accepted = 0, quota = 0;
const errors = [];
for (let i = 0; i < workerData.attempts; i++) {
  try {
    insert.run("alice", i % 2 ? "alice-one" : "alice-two", workerData.number % 2 ? "test" : "production", "w" + workerData.number + "-" + i, value, randomUUID(), workerData.bytes, "now", "now");
    accepted++;
  } catch (error) {
    if (error.message.includes("STORAGE_QUOTA_EXCEEDED")) quota++;
    else errors.push(error.message);
  }
}
db.close();
parentPort.postMessage({ accepted, quota, errors });
`;
async function concurrentQuota(filename: string, bytes: number, attempts: number) {
  const barrier = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  const ready: Promise<void>[] = [];
  const results: Promise<{ accepted: number; quota: number; errors: string[] }>[] = [];
  for (let number = 0; number < 4; number++) {
    const worker = new Worker(quotaWorker, { eval: true, workerData: { filename, bytes, attempts, number, barrier } });
    workers.push(worker);
    let markReady!: () => void;
    let failReady!: (error: Error) => void;
    ready.push(new Promise<void>((resolveReady, rejectReady) => { markReady = resolveReady; failReady = rejectReady; }));
    results.push(new Promise((resolveResult, rejectResult) => {
      worker.on("message", message => {
        if (message.ready) markReady();
        else resolveResult(message);
      });
      worker.on("error", error => { failReady(error); rejectResult(error); });
      worker.on("exit", code => { if (code) { const error = new Error(`Quota worker exited ${code}`); failReady(error); rejectResult(error); } });
    }));
  }
  try {
    await Promise.all(ready);
    Atomics.store(new Int32Array(barrier), 0, 1);
    Atomics.notify(new Int32Array(barrier), 0);
    const settled = await Promise.all(results);
    for (const result of settled) assert.deepEqual(result.errors, []);
    return settled.reduce((sum, result) => ({ accepted: sum.accepted + result.accepted, quota: sum.quota + result.quota }), { accepted: 0, quota: 0 });
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
}

test("account key quotas remain atomic across four concurrent SQLite connections", { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-storage-keys-"));
  const filename = join(directory, "cloudfn.sqlite");
  const { sqlite, send } = fixture(filename);
  try {
    assert.deepEqual(await concurrentQuota(filename, 1, 600), { accepted: 2_000, quota: 400 });
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM function_data WHERE owner_id = ?").get("alice")?.count, STORAGE_LIMITS.accountKeys);
    const overflow = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => send({ op: "set", key: `overflow-${index}`, value: 0 })));
    overflow.forEach(result => assertFailure(result, "STORAGE_QUOTA_EXCEEDED"));
    await send({ op: "set", key: "other-owner", value: 0 }, { ownerId: "bob", functionId: "bob-one" });
    const existing = sqlite.prepare("SELECT function_id AS functionId, environment, key, revision FROM function_data WHERE owner_id = ? LIMIT 1").get("alice") as { functionId: string; environment: "test" | "production"; key: string; revision: string };
    const scope = { functionId: existing.functionId, environment: existing.environment };
    await rejected(send({ op: "set", key: existing.key, value: 1, ifRevision: null }, scope), "STORAGE_CONFLICT", 409);
    await rejected(send({ op: "set", key: existing.key, value: 1, ifRevision: "stale" }, scope), "STORAGE_CONFLICT", 409);
    await send({ op: "set", key: existing.key, value: 1 }, scope);
    await send({ op: "delete", key: existing.key }, scope);
    const race = await Promise.allSettled(["last-a", "last-b"].map(key => send({ op: "set", key, value: 0 })));
    assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
    assertFailure(race.find(result => result.status === "rejected")!, "STORAGE_QUOTA_EXCEEDED");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM function_data WHERE owner_id = ?").get("alice")?.count, 2_000);
  } finally { sqlite.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("account byte quotas are atomic and replacement charges only its byte delta", { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloudfn-storage-bytes-"));
  const filename = join(directory, "cloudfn.sqlite");
  const { sqlite, send } = fixture(filename);
  try {
    assert.deepEqual(await concurrentQuota(filename, 32_768, 100), { accepted: 320, quota: 80 });
    const total = () => sqlite.prepare("SELECT SUM(bytes) AS bytes FROM function_data WHERE owner_id = ?").get("alice")?.bytes;
    assert.equal(total(), STORAGE_LIMITS.accountBytes);
    const existing = sqlite.prepare("SELECT function_id AS functionId, environment, key FROM function_data WHERE owner_id = ? LIMIT 1").get("alice") as { functionId: string; environment: "test" | "production"; key: string };
    const scope = { functionId: existing.functionId, environment: existing.environment };
    await send({ op: "set", key: existing.key, value: "z".repeat(32_766) }, scope);
    assert.equal(total(), STORAGE_LIMITS.accountBytes);
    await rejected(send({ op: "set", key: "too-much", value: 0 }), "STORAGE_QUOTA_EXCEEDED", 413);
    await rejected(send({ op: "set", key: existing.key, value: 0, ifRevision: null }, scope), "STORAGE_CONFLICT", 409);
    const small = await send({ op: "set", key: existing.key, value: 0 }, scope) as unknown as Written;
    await send({ op: "set", key: "reclaimed", value: "y".repeat(32_765) });
    assert.equal(total(), STORAGE_LIMITS.accountBytes);
    await rejected(send({ op: "set", key: existing.key, value: true, ifRevision: small.revision }, scope), "STORAGE_QUOTA_EXCEEDED", 413);
    const unchanged = await send({ op: "get", key: existing.key }, scope) as unknown as Stored;
    assert.equal(unchanged.value, 0);
    assert.equal(unchanged.revision, small.revision);
    assert.equal(total(), STORAGE_LIMITS.accountBytes);
    await send({ op: "delete", key: "reclaimed" });
    await send({ op: "set", key: "capacity-reused", value: "q".repeat(32_765) });
    assert.equal(total(), STORAGE_LIMITS.accountBytes);
  } finally { sqlite.close(); rmSync(directory, { recursive: true, force: true }); }
});
