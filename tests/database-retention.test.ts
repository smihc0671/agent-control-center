import { describe, expect, it, vi } from 'vitest';
import { DatabaseRetention } from '../apps/server/src/retention/database-retention.js';
import { EventRepository } from '../apps/server/src/events/event-repository.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { retentionFixture } from './retention-fixture.js';

const old = '2025-01-01T00:00:00.000Z',
  now = new Date('2026-11-05T00:00:00.000Z');
describe('record-class retention on disposable databases only', () => {
  it('expires old content, retains metadata for 180 days after redaction, and preserves replay tombstones', async () => {
    const f = await retentionFixture();
    try {
      const sessions = new SessionRepository(f.database);
      sessions.create({
        id: 'old_session',
        projectId: 'fixture',
        adapterType: 'fake',
        occurredAt: old,
      });
      f.database.run("UPDATE managed_sessions SET state='stopped' WHERE id='old_session'");
      const events = new EventRepository(f.database);
      events.append({
        sessionId: 'old_session',
        type: 'message.updated',
        level: 'info',
        sensitivity: 'sensitive',
        retentionClass: 'activity',
        ingestedAt: old,
        sourceTimeProvenance: 'absent',
        payload: { text: 'fixture content' },
      });
      const journal = new OperationJournal(f.database);
      const op = journal.prepare({
        idempotencyKey: 'replay_key',
        operationType: 'session.prompt',
        targetId: 'old_session',
        occurredAt: old,
      });
      journal.transition(op.id, op.version, 'failed', old);
      f.database.run(
        `INSERT INTO prompt_outcomes(id,session_id,state,error_code,created_at,failed_at,updated_at)
        VALUES (?, 'old_session','failed','prompt_delivery_failed',?,?,?)`,
        op.id,
        old,
        old,
        old,
      );
      f.database.run(
        `INSERT INTO approvals(id,session_id,native_id,action,resources_json,risk,policy_effect,state,native_delivery,expires_at,created_at,updated_at)
        VALUES ('old_approval','old_session','native_old','read','["fixture.ts"]','elevated','ask','denied','confirmed',?,?,?)`,
        old,
        old,
        old,
      );
      const service = new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor });
      expect((await service.run(now)).removed).toBe(1);
      expect(events.bounds()).toEqual({ oldest: undefined, highWater: 1 });
      expect(sessions.get('old_session')).toBeDefined();
      await service.run(new Date(now.getTime() + 179 * 86_400_000));
      expect(sessions.get('old_session')).toBeDefined();
      await service.run(new Date(now.getTime() + 181 * 86_400_000));
      expect(sessions.get('old_session')).toBeUndefined();
      expect(journal.getByKey('replay_key')?.state).toBe('failed');
      expect(f.database.get('SELECT count(*) AS n FROM prompt_outcomes')).toMatchObject({ n: 0 });
      expect(f.database.get('SELECT count(*) AS n FROM approvals')).toMatchObject({ n: 0 });
      expect(f.database.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      await f.close();
    }
  });
  it('restarts metadata retention when delayed content arrives', async () => {
    const f = await retentionFixture();
    try {
      new SessionRepository(f.database).create({
        id: 'late',
        projectId: 'p',
        adapterType: 'fake',
        occurredAt: old,
      });
      f.database.run("UPDATE managed_sessions SET state='stopped',content_redacted_at=?", old);
      new EventRepository(f.database).append({
        sessionId: 'late',
        type: 'message.updated',
        level: 'info',
        sensitivity: 'sensitive',
        retentionClass: 'content',
        ingestedAt: old,
        sourceTimeProvenance: 'absent',
        payload: { text: 'late content' },
      });
      expect(
        f.database.get("SELECT content_redacted_at FROM managed_sessions WHERE id='late'"),
      ).toMatchObject({ content_redacted_at: null });
      await new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor }).run(now);
      expect(
        f.database.get("SELECT content_redacted_at FROM managed_sessions WHERE id='late'"),
      ).toMatchObject({ content_redacted_at: now.toISOString() });
    } finally {
      await f.close();
    }
  });
  it('preserves content arriving while terminal-session ingestion is being quiesced', async () => {
    const f = await retentionFixture();
    try {
      const sessions = new SessionRepository(f.database);
      sessions.create({
        id: 'late_during_quiesce',
        projectId: 'fixture',
        adapterType: 'fake',
        occurredAt: old,
      });
      f.database.run("UPDATE managed_sessions SET state='stopped',content_redacted_at=?", old);
      const events = new EventRepository(f.database);
      const quiesce = vi.fn(() => {
        events.append({
          sessionId: 'late_during_quiesce',
          type: 'message.updated',
          level: 'info',
          sensitivity: 'sensitive',
          retentionClass: 'content',
          ingestedAt: now.toISOString(),
          sourceTimeProvenance: 'absent',
          payload: { text: 'new fixture content' },
        });
        return Promise.resolve();
      });
      await new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor, quiesce }).run(
        now,
      );
      expect(quiesce).toHaveBeenCalledTimes(1);
      expect(sessions.get('late_during_quiesce')).toBeDefined();
      expect(events.listAfter(0, 10)).toHaveLength(1);
      expect(
        f.database.get(
          "SELECT content_redacted_at FROM managed_sessions WHERE id='late_during_quiesce'",
        ),
      ).toMatchObject({ content_redacted_at: null });
    } finally {
      await f.close();
    }
  });
  it.each(['unknown', 'prepared', 'sent'] as const)(
    'preserves recovery records and content when an operation is %s',
    async (state) => {
      const f = await retentionFixture();
      try {
        f.database.run(
          "INSERT INTO operation_journal(id,idempotency_key,operation_type,target_id,state,created_at,updated_at) VALUES ('op','key','session.prompt','missing',?,?,?)",
          state,
          old,
          old,
        );
        new EventRepository(f.database).append({
          sessionId: 'missing',
          type: 'message.updated',
          level: 'info',
          sensitivity: 'sensitive',
          retentionClass: 'content',
          ingestedAt: old,
          sourceTimeProvenance: 'absent',
          payload: { text: 'recovery content' },
        });
        const result = await new DatabaseRetention(
          f.database,
          { ...f.policy, activityBytes: 1 },
          { supervisor: f.supervisor },
        ).run(now);
        expect(result.activityBytes).toBeGreaterThan(1);
        expect(f.database.get('SELECT state FROM operation_journal')).toMatchObject({ state });
        expect(f.database.get('SELECT count(*) AS n FROM events')).toMatchObject({ n: 1 });
      } finally {
        await f.close();
      }
    },
  );
  it('counts UTF-8 bytes and prunes oldest records by quota with bounded batches', async () => {
    const f = await retentionFixture();
    try {
      const events = new EventRepository(f.database);
      for (let i = 0; i < 501; i++)
        events.append({
          sessionId: 'fixture',
          type: 'message.updated',
          level: 'info',
          sensitivity: 'sensitive',
          retentionClass: 'content',
          ingestedAt: now.toISOString(),
          sourceTimeProvenance: 'absent',
          payload: { text: '漢'.repeat(10) },
        });
      const service = new DatabaseRetention(
        f.database,
        { ...f.policy, activityBytes: 50 },
        { supervisor: f.supervisor },
      );
      const first = await service.run(now);
      expect(first.removed).toBe(500);
      expect(first.activityBytes).toBe(41);
      expect(events.listAfter(0, 10)[0]?.globalSequence).toBe(501);
    } finally {
      await f.close();
    }
  });
  it('expires only dead auth metadata, closes its streams and keeps active auth/credentials/safety state', async () => {
    const f = await retentionFixture();
    try {
      for (const [id, expiry] of [
        ['expired_auth_1234', old],
        ['active_auth_12345', '2027-01-01T00:00:00.000Z'],
      ]) {
        f.database.run(
          `INSERT INTO auth_sessions(id,token_hash,credential_version,created_at,last_seen_at,idle_expires_at,absolute_expires_at,csrf_token_hash,recent_password_at)
          VALUES (?,?,1,?,?,?,?,?,?)`,
          id ?? '',
          (id ?? '').padEnd(64, '0'),
          old,
          old,
          expiry ?? '',
          expiry ?? '',
          'c'.repeat(64),
          old,
        );
      }
      const revoked = vi.fn();
      const before = new SafetyRepository(f.database).getLatch();
      await new DatabaseRetention(f.database, f.policy, {
        supervisor: f.supervisor,
        revokeStream: revoked,
      }).run(now);
      expect(revoked).toHaveBeenCalledExactlyOnceWith('expired_auth_1234');
      expect(f.database.get('SELECT id FROM auth_sessions')).toMatchObject({
        id: 'active_auth_12345',
      });
      expect(new SafetyRepository(f.database).getLatch()).toEqual(before);
    } finally {
      await f.close();
    }
  });
  it('retains locked-incident audit and refuses session cleanup when ownership/quiescence changes', async () => {
    const f = await retentionFixture();
    try {
      const safety = new SafetyRepository(f.database);
      safety.lock('fixture_incident', old);
      new AuditRepository(f.database).append({
        occurredAt: old,
        operation: 'emergency.stop',
        targetType: 'owned',
        outcome: 'attention_required',
        correlationId: 'retention_fixture',
      });
      await new DatabaseRetention(
        f.database,
        { ...f.policy, auditBytes: 1 },
        { supervisor: { ...f.supervisor, canUnlockExecution: () => false } },
      ).run(now);
      expect(f.database.get('SELECT count(*) AS n FROM audit_events')).toMatchObject({ n: 1 });
      expect(safety.getLatch().locked).toBe(true);
    } finally {
      await f.close();
    }
  });
  it('rolls back a failed cleanup batch without dropping any content', async () => {
    const f = await retentionFixture();
    try {
      f.database.execute(
        "CREATE TRIGGER refuse_event_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'fixture failure'); END;",
      );
      new EventRepository(f.database).append({
        sessionId: 'fixture',
        type: 'activity',
        level: 'info',
        sensitivity: 'sensitive',
        retentionClass: 'content',
        ingestedAt: old,
        sourceTimeProvenance: 'absent',
        payload: {},
      });
      await expect(
        new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor }).run(now),
      ).rejects.toThrow();
      expect(f.database.get('SELECT count(*) AS n FROM events')).toMatchObject({ n: 1 });
    } finally {
      await f.close();
    }
  });
});
