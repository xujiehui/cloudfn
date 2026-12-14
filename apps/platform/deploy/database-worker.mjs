import { parentPort, workerData } from "node:worker_threads";
import { tsImport } from "tsx/esm/api";

// The database lives in its own thread so lock waits cannot block HTTP or
// the supervisor's execution deadlines. Only the trusted host sends SQL.
try {
  const { openDatabase, migrate, sqliteAdapter } = await tsImport("./sqlite.ts", import.meta.url);
  const database = openDatabase(workerData.filename);
  migrate(database, workerData.migrationDirectory);
  const adapter = sqliteAdapter(database);
  let closed = false;
  parentPort.on("message", async message => {
    const { id, operation } = message ?? {};
    if (!Number.isSafeInteger(id)) return;
    try {
      if (closed) throw new Error("DATABASE_CLOSED");
      let result;
      if (operation === "close") {
        closed = true;
        database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        database.close();
        result = null;
      } else if (operation === "batch") {
        await adapter.batch(message.statements);
        result = null;
      } else if (operation === "all" || operation === "first" || operation === "run") {
        result = await adapter[operation](message.sql, message.params);
      } else throw new Error("INVALID_DATABASE_OPERATION");
      parentPort.postMessage({ id, ok: true, result });
      if (closed) parentPort.close();
    } catch (error) {
      // Database diagnostics remain inside the trusted host. Service/storage
      // layers convert them to fixed public error messages.
      parentPort.postMessage({ id, ok: false, error: error instanceof Error ? error.message : "DATABASE_ERROR" });
    }
  });
  parentPort.postMessage({ ready: true });
} catch (error) {
  parentPort.postMessage({ ready: false, error: error instanceof Error ? error.message : "DATABASE_START_FAILED" });
  parentPort.close();
}
