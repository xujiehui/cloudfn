export type SqlValue = string | number | null;
export interface SqlStatement { sql: string; params?: SqlValue[] }
export interface SqlDatabase {
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
  first<T>(sql: string, params?: SqlValue[]): Promise<T | null>;
  run(sql: string, params?: SqlValue[]): Promise<{ changes: number }>;
  /** Commit all statements atomically or roll back together. */
  batch(statements: SqlStatement[]): Promise<void>;
}

export function d1Database(db: D1Database): SqlDatabase {
  const prepare = (sql: string, params: SqlValue[] = []) => db.prepare(sql).bind(...params);
  return {
    async all<T>(sql: string, params?: SqlValue[]) {
      return (await prepare(sql, params).all<T>()).results;
    },
    first: <T>(sql: string, params?: SqlValue[]) => prepare(sql, params).first<T>(),
    async run(sql: string, params?: SqlValue[]) {
      return { changes: (await prepare(sql, params).run()).meta.changes };
    },
    async batch(statements) {
      await db.batch(statements.map(({ sql, params }) => prepare(sql, params)));
    },
  };
}
