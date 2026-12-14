import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import type { SqlDatabase, SqlStatement, SqlValue } from "../lib/database";
import type { FileObjectInfo, FileObjectStore, FilePutOptions, StoredFileObject } from "../lib/file-store";
import { FILE_LIMITS, FileError, type FileRequest, type FileScope } from "../lib/file-types";
import { createFileReader, createFileService, fileStats, getFileRow, getUpload, reconcileFiles, uploadBytes } from "../lib/file-service";
import { migrate, openDatabase, sqliteAdapter } from "../deploy/sqlite";

const scope: FileScope = { ownerId: "alice", functionId: "alice-one", environment: "test" };
const bytes = (value = "hello") => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(value)); controller.close(); } });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; };
type Session = Awaited<ReturnType<typeof getUpload>> & { reused?: boolean };
const input = (extra: Partial<FileRequest> = {}): FileRequest => ({ op: "createUpload", name: "document.txt", size: 5, requestId: crypto.randomUUID(), ...extra });
const errorCode = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => error instanceof FileError && error.code === code);

class MemoryStore implements FileObjectStore {
  readonly kind = "test" as const;
  readonly objects = new Map<string, { value: Uint8Array; sealed: boolean }>();
  readonly calls: string[] = [];
  before?: (method: string) => Promise<void>;
  private info(key: string): FileObjectInfo | null {
    const object = this.objects.get(key);
    return object ? { size: object.value.length, etag: "memory", ...(object.sealed ? { sealed: true } : {}) } : null;
  }
  private async start(method: string) { this.calls.push(method); await this.before?.(method); }
  async putNew(key: string, body: ReadableStream<Uint8Array>, options: FilePutOptions): Promise<FileObjectInfo> {
    await this.start("putNew");
    const value = new Uint8Array(await new Response(body).arrayBuffer());
    assert.equal(value.length, options.size);
    if (this.objects.has(key)) throw new FileError(409, "FILE_CONFLICT", "exists");
    this.objects.set(key, { value, sealed: false });
    return this.info(key)!;
  }
  async head(key: string) { await this.start("head"); return this.info(key); }
  async get(key: string): Promise<StoredFileObject | null> {
    await this.start("get");
    const object = this.objects.get(key);
    if (!object || object.sealed) return null;
    return { ...this.info(key)!, body: new ReadableStream({ start(controller) { controller.enqueue(object.value); controller.close(); } }) };
  }
  async delete(key: string) { await this.start("delete"); this.objects.delete(key); }
  async seal(key: string) {
    await this.start("seal");
    if (!this.objects.has(key)) this.objects.set(key, { value: new Uint8Array(), sealed: true });
    return this.info(key)!;
  }
}

interface DbCall { method: keyof SqlDatabase; sql: string }
function observeDatabase(db: SqlDatabase, hooks: { before?: (call: DbCall) => Promise<void>; after?: (call: DbCall) => Promise<void> } = {}) {
  const calls: DbCall[] = [];
  async function call<T>(entry: DbCall, operation: () => Promise<T>) {
    calls.push(entry);
    await hooks.before?.(entry);
    const result = await operation();
    await hooks.after?.(entry);
    return result;
  }
  const observed: SqlDatabase = {
    all: <T>(sql: string, params?: SqlValue[]) => call({ method: "all", sql }, () => db.all<T>(sql, params)),
    first: <T>(sql: string, params?: SqlValue[]) => call({ method: "first", sql }, () => db.first<T>(sql, params)),
    run: (sql, params) => call({ method: "run", sql }, () => db.run(sql, params)),
    batch: (statements: SqlStatement[]) => call({ method: "batch", sql: statements.map(statement => statement.sql).join("\n") }, () => db.batch(statements)),
  };
  return { db: observed, calls };
}

