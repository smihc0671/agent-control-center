import type { DatabaseConnection } from './database.js';

export abstract class SqliteRepository {
  protected constructor(protected readonly database: DatabaseConnection) {}

  protected transaction<T>(operation: () => T): T {
    return this.database.transaction(operation);
  }
}
