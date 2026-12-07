import type { DatabaseConnection } from './database.js';

export function isStorageExhausted(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const error = value as { code?: unknown; errcode?: unknown };
  return (
    error.code === 'ENOSPC' ||
    error.code === 'EDQUOT' ||
    error.code === 'SQLITE_FULL' ||
    (typeof error.errcode === 'number' && (error.errcode & 255) === 13)
  );
}

/** Report exhaustion without changing any transaction's exception/rollback semantics. */
export function observeStorageFailures(
  database: DatabaseConnection,
  failed: () => void,
): DatabaseConnection {
  const observe = <T>(operation: () => T): T => {
    try {
      return operation();
    } catch (cause) {
      if (isStorageExhausted(cause)) failed();
      throw cause;
    }
  };
  return {
    raw: database.raw,
    close: () => {
      database.close();
    },
    execute: (sql) => {
      observe(() => {
        database.execute(sql);
      });
    },
    run: (sql, ...args) => {
      observe(() => {
        database.run(sql, ...args);
      });
    },
    get: (sql, ...args) => observe(() => database.get(sql, ...args)),
    all: (sql, ...args) => observe(() => database.all(sql, ...args)),
    transaction: (operation) => observe(() => database.transaction(operation)),
  };
}