function fixture() {
  const sqlite = openDatabase(":memory:");
  migrate(sqlite, resolve("drizzle"));
  const insert = sqlite.prepare("INSERT INTO functions(id,owner_id,name,draft_code,created_at,updated_at) VALUES(?,?,?,?,?,?)");
  for (const [id, owner] of [["alice-one", "alice"], ["alice-two", "alice"], ["bob-one", "bob"]]) insert.run(id, owner, id, "export function handler(){return null}", new Date().toISOString(), new Date().toISOString());
  const db = sqliteAdapter(sqlite);
  const store = new MemoryStore();
  const service = createFileService(db, store, scope);
  const create = async (request = input(), capability = service) => await capability.dispatch(request) as Session;
  return { sqlite, db, store, service, create };
}

test("file capabilities create idempotent sessions and preserve the authenticated HTTP upload contract", async () => {
  const f = fixture();
  try {
    const request = input({ name: "e\u0301.txt", contentType: "text/plain" });
    const [first, replay] = await Promise.all([f.create(request), f.create(request)]);
    assert.equal(first.uploadId, replay.uploadId);
    assert.equal(first.fileId, replay.fileId);
    assert.equal(first.status, "pending");
    assert.equal(first.file!.name, "é.txt");
    assert.equal(first.file!.downloadPath, undefined);
    assert.equal(first.uploadUrl, `/api/functions/alice-one/files/uploads/${first.uploadId}/content?environment=test`);
    assert.equal((await fileStats(f.db, scope)).reservedBytes, 5);
    assert.equal(await f.service.dispatch({ op: "get", fileId: first.fileId }), null);
    await errorCode(f.create({ ...request, size: 6 }), "IDEMPOTENCY_CONFLICT");
    const session = await f.service.dispatch({ op: "getUpload", uploadId: first.uploadId }) as Session;
    assert.equal(session.status, "pending");
    await uploadBytes(f.db, f.store, scope, first.uploadId, bytes());
    assert.equal((await f.service.dispatch({ op: "getUpload", uploadId: first.uploadId }) as Session).status, "ready");
    await errorCode(f.service.dispatch({ op: "cancelUpload", uploadId: first.uploadId }), "FILE_CONFLICT");
    assert.equal((await fileStats(f.db, scope)).totalBytes, 5);
    const row = (await getFileRow(f.db, scope, first.fileId))!;
    const exposed = JSON.stringify(session);
    for (const privateValue of [row.objectKey, row.attemptId, '"ownerId"', '"objectKey"', '"fingerprint"']) assert.equal(exposed.includes(privateValue), false);
  } finally { f.service.close(); f.sqlite.close(); }
});

test("upload capabilities isolate account, function and environment and freeze their scope", async () => {
  const f = fixture();
  try {
    const suppliedScope = { ...scope };
    const own = createFileService(f.db, f.store, suppliedScope);
    const test = await f.create(input({ requestId: "same-request" }), own);
    await uploadBytes(f.db, f.store, scope, test.uploadId, bytes());
    suppliedScope.ownerId = "bob"; suppliedScope.functionId = "bob-one"; suppliedScope.environment = "production";
    assert.equal((await own.dispatch({ op: "getUpload", uploadId: test.uploadId }) as Session).fileId, test.fileId);
    for (const foreignScope of [{ ...scope, environment: "production" as const }, { ...scope, functionId: "alice-two" }, { ownerId: "bob", functionId: "bob-one", environment: "test" as const }]) {
      const foreign = createFileService(f.db, f.store, foreignScope);
      await errorCode(foreign.dispatch({ op: "getUpload", uploadId: test.uploadId }), "FILE_NOT_FOUND");
      await errorCode(foreign.dispatch({ op: "cancelUpload", uploadId: test.uploadId }), "FILE_NOT_FOUND");
      assert.equal(await foreign.dispatch({ op: "get", fileId: test.fileId }), null);
      const separate = await f.create(input({ requestId: "same-request" }), foreign);
      assert.notEqual(separate.uploadId, test.uploadId);
      await foreign.dispatch({ op: "cancelUpload", uploadId: separate.uploadId });
      foreign.close();
    }
    const wrongOwner = createFileService(f.db, f.store, { ...scope, ownerId: "bob" });
    await errorCode(wrongOwner.dispatch(input()), "FILE_NOT_FOUND");
    assert.equal((await getUpload(f.db, scope, test.uploadId)).status, "ready");
    own.close(); wrongOwner.close();
  } finally { f.service.close(); f.sqlite.close(); }
});

