import { randomUUID } from 'node:crypto';
import type { OpenCodeEndpoint } from '@agent-control-center/adapter-opencode';
import type { OpenCodeStopService } from '../sessions/opencode-stop-service.js';
import type { ProcessSupervisor } from '../sessions/process-supervisor.js';
import type { SessionRecord } from '../sessions/session-repository.js';
import type { SafetyRepository } from '../safety/safety-repository.js';

export function holdManualExecution(
  safety: Pick<SafetyRepository, 'lockForStartupFailure'>,
  held: boolean,
  now: string,
): void {
  if (held) safety.lockForStartupFailure('owner_maintenance_admission_hold', now);
}

/** Local host shutdown, after HTTP admission has closed and mutations have drained. */
export async function shutdownOwnedSessions(input: {
  readonly sessions: readonly SessionRecord[];
  readonly endpoint: (id: string) => OpenCodeEndpoint | undefined;
  readonly native: Pick<OpenCodeStopService, 'stop'>;
  readonly supervisor: Pick<ProcessSupervisor, 'stop'>;
}): Promise<boolean> {
  let stoppedAll = true;
  for (const session of input.sessions) {
    const identity = session.processIdentity;
    if (identity === undefined) continue;
    const endpoint = input.endpoint(session.id);
    try {
      if (endpoint !== undefined && session.nativeSessionId !== undefined) {
        const result = await input.native.stop({
          sessionId: session.id,
          projectId: session.projectId,
          nativeSessionId: session.nativeSessionId,
          runtimeId: identity.runtimeNonce,
          expectedIdentity: identity,
          idempotencyKey: `shutdown_${randomUUID()}`,
          endpoint,
          gracefulTimeoutMilliseconds: 1_500,
          forceTimeoutMilliseconds: 2_500,
          signal: AbortSignal.timeout(5_000),
        });
        if (result.status !== 'stopped') stoppedAll = false;
        continue;
      }
    } catch {
      // Path/native/journal failure cannot prevent exact retained-handle cleanup.
    }
    const result = await input.supervisor.stop({
      runtimeId: identity.runtimeNonce,
      expectedIdentity: identity,
      mode: 'force',
      gracefulTimeoutMilliseconds: 0,
      forceTimeoutMilliseconds: 2_500,
    });
    if (result.status !== 'stopped') stoppedAll = false;
  }
  return stoppedAll;
}

/** A locked durable gate is preserved; it does not prevent an otherwise proven backend exit. */
export function finalizeManualRuntime(input: {
  readonly stoppedAll: boolean;
  readonly supervisor: Pick<ProcessSupervisor, 'canUnlockExecution' | 'executionLocked'>;
  readonly markClean: () => boolean;
}): 'clean' | 'held' {
  if (!input.stoppedAll || !input.supervisor.canUnlockExecution())
    throw new Error('Manual process ownership was not released.');
  if (input.supervisor.executionLocked()) return 'held';
  if (!input.markClean()) throw new Error('Manual runtime guard was not cleanly released.');
  return 'clean';
}
