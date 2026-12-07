import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations, migrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'database-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('SQLite foundation', () => {
  it('enables WAL, foreign keys, and applies each migration once', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      applyMigrations(database);

      expect((database.get('PRAGMA journal_mode') as { journal_mode: string }).journal_mode).toBe(
        'wal',
      );
      expect((database.get('PRAGMA foreign_keys') as { foreign_keys: number }).foreign_keys).toBe(
        1,
      );
      expect(
        (database.get('SELECT count(*) AS count FROM schema_migrations') as { count: number })
          .count,
      ).toBe(migrations.length);
      const activeIndex = database.get(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'unattended_single_active_task_idx'",
      ) as { readonly sql: string } | undefined;
      expect(activeIndex?.sql).toContain("state = 'attention_required'");
      expect(activeIndex?.sql).toContain('reason IN');
      expect(activeIndex?.sql).toContain("'worker_start_not_observed'");
      const promptOutcomeTable = database.get(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'prompt_outcomes'",
      ) as { readonly sql: string } | undefined;
      expect(promptOutcomeTable?.sql).toContain("'native_session_error'");
      expect(promptOutcomeTable?.sql).toContain('native_assistant_message_id');
    } finally {
      database.close();
    }
  });

  it('commits successful transactions and rolls failed transactions back', () => {
    const database = openDatabase(databasePath);
    try {
      database.execute('CREATE TABLE values_test (value TEXT NOT NULL) STRICT');
      database.transaction(() => {
        database.run('INSERT INTO values_test (value) VALUES (?)', 'ok');
      });

      expect(() =>
        database.transaction(() => {
          database.run('INSERT INTO values_test (value) VALUES (?)', 'rollback');
          throw new Error('controlled failure');
        }),
      ).toThrow('controlled failure');

      expect(database.all('SELECT value FROM values_test')).toEqual([{ value: 'ok' }]);
    } finally {
      database.close();
    }
  });

  it('fails the whole migration transaction on invalid SQL', () => {
    const database = openDatabase(databasePath);
    try {
      expect(() => {
        database.transaction(() => {
          database.execute('CREATE TABLE temporary_table (id INTEGER) STRICT');
          database.execute('THIS IS NOT SQL');
        });
      }).toThrow();
      expect(
        (
          database.get(
            "SELECT count(*) AS count FROM sqlite_master WHERE name = 'temporary_table'",
          ) as { count: number }
        ).count,
      ).toBe(0);
    } finally {
      database.close();
    }
  });
});