test("capabilities retain single-file limits, account upload slots and cancellation quota release", async () => {
  const f = fixture();
  try {
    await errorCode(f.create(input({ size: FILE_LIMITS.fileBytes + 1 })), "FILE_TOO_LARGE");
    for (const size of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) await errorCode(f.create(input({ size })), "FILE_INVALID_REQUEST");
    const first = await f.create();
    const otherScope = { ...scope, functionId: "alice-two", environment: "production" as const };
    const other = createFileService(f.db, f.store, otherScope);
    const second = await f.create(input({ size: 0 }), other);
    await errorCode(f.create(), "FILE_RATE_LIMIT");
    assert.deepEqual(await f.service.dispatch({ op: "cancelUpload", uploadId: first.uploadId }), { deleted: true, pending: false });
    assert.deepEqual(await f.service.dispatch({ op: "cancelUpload", uploadId: first.uploadId }), { deleted: true, pending: false });
    assert.equal((await f.create()).status, "pending");
    assert.equal((await getUpload(f.db, otherScope, second.uploadId)).status, "pending");
    other.close();
  } finally { f.service.close(); f.sqlite.close(); }
});

test("uploadsEnabled blocks only creation while existing session queries and cancellation remain usable", async () => {
  const f = fixture();
  try {
    const session = await f.create();
    const observed = observeDatabase(f.db);
    const options = { uploadsEnabled: false };
    const disabled = createFileService(observed.db, f.store, scope, options);
    options.uploadsEnabled = true;
    await errorCode(disabled.dispatch(input()), "FILE_UPLOADS_DISABLED");
    assert.equal(observed.calls.length, 0);
    assert.equal((await disabled.dispatch({ op: "getUpload", uploadId: session.uploadId }) as Session).status, "pending");
    assert.deepEqual(await disabled.dispatch({ op: "cancelUpload", uploadId: session.uploadId }), { deleted: true, pending: false });
    assert.equal((await fileStats(f.db, scope)).count, 0);
    disabled.close();
  } finally { f.service.close(); f.sqlite.close(); }
});

test("get/list remain metadata-only and createFileReader rejects all upload-session operations", async () => {
  const f = fixture();
  try {
    const session = await f.create();
    await uploadBytes(f.db, f.store, scope, session.uploadId, bytes());
    const reader = createFileReader(f.db, scope);
    const get: FileRequest = { op: "get", fileId: session.fileId };
    const list: FileRequest = { op: "list", prefix: "document", limit: 1 };
    assert.deepEqual(await f.service.dispatch(get), await reader.dispatch(get));
    assert.deepEqual(await f.service.dispatch(list), await reader.dispatch(list));
    for (const request of [input(), { op: "getUpload", uploadId: session.uploadId }, { op: "cancelUpload", uploadId: session.uploadId }] as FileRequest[]) await errorCode(reader.dispatch(request), "FILE_INVALID_REQUEST");
    reader.close();
    await errorCode(reader.dispatch(get), "FILE_CLOSED");
  } finally { f.service.close(); f.sqlite.close(); }
});

test("host file requests reject extra scope, prototypes, accessors, symbols and hidden fields without evaluating them", async () => {
  const f = fixture();
  try {
    let invoked = 0;
    const observed = observeDatabase(f.db);
    const service = createFileService(observed.db, f.store, scope);
    const requests = [
      { ...input(), ownerId: "bob" }, { ...input(), functionId: "alice-two" }, { ...input(), environment: "production" },
      { op: "list", status: "all" }, { op: "getUpload", uploadId: "upload_a", scope },
      Object.assign(Object.create({ extra: true }), input()),
      Object.defineProperty(input(), "name", { enumerable: true, get() { invoked++; return "bad"; } }),
      Object.defineProperty(input(), "op", { enumerable: true, get() { invoked++; return "createUpload"; } }),
      Object.defineProperty(input(), "name", { enumerable: false, value: "hidden" }),
      Object.defineProperty(input(), "ownerId", { enumerable: false, value: "bob" }),
      { ...input(), [Symbol("secret")]: true },
    ];
    for (const request of requests) await errorCode(service.dispatch(request as FileRequest), "FILE_INVALID_REQUEST");
    assert.equal(invoked, 0);
    assert.equal(observed.calls.length, 0);
    assert.deepEqual(await service.dispatch(Object.assign(Object.create(null), { op: "list" })), { items: [], nextCursor: null });
    service.close();
  } finally { f.service.close(); f.sqlite.close(); }
});

