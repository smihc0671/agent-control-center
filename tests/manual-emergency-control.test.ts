import { describe, expect, it, vi } from 'vitest';
import { createManualEmergencyControl } from '../apps/server/src/manual/manual-emergency-control.js';
import { ProcessSupervisor } from '../apps/server/src/sessions/process-supervisor.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import type { ProjectService } from '../apps/server/src/projects/project-service.js';
import { retentionFixture } from './retention-fixture.js';

describe('manual emergency composition on owned fake fixtures only', () => {
  it.each([false, true])(
    'attempts a bound native abort and preserves the lock when native failure is %s',
    async (nativeFails) => {
      const f = await retentionFixture();
      try {
        const order: string[] = [],
          runtimeNonce = 'fixture_runtime_123456';
        const identity = {
          pid: 42,
          startTime: '2026-11-05T00:00:00.000Z',
          executablePath: 'C:\\fixture\\agent.exe',
          runtimeNonce,
        };
        const supervisor = new ProcessSupervisor(
          new Map([
            [
              'fake',
              {
                executablePath: identity.executablePath,
                arguments: [],
                workingDirectory: 'C:\\fixture',
                environment: {},
              },
            ],
          ]),
          {
            launch: () => ({
              identity,
              waitForExit: () => Promise.resolve(false),
              releaseAfterExit: () => undefined,
              terminate: () => {
                order.push('force');
                return Promise.resolve(true);
              },
            }),
          },
          () => runtimeNonce,
          { initiallyLocked: false },
        );
        supervisor.launch('fake');
        new SessionRepository(f.database).create({
          id: 'session_fixture',
          projectId: 'project_fixture',
          adapterType: 'opencode',
          occurredAt: identity.startTime,
        });
        f.database.run(
          "UPDATE managed_sessions SET state='running',native_session_id='native_fixture',process_identity_json=?",
          JSON.stringify(identity),
        );
        let marked = false;
        const abort = vi.fn(() => {
          order.push('abort');
          return nativeFails
            ? Promise.reject(new Error('fixture native failure'))
            : Promise.resolve();
        });
        const service = createManualEmergencyControl({
          database: f.database,
          supervisor,
          marker: {
            exists: () => marked,
            markFailed: () => {
              marked = true;
            },
            clear: () => {
              marked = false;
            },
          },
          projects: {
            revalidateForOperation: () =>
              Promise.resolve({ canonicalRoot: 'C:\\fixture' } as Awaited<
                ReturnType<ProjectService['revalidateForOperation']>
              >),
          },
          endpoint: () => ({ port: 12345, username: 'fixture', password: 'fixture_not_real' }),
          abortNative: abort,
        });
        const request = {
          authSessionId: 'fixture_auth_12345',
          correlationId: 'fixture_emergency_1234',
          idempotencyKey: 'fixture_stop_123456',
          authorize: () => true,
          gracefulTimeoutMilliseconds: 100,
          forceTimeoutMilliseconds: 100,
        };
        const result = await service.stop(request);
        expect(result.status).toBe('stopped');
        expect(order).toEqual(['abort', 'force']);
        expect(abort).toHaveBeenCalledWith(
          expect.objectContaining({ nativeSessionId: 'native_fixture', directory: 'C:\\fixture' }),
        );
        expect(supervisor.executionLocked()).toBe(true);
        expect(new SafetyRepository(f.database).getLatch().locked).toBe(true);
        expect(
          f.database.get(
            "SELECT state FROM operation_journal WHERE operation_type='session.abort'",
          ),
        ).toMatchObject({ state: nativeFails ? 'unknown' : 'confirmed' });
        expect((await service.stop(request)).replayed).toBe(true);
        expect(abort).toHaveBeenCalledTimes(1);
      } finally {
        await f.close();
      }
    },
  );
});
