import { describe, expect, it } from 'vitest';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations, migrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';

function schema19() {
  const db = openDatabase(':memory:');
  db.execute(
    'CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE,applied_at TEXT NOT NULL) STRICT',
  );
  for (const migration of migrations.filter((m) => m.version <= 19)) {
    db.transaction(() => {
      db.execute(migration.sql);
      db.run(
        'INSERT INTO schema_migrations VALUES (?,?,?)',
        migration.version,
        migration.name,
        '2026-11-05T00:00:00.000Z',
      );
    });
  }
  return db;
}

describe('schema 19 to 20 release upgrade on isolated in-memory databases', () => {
  it('preserves locked/dirty recovery state, sessions and unknown operations and is idempotent', () => {
    const db = schema19();
    try {
      const safety = new SafetyRepository(db);
      const latch = safety.lock('fixture_incident', '2026-11-05T00:00:00.000Z');
      db.run("UPDATE execution_runtime_guard SET dirty=1,runtime_id='fixture_runtime_1234'");
      new SessionRepository(db).create({
        id: 'fixture_session',
        projectId: 'fixture_project',
        adapterType: 'opencode',
        occurredAt: '2026-11-05T00:00:00.000Z',
      });
      db.run(
        "INSERT INTO operation_journal(id,idempotency_key,operation_type,target_id,state,created_at,updated_at) VALUES ('fixture_operation','fixture_key','session.prompt','fixture_session','unknown','2026-11-05','2026-11-05')",
      );
      const session = db.get('SELECT * FROM managed_sessions');
      const guard = db.get('SELECT * FROM execution_runtime_guard');
      const journal = db.get('SELECT * FROM operation_journal');
      applyMigrations(db);
      applyMigrations(db);
      expect(safety.getLatch()).toEqual(latch);
      expect(db.get('SELECT * FROM execution_runtime_guard')).toEqual(guard);
      expect(db.get('SELECT * FROM operation_journal')).toEqual(journal);
      expect(db.get('SELECT * FROM managed_sessions')).toMatchObject({
        ...session,
        content_redacted_at: null,
      });
      expect(db.get('SELECT max(version) AS version FROM schema_migrations')).toMatchObject({
        version: 20,
      });
      expect(db.get('SELECT count(*) AS n FROM managed_backups')).toMatchObject({ n: 0 });
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });
  it('rolls back the added column and migration record when catalog creation fails', () => {
    const db = schema19();
    try {
      db.execute(
        "CREATE TABLE managed_backups(unrelated TEXT); INSERT INTO managed_backups VALUES ('preserved fixture')",
      );
      expect(() => {
        applyMigrations(db);
      }).toThrow();
      expect(
        db.get(
          "SELECT name FROM pragma_table_info('managed_sessions') WHERE name='content_redacted_at'",
        ),
      ).toBeUndefined();
      expect(db.get('SELECT max(version) AS version FROM schema_migrations')).toMatchObject({
        version: 19,
      });
      expect(db.get('SELECT * FROM managed_backups')).toMatchObject({
        unrelated: 'preserved fixture',
      });
      expect(db.raw.isTransaction).toBe(false);
    } finally {
      db.close();
    }
  });
  it('refuses a ready catalog entry without verified recovery evidence', () => {
    const db = schema19();
    try {
      applyMigrations(db);
      expect(() => {
        db.run(`INSERT INTO managed_backups(id,file_name,state,created_at,expires_at,updated_at)
        VALUES ('00000000-0000-4000-8000-000000000002','routine-fixture.sqlite','ready','2026-11-05','2026-12-05','2026-11-05')`);
      }).toThrow();
      expect(db.get('SELECT count(*) AS n FROM managed_backups')).toMatchObject({ n: 0 });
    } finally {
      db.close();
    }
  });
});