test("file capability snapshots request fields before asynchronous database work", async () => {
  const f = fixture();
  const entered = deferred(), release = deferred();
  try {
    let delayed = false;
    const observed = observeDatabase(f.db, { before: async () => { if (!delayed) { delayed = true; entered.resolve(); await release.promise; } } });
    const service = createFileService(observed.db, f.store, scope);
    const request = input({ name: "original.txt", requestId: "original" });
    const pending = service.dispatch(request);
    await entered.promise;
    request.name = "changed.txt"; request.requestId = "changed"; request.size = 900;
    release.resolve();
    const result = await pending as Session;
    assert.equal(result.file!.name, "original.txt");
    assert.equal(result.file!.size, 5);
    assert.equal((await f.create(input({ name: "original.txt", requestId: "original" }))).uploadId, result.uploadId);
    service.close();
  } finally { release.resolve(); f.service.close(); f.sqlite.close(); }
});

test("all file operations share a twenty-call host budget and closed capabilities perform no I/O", async () => {
  const f = fixture();
  try {
    const observed = observeDatabase(f.db);
    const service = createFileService(observed.db, f.store, scope);
    const session = await f.create(input(), service);
    for (let i = 1; i < 19; i++) await service.dispatch(i % 2 ? { op: "getUpload", uploadId: session.uploadId } : { op: "list" });
    await service.dispatch({ op: "cancelUpload", uploadId: session.uploadId });
    const count = observed.calls.length, storeCount = f.store.calls.length;
    await errorCode(service.dispatch({ op: "list" }), "FILE_OPERATION_LIMIT");
    service.close(); service.close();
    for (const request of [input(), { op: "getUpload", uploadId: session.uploadId }, { op: "cancelUpload", uploadId: session.uploadId }, { op: "list" }] as FileRequest[]) await errorCode(service.dispatch(request), "FILE_CLOSED");
    assert.equal(observed.calls.length, count);
    assert.equal(f.store.calls.length, storeCount);
  } finally { f.service.close(); f.sqlite.close(); }
});

test("close during an initial database read stops the remaining capability pipeline", async t => {
  for (const request of [input(), { op: "getUpload", uploadId: "upload_missing" }, { op: "cancelUpload", uploadId: "upload_missing" }, { op: "list" }] as FileRequest[]) {
    await t.test(request.op, async () => {
      const f = fixture(), entered = deferred(), release = deferred();
      try {
        const observed = observeDatabase(f.db, { before: async () => { entered.resolve(); await release.promise; } });
        const service = createFileService(observed.db, f.store, scope);
        const pending = service.dispatch(request);
        const rejected = errorCode(pending, "FILE_CLOSED");
        await entered.promise;
        service.close(); release.resolve();
        await rejected;
        assert.equal(observed.calls.length, 1);
        assert.equal(f.store.calls.length, 0);
        assert.equal((await fileStats(f.db, scope)).count, 0);
      } finally { release.resolve(); f.service.close(); f.sqlite.close(); }
    });
  }
});

test("close after an initialization rate write stops reservation while retaining the already submitted rate hit", async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  try {
    const observed = observeDatabase(f.db, { after: async call => {
      if (call.sql.startsWith("INSERT INTO rate_limits")) { entered.resolve(); await release.promise; }
    } });
    const service = createFileService(observed.db, f.store, scope);
    const rejected = errorCode(service.dispatch(input()), "FILE_CLOSED");
    await entered.promise;
    const atClose = observed.calls.length;
    service.close(); release.resolve();
    await rejected;
    assert.equal(observed.calls.length, atClose);
    assert.equal((await fileStats(f.db, scope)).count, 0);
    assert.equal(f.sqlite.prepare("SELECT hits FROM rate_limits WHERE key=?").get("file-init:alice")!.hits, 1);
  } finally { release.resolve(); f.service.close(); f.sqlite.close(); }
});

