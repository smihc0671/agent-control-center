import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeleteSessionService } from '../apps/server/src/sessions/delete-session-service.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'delete-session-service-test.sqlite');
const projectPath = path.resolve('.tmp', 'delete-session-project');
const occurredAt = '2026-10-01T00:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
  await rm(projectPath, { recursive: true, force: true });
});

describe('DeleteSessionService', () => {
  it.each(['stopped', 'failed', 'completed'] as const)(
    'deletes a safe %s session and its disposable history only',
    async (state) => {
      await withFixture(async ({ database, sessions, service }) => {
        await mkdir(projectPath, { recursive: true });
        await writeFile(path.join(projectPath, 'keep.txt'), 'project content');
        seedProject(database);
        const version = seedSession(sessions, 'session_old', state);
        seedSession(sessions, 'session_other', 'stopped');
        database.run(
          `INSERT INTO session_event_sequences (session_id, sequence) VALUES ('session_old', 1)`,
        );
        database.run(
          `INSERT INTO events (session_id, session_sequence, type, level, sensitivity, retention_class,
            ingested_at, source_time_provenance, payload_json)
           VALUES ('session_old', 1, 'session.status', 'info', 'operational', 'lifecycle', ?, 'absent', '{}')`,
          occurredAt,
        );
        database.run(
          `INSERT INTO approvals (id, session_id, native_id, action, resources_json, risk,
            policy_effect, state, native_delivery, expires_at, created_at, updated_at)
           VALUES ('approval_old', 'session_old', 'native_old', 'read', '[]', 'low', 'ask',
            'denied', 'confirmed', ?, ?, ?)`,
          occurredAt,
          occurredAt,
          occurredAt,
        );

        await expect(service.delete(request('session_old', version))).resolves.toEqual({
          sessionId: 'session_old',
        });
        expect(sessions.get('session_old')).toBeUndefined();
        expect(sessions.get('session_other')).toBeDefined();
        expect(database.get("SELECT id FROM projects WHERE id = 'project_1'")).toEqual({
          id: 'project_1',
        });
        await expect(readFile(path.join(projectPath, 'keep.txt'), 'utf8')).resolves.toBe(
          'project content',
        );
        expect(
          database.get("SELECT 1 FROM events WHERE session_id = 'session_old'"),
        ).toBeUndefined();
        expect(
          database.get("SELECT 1 FROM approvals WHERE session_id = 'session_old'"),
        ).toBeUndefined();
        expect(
          database.get(
            "SELECT operation, target_id FROM audit_events WHERE operation = 'session.delete'",
          ),
        ).toMatchObject({ operation: 'session.delete', target_id: 'session_old' });
      });
    },
  );

  it.each(['starting', 'running', 'waiting', 'waiting_for_approval', 'paused'] as const)(
    'refuses active state %s',
    async (state) => {
      await withFixture(async ({ sessions, service }) => {
        const version = seedSession(sessions, 'session_old', state);
        await expect(service.delete(request('session_old', version))).rejects.toMatchObject({
          code: 'conflict',
        });
        expect(sessions.get('session_old')).toBeDefined();
      });
    },
  );

  it('returns not found and requires action-time authorization', async () => {
    await withFixture(async ({ sessions, service }) => {
      await expect(service.delete(request('missing_session'))).rejects.toMatchObject({
        code: 'not_found',
      });
      const version = seedSession(sessions, 'session_old', 'stopped');
      await expect(
        service.delete({ ...request('session_old', version), authorize: () => false }),
      ).rejects.toMatchObject({ code: 'forbidden' });
    });
  });

  it('refuses retained ownership, leases, and unresolved operations', async () => {
    const owns = vi.fn(() => true);
    await withFixture(async ({ database, sessions, service }) => {
      const ownedVersion = seedSession(sessions, 'session_owned', 'stopped', true);
      await expect(service.delete(request('session_owned', ownedVersion))).rejects.toMatchObject({
        code: 'conflict',
      });

      const leasedVersion = seedSession(sessions, 'session_leased', 'stopped');
      database.run(
        `INSERT INTO work_leases (kind, owner_id, generation, acquired_at)
           VALUES ('managed_session', 'session_leased', 1, ?)`,
        occurredAt,
      );
      await expect(service.delete(request('session_leased', leasedVersion))).rejects.toMatchObject({
        code: 'conflict',
      });

      const unresolvedVersion = seedSession(sessions, 'session_unresolved', 'stopped');
      database.run(
        `INSERT INTO operation_journal (id, idempotency_key, operation_type, target_id, state, created_at, updated_at)
           VALUES ('operation_123456', 'operation_key_123456', 'prompt.submit', 'session_unresolved', 'unknown', ?, ?)`,
        occurredAt,
        occurredAt,
      );
      await expect(
        service.delete(request('session_unresolved', unresolvedVersion)),
      ).rejects.toMatchObject({
        code: 'conflict',
      });
    }, owns);
  });
});

async function withFixture(
  operation: (context: {
    database: ReturnType<typeof openDatabase>;
    sessions: SessionRepository;
    service: DeleteSessionService;
  }) => Promise<void>,
  owns = vi.fn(() => false),
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const sessions = new SessionRepository(database);
    await operation({
      database,
      sessions,
      service: new DeleteSessionService(
        database,
        { supervisor: { owns } },
        { now: () => new Date(occurredAt) },
      ),
    });
  } finally {
    database.close();
  }
}

function seedSession(
  sessions: SessionRepository,
  id: string,
  state:
    | 'starting'
    | 'running'
    | 'waiting'
    | 'waiting_for_approval'
    | 'paused'
    | 'stopped'
    | 'failed'
    | 'completed',
  owned = false,
): number {
  const created = sessions.create({
    id,
    projectId: 'project_1',
    adapterType: 'opencode',
    occurredAt,
  });
  let version = created.version;
  if (owned) {
    const identified = sessions.setProcessIdentity(
      id,
      version,
      {
        pid: 1234,
        startTime: occurredAt,
        executablePath: String.raw`F:\Tools\opencode.exe`,
        runtimeNonce: 'runtime_nonce_123456',
      },
      occurredAt,
    );
    version = identified?.version ?? version;
  }
  if (state !== 'starting') {
    version = sessions.updateState(id, version, state, 'normal', occurredAt)?.version ?? version;
  }
  return version;
}

function request(sessionId: string, expectedVersion = 2) {
  return {
    sessionId,
    projectId: 'project_1',
    expectedVersion,
    authSessionId: 'auth_session_1234',
    correlationId: 'correlation_1234',
    authorize: () => true,
  };
}

function seedProject(database: ReturnType<typeof openDatabase>): void {
  database.run(
    `INSERT INTO projects (
      id, display_name, user_path, canonical_root, allowed_root, volume_serial,
      root_file_id, enabled_adapters_json, created_at, updated_at
    ) VALUES ('project_1', 'Fixture', ?, ?, ?, 1, '1:1', '["opencode"]', ?, ?)`,
    projectPath,
    projectPath,
    projectPath,
    occurredAt,
    occurredAt,
  );
}
