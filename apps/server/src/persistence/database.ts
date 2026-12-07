import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export interface DatabaseConnection {
  readonly raw: DatabaseSync;
  close(): void;
  execute(sql: string): void;
  run(sql: string, ...parameters: SQLInputValue[]): void;
  get(sql: string, ...parameters: SQLInputValue[]): object | undefined;
  all(sql: string, ...parameters: SQLInputValue[]): object[];
  transaction<T>(operation: () => T): T;
}

export function openDatabase(databasePath: string): DatabaseConnection {
  const database = new DatabaseSync(databasePath, {
    allowExtension: false,
    timeout: 5000,
  });
  database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');

  return {
    raw: database,
    close: () => {
      database.close();
    },
    execute: (sql) => {
      database.exec(sql);
    },
    run: (sql, ...parameters) => {
      database.prepare(sql).run(...parameters);
    },
    get: (sql, ...parameters) => database.prepare(sql).get(...parameters),
    all: (sql, ...parameters) => database.prepare(sql).all(...parameters),
    transaction: <T>(operation: () => T): T => runTransaction(database, operation),
  };
}

function runTransaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}