test("a reservation batch submitted before close may commit but cannot trigger duplicate lookup or later reads", async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  try {
    const observed = observeDatabase(f.db, { before: async call => {
      if (call.method === "batch") { entered.resolve(); await release.promise; }
    } });
    const service = createFileService(observed.db, f.store, scope);
    const request = input();
    const rejected = errorCode(service.dispatch(request), "FILE_CLOSED");
    await entered.promise;
    const atClose = observed.calls.length;
    service.close(); release.resolve();
    await rejected;
    assert.equal(observed.calls.length, atClose);
    assert.equal(f.store.calls.length, 0);
    assert.equal((await fileStats(f.db, scope)).count, 1);
    const recovered = await f.create(request);
    assert.equal(recovered.reused, true);
    assert.equal(recovered.status, "pending");
  } finally { release.resolve(); f.service.close(); f.sqlite.close(); }
});

test("a cancellation submitted before close stays durable without starting reconciliation", async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  try {
    const session = await f.create();
    const observed = observeDatabase(f.db, { after: async call => {
      if (call.method === "batch") { entered.resolve(); await release.promise; }
    } });
    const service = createFileService(observed.db, f.store, scope);
    const rejected = errorCode(service.dispatch({ op: "cancelUpload", uploadId: session.uploadId }), "FILE_CLOSED");
    await entered.promise;
    const atClose = observed.calls.length;
    service.close(); release.resolve();
    await rejected;
    assert.equal(observed.calls.length, atClose);
    assert.equal(f.store.calls.length, 0);
    assert.equal((await getUpload(f.db, scope, session.uploadId)).status, "deleting");
    assert.equal((await fileStats(f.db, scope)).reservedBytes, 5);
    await reconcileFiles(f.db, f.store, { ...scope, limit: 1 });
    assert.equal((await fileStats(f.db, scope)).count, 0);
  } finally { release.resolve(); f.service.close(); f.sqlite.close(); }
});

test("close while object storage is pending prevents every subsequent store or database submission", async t => {
  for (const method of ["head", "seal", "delete"]) await t.test(method, async () => {
    const f = fixture(), entered = deferred(), release = deferred();
    try {
      const session = await f.create();
      const row = (await getFileRow(f.db, scope, session.fileId))!;
      if (method === "seal") f.sqlite.prepare("UPDATE file_objects SET status='uploading',writer_done=0 WHERE id=?").run(session.fileId);
      if (method === "delete") f.store.objects.set(row.objectKey, { value: new TextEncoder().encode("hello"), sealed: false });
      f.store.before = async called => { if (called === method) { entered.resolve(); await release.promise; } };
      const observed = observeDatabase(f.db);
      const service = createFileService(observed.db, f.store, scope);
      const rejected = errorCode(service.dispatch({ op: "cancelUpload", uploadId: session.uploadId }), "FILE_CLOSED");
      await entered.promise;
      const dbAtClose = observed.calls.length, storeAtClose = f.store.calls.length;
      service.close(); release.resolve();
      await rejected;
      assert.equal(observed.calls.length, dbAtClose);
      assert.equal(f.store.calls.length, storeAtClose);
      assert.equal((await getUpload(f.db, scope, session.uploadId)).status, "deleting");
      assert.equal((await fileStats(f.db, scope)).reservedBytes, 5);
      if (method === "seal") assert.equal(f.store.objects.get(row.objectKey)!.sealed, true);
      if (method === "delete") assert.equal(f.store.objects.has(row.objectKey), false);
      f.store.before = undefined;
      await reconcileFiles(f.db, f.store, { ...scope, limit: 1 });
      assert.equal((await fileStats(f.db, scope)).count, 0);
    } finally { release.resolve(); f.service.close(); f.sqlite.close(); }
  });
});

