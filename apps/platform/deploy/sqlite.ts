import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqlDatabase, SqlValue } from "../lib/database";

export function openDatabase(filename: string): DatabaseSync {
  if (filename !== ":memory:") mkdirSync(dirname(resolve(filename)), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(filename);
  database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  if (filename !== ":memory:") chmodSync(filename, 0o600);
  return database;
}

/** Source migrations are trusted application files. Never execute uploaded SQL. */
export function migrate(database: DatabaseSync, directory: string): void {
  database.exec(`CREATE TABLE IF NOT EXISTS _cloudfn_migrations (
    name TEXT PRIMARY KEY NOT NULL,
    sha256 TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const files = readdirSync(directory).filter(name => /^\d.*\.sql$/.test(name)).sort();
  if (!files.length) throw new Error("No database migrations found. Generate and include drizzle/*.sql before starting.");
  for (const name of files) {
    const sql = readFileSync(resolve(directory, name), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const applied = database.prepare("SELECT sha256 FROM _cloudfn_migrations WHERE name = ?").get(name);
    if (applied) {
      if (applied.sha256 !== checksum) throw new Error(`Applied migration changed: ${name}`);
      continue;
    }
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(sql);
      database.prepare("INSERT INTO _cloudfn_migrations (name, sha256, applied_at) VALUES (?, ?, ?)")
        .run(name, checksum, new Date().toISOString());
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
}

export function sqliteAdapter(database: DatabaseSync): SqlDatabase {
  return {
    async all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
      return database.prepare(sql).all(...params) as T[];
    },
    async first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
      return (database.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    async run(sql: string, params: SqlValue[] = []): Promise<{ changes: number }> {
      return { changes: Number(database.prepare(sql).run(...params).changes) };
    },
    async batch(statements: { sql: string; params?: SqlValue[] }[]): Promise<void> {
      database.exec("BEGIN IMMEDIATE");
      try {
        for (const { sql, params = [] } of statements) database.prepare(sql).run(...params);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
