import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { mkdtemp, copyFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { SqlDatabase, SqlStatement, SqlValue } from "../lib/database";
import type { FileObjectStore } from "../lib/file-store";
import type { InvocationPerformance } from "../lib/performance-types";
import { handleService, type ServiceDependencies } from "../lib/service";
import { migrate, openDatabase, sqliteAdapter } from "../deploy/sqlite";

interface Call { method: keyof SqlDatabase; statements: SqlStatement[] }
function fixture() {
  const sqlite = openDatabase(":memory:");
  migrate(sqlite, resolve("drizzle"));
  const raw = sqliteAdapter(sqlite), calls: Call[] = [];
  const record = (method: keyof SqlDatabase, sql: string, params?: SqlValue[]) => calls.push({ method, statements: [{ sql, params }] });
  const db: SqlDatabase = {
    first: <T>(sql: string, params?: SqlValue[]) => { record("first", sql, params); return raw.first<T>(sql, params); },
    all: <T>(sql: string, params?: SqlValue[]) => { record("all", sql, params); return raw.all<T>(sql, params); },
    run: (sql, params) => { record("run", sql, params); return raw.run(sql, params); },
    batch: statements => { calls.push({ method: "batch", statements }); return raw.batch(statements); },
  };
  for (const [id, owner, name, active] of [["alice-fn", "alice", "same-name", 1], ["bob-fn", "bob", "same-name", 1], ["draft-fn", "alice", "unpublished", null], ["missing-fn", "alice", "missing-version", 7]] as const) {
    sqlite.prepare("INSERT INTO functions(id,owner_id,name,draft_code,active_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
      .run(id, owner, name, "draft-must-not-be-loaded-by-production", active, "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
    if (active === 1) sqlite.prepare("INSERT INTO function_versions(id,function_id,version,code,created_at) VALUES(?,?,?,?,?)").run(id + "-v1", id, 1, owner + "-version-1", "2000-01-01T00:00:00.000Z");
  }
  const deps: ServiceDependencies = {
    db, ownerId: "alice", deploymentMode: "selfhost", validate: () => ({ valid: true }),
    execute: async input => ({ success: true, output: { code: input.code, environment: input.environment ?? "test" }, durationMs: 0, logs: [], logsTruncated: false,
      metrics: { clock: "monotonic", staticValidationMs: 0.1, handlerMs: 0.2, cleanupMs: 0.05, vmTotalMs: 0.5, validationCacheHit: false } }),
  };
  const call = async (path = "/f/same-name", method = "GET", body?: unknown, ownerId = "alice") => {
    const response = await handleService(new Request("https://performance.test" + path, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }), { ...deps, ownerId });
    return { status: response.status, headers: response.headers, body: await response.json() as any };
  };
  const insertLog = sqlite.prepare(`INSERT INTO invocations(id,function_id,owner_id,function_name,version,status,duration_ms,trigger,input,output,logs,created_at)
    VALUES(?,?,?,?,1,'success',0,'http','null','null','[]',?)`);
  const seed = (owner: "alice" | "bob", count: number, createdAt = "2000-01-01T00:00:00.000Z") => {
    const ids = Array.from({ length: count }, (_, index) => `${owner}-${String(index).padStart(5, "0")}`);
    sqlite.exec("BEGIN");
    try { for (const id of ids) insertLog.run(id, owner + "-fn", owner, "same-name", createdAt); sqlite.exec("COMMIT"); }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    return ids;
  };
  return { sqlite, db, calls, deps, call, seed };
}

test("production lookup uses one scoped join and a no-storage invocation makes exactly three database calls", async () => {
  const f = fixture();
  try {
    const response = await f.call();
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { code: "alice-version-1", environment: "production" });
    assert.deepEqual(f.calls.map(call => call.method), ["first", "run", "batch"]);
    assert.equal(f.calls.reduce((sum, call) => sum + call.statements.length, 0), 5);
    assert.match(f.calls[0].statements[0].sql, /LEFT JOIN function_versions/);
    assert.doesNotMatch(f.calls[0].statements[0].sql, /draft_code|invocation_count|description/);
    assert.deepEqual(f.calls[0].statements[0].params, ["alice", "same-name"]);
    assert.match(response.headers.get("server-timing")!, /db_calls;desc="3"/);
    assert.match(response.headers.get("server-timing")!, /db_statements;desc="5"/);
    const id = response.headers.get("x-cloudfn-invocation-id")!;
    const saved = JSON.parse(f.sqlite.prepare("SELECT performance FROM invocations WHERE id=?").get(id)!.performance as string) as InvocationPerformance;
    assert.deepEqual(saved.database, { calls: 2, statements: 2 });
    assert.equal(saved.capturedAt, "before-log");
    assert.equal(saved.completion, undefined);
  } finally { f.sqlite.close(); }
});

test("joined production lookup preserves owner separation, unavailable states, publish and rollback visibility", async () => {
  const f = fixture();
  try {
    assert.equal((await f.call("/f/same-name", "GET", undefined, "bob")).body.code, "bob-version-1");
    assert.equal((await f.call("/f/same-name", "GET", undefined, "charlie")).status, 404);
    assert.equal((await f.call("/f/unpublished")).status, 409);
    assert.equal((await f.call("/f/missing-version")).status, 503);
    const published = await f.call("/api/functions/alice-fn/publish", "POST", { code: "alice-version-2", expectedRevision: 0 });
    assert.equal(published.status, 201);
    assert.equal((await f.call()).body.code, "alice-version-2");
    assert.equal((await f.call("/api/functions/alice-fn/rollback", "POST", { version: 1 })).status, 200);
    const restored = await f.call();
    assert.equal(restored.body.code, "alice-version-1");
    assert.equal(restored.headers.get("x-cloudfn-version"), "1");
  } finally { f.sqlite.close(); }
});

test("debug performance is host-generated, persists before-log only and keeps legacy log performance null", async () => {
  const f = fixture();
  try {
    const [legacyId] = f.seed("alice", 1);
    f.deps.execute = async input => ({
      success: true, durationMs: 5, logs: [], logsTruncated: false,
      output: { environment: input.environment ?? "test", performance: { clock: "forged", database: { calls: -1 } }, metrics: { handlerMs: 9999 } },
      metrics: { clock: "monotonic", handlerMs: 2.125, vmTotalMs: 5, validationCacheHit: true, cleanupMs: Number.NaN,
        privateSql: "SELECT secret", privateToken: "do-not-store" } as never,
    });
    const response = await f.call("/api/functions/alice-fn/test", "POST", { event: { environment: "production" } });
    assert.equal(response.status, 200);
    assert.equal(response.body.invocation.output.environment, "test");
    const performance = response.body.invocation.performance as InvocationPerformance;
    assert.equal(performance.version, 1);
    assert.equal(performance.clock, "monotonic");
    assert.equal(performance.capturedAt, "before-log");
    assert.deepEqual(performance.database, { calls: 2, statements: 2 });
    assert.equal(performance.execution!.handlerMs, 2.125);
    assert.equal(performance.execution!.validationCacheHit, true);
    assert.equal(performance.execution!.cleanupMs, undefined);
    assert.equal(JSON.stringify(performance).includes("do-not-store"), false);
    assert.equal(JSON.stringify(performance).includes("SELECT secret"), false);
    for (const value of Object.values(performance.timings)) assert.ok(Number.isFinite(value) && value >= 0);
    assert.equal(performance.completion!.dbCalls, 3);
    assert.equal(performance.completion!.dbStatements, 5);
    assert.ok(performance.completion!.responseReadyMs >= performance.timings.beforeLogMs);
    assert.match(response.headers.get("server-timing")!, /log_commit;dur=/);
    assert.deepEqual(f.calls.map(call => call.method), ["first", "run", "batch"]);
    const rows = (await f.call("/api/logs")).body.logs;
    assert.equal(rows.find((row: { id: string }) => row.id === legacyId).performance, null);
    const history = rows.find((row: { id: string }) => row.id === response.body.invocation.id).performance as InvocationPerformance;
    assert.equal(history.capturedAt, "before-log");
    assert.equal(history.completion, undefined);
    assert.deepEqual(history.execution, performance.execution);
    const detail = await f.call("/api/functions/alice-fn");
    assert.equal(detail.body.logs.find((row: { id: string }) => row.id === legacyId).performance, null);
  } finally { f.sqlite.close(); }
});

test("performance counts real storage/file submissions and identifies the hosted coarse clock", async () => {
  const f = fixture();
  try {
    f.deps.deploymentMode = "hosted";
    f.deps.fileStore = { kind: "test", async head() { return null; }, async get() { return null; }, async delete() {},
      async putNew() { throw new Error("unused"); }, async seal() { throw new Error("unused"); } } satisfies FileObjectStore;
    f.deps.execute = async (_input, capabilities) => {
      await capabilities!.storage!({ op: "set", key: "counter", value: 1 });
      await capabilities!.storage!({ op: "get", key: "counter" });
      await capabilities!.files!({ op: "list" });
      return { success: true, output: null, durationMs: 0, logs: [], logsTruncated: false, metrics: { clock: "io-coarse" } };
    };
    const response = await f.call("/api/functions/alice-fn/test", "POST", { event: {} });
    const performance = response.body.invocation.performance as InvocationPerformance;
    assert.equal(performance.clock, "io-coarse");
    assert.equal(performance.execution!.clock, "io-coarse");
    assert.deepEqual(performance.database, { calls: 5, statements: 5 });
    assert.equal(performance.completion!.dbCalls, 6);
    assert.equal(performance.completion!.dbStatements, 8);
    assert.equal(f.calls.length, 6);
    assert.equal(f.calls.reduce((sum, call) => sum + call.statements.length, 0), 8);
  } finally { f.sqlite.close(); }
});

test("strict log retention uses covering-index range pruning and preserves timestamp/id ordering per owner", async t => {
  for (const count of [0, 10, 999, 1000, 1005]) await t.test(String(count), async child => {
    child.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-01T00:00:00.000Z") });
    const f = fixture();
    try {
      const timestamp = new Date().toISOString();
      const alice = f.seed("alice", count, timestamp), bob = f.seed("bob", 7, timestamp);
      const response = await f.call();
      assert.equal(response.status, 200);
      const id = response.headers.get("x-cloudfn-invocation-id")!;
      const actual = f.sqlite.prepare("SELECT id FROM invocations WHERE owner_id='alice' ORDER BY created_at DESC,id DESC").all().map(row => row.id);
      assert.deepEqual(actual, [...alice, id].sort().reverse().slice(0, 1000));
      assert.deepEqual(f.sqlite.prepare("SELECT id FROM invocations WHERE owner_id='bob' ORDER BY id").all().map(row => row.id), bob);
      const prune = f.calls.find(call => call.method === "batch")!.statements.find(statement => statement.sql.startsWith("DELETE FROM invocations"))!;
      const plan = f.sqlite.prepare("EXPLAIN QUERY PLAN " + prune.sql).all(...prune.params!).map(row => String(row.detail)).join("\n");
      assert.match(plan, /COVERING INDEX invocations_owner_created_id/);
      assert.match(plan, /created_at<\?/);
      assert.doesNotMatch(plan, /TEMP B-TREE|LIST SUBQUERY/);
    } finally { f.sqlite.close(); }
  });
});

test("failed invocations also expose host performance without a second logging write", async () => {
  const f = fixture();
  try {
    f.deps.execute = async () => ({ success: false, durationMs: 1, logs: [], logsTruncated: false,
      error: { code: "FILE_NOT_FOUND", message: "missing" }, metrics: { clock: "monotonic", vmTotalMs: 1 } });
    const response = await f.call();
    assert.equal(response.status, 404);
    assert.match(response.headers.get("server-timing")!, /db_calls;desc="3"/);
    assert.equal(f.calls.filter(call => call.method === "batch").length, 1);
    const row = f.sqlite.prepare("SELECT status,performance FROM invocations WHERE id=?").get(response.headers.get("x-cloudfn-invocation-id")!)!;
    assert.equal(row.status, "error");
    assert.equal(JSON.parse(row.performance as string).completion, undefined);
  } finally { f.sqlite.close(); }
});

test("appended performance and tenancy migrations preserve existing nullable legacy log records", async () => {
  const oldMigrations = await mkdtemp(resolve(tmpdir(), "cloudfn-before-performance-"));
  const sqlite = openDatabase(":memory:");
  try {
    const source = resolve("drizzle");
    const names = (await readdir(source)).filter(name => /^000[0-4]_.*\.sql$/.test(name));
    assert.equal(names.length, 5);
    await Promise.all(names.map(name => copyFile(resolve(source, name), resolve(oldMigrations, name))));
    migrate(sqlite, oldMigrations);
    sqlite.prepare("INSERT INTO functions(id,owner_id,name,draft_code,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("legacy-function", "alice", "legacy", "export function handler(){return 1}", "old", "old");
    sqlite.prepare("INSERT INTO invocations(id,function_id,owner_id,function_name,status,duration_ms,trigger,input,output,logs,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run("legacy-invocation", "legacy-function", "alice", "legacy", "success", 12, "http", '{"kept":true}', '"unchanged"', "[]", "old");
    assert.equal(sqlite.prepare("PRAGMA table_info(invocations)").all().some(column => column.name === "performance"), false);
    migrate(sqlite, source);
    const row = sqlite.prepare("SELECT owner_id,input,output,duration_ms,performance,tenant_id,actor_id,actor_type FROM invocations WHERE id='legacy-invocation'").get()!;
    assert.deepEqual({ ...row }, { owner_id: "alice", input: '{"kept":true}', output: '"unchanged"', duration_ms: 12, performance: null, tenant_id: null, actor_id: null, actor_type: null });
    const performance = sqlite.prepare("PRAGMA table_info(invocations)").all().find(column => column.name === "performance")!;
    assert.equal(performance.notnull, 0);
    assert.equal(performance.dflt_value, null);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM _cloudfn_migrations").get()!.n, 7);
    const indexes = sqlite.prepare("PRAGMA index_list(invocations)").all().map(index => index.name);
    assert.ok(indexes.includes("invocations_owner_created_id"));
    assert.equal(indexes.includes("invocations_owner_created"), false);
    migrate(sqlite, source);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM invocations").get()!.n, 1);
  } finally { sqlite.close(); await rm(oldMigrations, { recursive: true, force: true }); }
});