test("file capabilities never expose provider credentials, object keys or raw database errors", async () => {
  const f = fixture();
  try {
    const secret = "AccessKey=do-not-expose; objects/private/account/file";
    const leaking: SqlDatabase = { ...f.db, async first() { throw new Error(secret); } };
    const service = createFileService(leaking, f.store, scope);
    await assert.rejects(service.dispatch(input()), error => {
      assert.ok(error instanceof FileError);
      assert.equal(error.code, "FILE_STORAGE_UNAVAILABLE");
      assert.equal(error.message.includes(secret), false);
      assert.equal("cause" in error, false);
      return true;
    });
    const session = await f.create();
    f.store.before = async () => { throw new Error(secret); };
    assert.deepEqual(await f.service.dispatch({ op: "cancelUpload", uploadId: session.uploadId }), { deleted: false, pending: true });
    const result = await f.service.dispatch({ op: "getUpload", uploadId: session.uploadId }) as Session;
    assert.equal(result.error!.code, "FILE_STORAGE_UNAVAILABLE");
    assert.equal(JSON.stringify(result).includes(secret), false);
    service.close();
  } finally { f.service.close(); f.sqlite.close(); }
});

test("ready metadata, lists and upload sessions each use one scope-bound database query", async () => {
  const f = fixture();
  try {
    const session = await f.create();
    await uploadBytes(f.db, f.store, scope, session.uploadId, bytes());
    const observed = observeDatabase(f.db);
    const service = createFileService(observed.db, f.store, scope);
    for (const request of [{ op: "get", fileId: session.fileId }, { op: "list" }, { op: "getUpload", uploadId: session.uploadId },
      { op: "get", fileId: "file_missing" }, { op: "list", prefix: "no-match" }] as FileRequest[]) {
      const before = observed.calls.length;
      await service.dispatch(request);
      assert.equal(observed.calls.length - before, 1, request.op);
      assert.match(observed.calls.at(-1)!.sql, /FROM functions f/);
    }
    const before = observed.calls.length;
    await errorCode(service.dispatch({ op: "getUpload", uploadId: "upload_missing" }), "FILE_NOT_FOUND");
    assert.equal(observed.calls.length - before, 1);
    service.close();
  } finally { f.service.close(); f.sqlite.close(); }
});

test("the joined upload lookup retains deleted sessions when their live file row is gone", async () => {
  const f = fixture();
  try {
    const request = input();
    const session = await f.create(request);
    await f.service.dispatch({ op: "cancelUpload", uploadId: session.uploadId });
    const observed = observeDatabase(f.db);
    const service = createFileService(observed.db, f.store, scope);
    const deleted = await service.dispatch({ op: "getUpload", uploadId: session.uploadId }) as Session;
    assert.equal(observed.calls.length, 1);
    assert.equal(deleted.status, "deleted");
    assert.equal(deleted.file, null);
    assert.equal(deleted.fileId, session.fileId);
    assert.equal((await f.create(request)).uploadId, session.uploadId);
    const foreign = createFileService(observed.db, f.store, { ...scope, environment: "production" });
    await errorCode(foreign.dispatch({ op: "getUpload", uploadId: session.uploadId }), "FILE_NOT_FOUND");
    service.close(); foreign.close();
  } finally { f.service.close(); f.sqlite.close(); }
});

test("closing concurrent joined file reads rejects their results without new database or object operations", async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  try {
    const session = await f.create();
    await uploadBytes(f.db, f.store, scope, session.uploadId, bytes());
    let waiting = 0;
    const observed = observeDatabase(f.db, { before: async () => { if (++waiting === 3) entered.resolve(); await release.promise; } });
    const service = createFileService(observed.db, f.store, scope);
    const rejected = [{ op: "get", fileId: session.fileId }, { op: "list" }, { op: "getUpload", uploadId: session.uploadId }]
      .map(request => errorCode(service.dispatch(request as FileRequest), "FILE_CLOSED"));
    await entered.promise;
    const storeCalls = f.store.calls.length;
    service.close(); release.resolve();
    await Promise.all(rejected);
    assert.equal(observed.calls.length, 3);
    assert.equal(f.store.calls.length, storeCalls);
    assert.equal((await getUpload(f.db, scope, session.uploadId)).status, "ready");
  } finally { release.resolve(); f.service.close(); f.sqlite.close(); }
});
