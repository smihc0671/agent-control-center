import { describe, expect, it, vi } from 'vitest';
import {
  shutdownOwnedSessions,
  finalizeManualRuntime,
  holdManualExecution,
} from '../apps/server/src/manual/shutdown-owned-sessions.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import type { SessionRecord } from '../apps/server/src/sessions/session-repository.js';
import type { OpenCodeStopService } from '../apps/server/src/sessions/opencode-stop-service.js';
import type { ProcessSupervisor } from '../apps/server/src/sessions/process-supervisor.js';

const session: SessionRecord = {
  id: 'session-fixture',
  projectId: 'project-fixture',
  adapterType: 'opencode',
  state: 'waiting',
  controlStatus: 'normal',
  nativeSessionId: 'native-fixture',
  retryCount: 0,
  processIdentity: {
    pid: 1234,
    executablePath: 'F:\\Fixture\\opencode.exe',
    startTime: '2026-10-28T00:00:00.000Z',
    runtimeNonce: 'fixture-runtime-12345678',
  },
  createdAt: '2026-10-28T00:00:00.000Z',
  updatedAt: '2026-10-28T00:00:00.000Z',
  version: 1,
};
describe('local backend shutdown of owned sessions', () => {
  it('locks a restored unlocked database for maintenance and never clears an existing emergency cause', () => {
    const db = openDatabase(':memory:');
    try {
      applyMigrations(db);
      const safety = new SafetyRepository(db);
      holdManualExecution(safety, true, session.createdAt);
      expect(safety.getLatch()).toMatchObject({
        locked: true,
        reason: 'owner_maintenance_admission_hold',
      });
      safety.lock('emergency_stop', session.createdAt);
      const before = safety.getLatch();
      holdManualExecution(safety, true, session.createdAt);
      holdManualExecution(safety, false, session.createdAt);
      expect(safety.getLatch()).toEqual(before);
    } finally {
      db.close();
    }
  });
  it('permits a proven empty backend to exit while preserving a locked/dirty durable gate', () => {
    const markClean = vi.fn(() => true);
    expect(
      finalizeManualRuntime({
        stoppedAll: true,
        supervisor: { canUnlockExecution: () => true, executionLocked: () => true },
        markClean,
      }),
    ).toBe('held');
    expect(markClean).not.toHaveBeenCalled();
    expect(() =>
      finalizeManualRuntime({
        stoppedAll: false,
        supervisor: { canUnlockExecution: () => true, executionLocked: () => true },
        markClean,
      }),
    ).toThrow();
    expect(() =>
      finalizeManualRuntime({
        stoppedAll: true,
        supervisor: { canUnlockExecution: () => false, executionLocked: () => true },
        markClean,
      }),
    ).toThrow();
    expect(markClean).not.toHaveBeenCalled();
  });
  it('attempts the existing journaled native abort with exact session/runtime binding first', async () => {
    const native = vi.fn<OpenCodeStopService['stop']>(() =>
      Promise.resolve({ status: 'stopped', forced: false }),
    );
    const force = vi.fn<ProcessSupervisor['stop']>();
    expect(
      await shutdownOwnedSessions({
        sessions: [session],
        endpoint: () => ({ port: 41234, username: 'fixture', password: 'fixture-password' }),
        native: { stop: native },
        supervisor: { stop: force },
      }),
    ).toBe(true);
    expect(native).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: session.id,
        nativeSessionId: session.nativeSessionId,
        expectedIdentity: session.processIdentity,
        gracefulTimeoutMilliseconds: 1500,
      }),
    );
    expect(force).not.toHaveBeenCalled();
  });
  it.each(['throws', 'unverifiable'] as const)(
    'fails safely when native cleanup %s',
    async (failure) => {
      const native = vi.fn<OpenCodeStopService['stop']>(() =>
        failure === 'throws'
          ? Promise.reject(new Error('database unavailable'))
          : Promise.resolve({ status: 'stop_failed', forced: true, reason: 'unproven' }),
      );
      const force = vi.fn<ProcessSupervisor['stop']>(() =>
        Promise.resolve({ status: 'stop_failed', forced: true, reason: 'identity mismatch' }),
      );
      expect(
        await shutdownOwnedSessions({
          sessions: [session],
          endpoint: () => ({ port: 41234, username: 'fixture', password: 'fixture-password' }),
          native: { stop: native },
          supervisor: { stop: force },
        }),
      ).toBe(false);
      expect(force).toHaveBeenCalledTimes(failure === 'throws' ? 1 : 0);
      if (failure === 'throws')
        expect(force).toHaveBeenCalledWith(
          expect.objectContaining({ expectedIdentity: session.processIdentity, mode: 'force' }),
        );
    },
  );
});
