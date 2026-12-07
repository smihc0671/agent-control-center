import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type {
  EmergencyStopRequest,
  EmergencyStopService,
} from '../safety/emergency-stop-service.js';
import type {
  EmergencyUnlockRequest,
  EmergencyUnlockService,
} from '../safety/emergency-unlock-service.js';
import type { SafetyLatch } from '../safety/safety-repository.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';

export interface EmergencyApiServices {
  readonly stop?: Pick<EmergencyStopService, 'stop'>;
  readonly unlock: Pick<EmergencyUnlockService, 'unlock'>;
  readonly latch: { getLatch(): SafetyLatch };
  readonly executionLocked?: () => boolean;
  readonly rateLimit: (input: {
    readonly authSessionId: string;
    readonly correlationId: string;
  }) => { readonly allowed: boolean; readonly retryAfterSeconds: number };
}

export function registerEmergencyApi(
  app: FastifyInstance,
  services: EmergencyApiServices,
  security: HttpAppOptions,
): void {
  app.get('/api/execution-gate', (_request, reply) => {
    try {
      const latch = services.latch.getLatch();
      return {
        ...latchResponse(latch),
        status: latch.locked || services.executionLocked?.() === true ? 'locked' : 'unlocked',
        emergencyStopAvailable: services.stop !== undefined,
      };
    } catch {
      return reply
        .code(503)
        .send(error('service_unavailable', 'Safety latch state is unavailable.', randomUUID()));
    }
  });

  const stopService = services.stop;
  if (stopService !== undefined) {
    app.post<{ Body: unknown }>('/api/emergency-stop', async (request, reply) => {
      const session = getAuthenticatedSession(request);
      const correlationId = randomUUID();
      const body = record(request.body);
      if (!stillAuthorized(request, session.id, security, false)) {
        return reply
          .code(403)
          .send(error('forbidden', 'Emergency authorization failed.', correlationId));
      }
      let limited: ReturnType<EmergencyApiServices['rateLimit']>;
      try {
        limited = services.rateLimit({ authSessionId: session.id, correlationId });
      } catch {
        limited = { allowed: true, retryAfterSeconds: 0 };
      }
      if (!limited.allowed) {
        return reply
          .code(429)
          .header('Retry-After', String(limited.retryAfterSeconds))
          .send(error('rate_limited', 'Emergency control rate limit exceeded.', correlationId));
      }
      try {
        const result = await stopService.stop({
          authSessionId: session.id,
          ...(session.userId === undefined ? {} : { actorId: session.userId }),
          correlationId,
          idempotencyKey: requiredId(body?.['idempotencyKey']),
          authorize: () => stillAuthorized(request, session.id, security, false),
          gracefulTimeoutMilliseconds: 500,
          forceTimeoutMilliseconds: 5_000,
        } satisfies EmergencyStopRequest);
        return await reply.code(result.status === 'stopped' ? 200 : 503).send({
          status: result.status,
          latchPersisted: result.latchPersisted,
          executionLocked: true,
          targetCount: result.targets.length,
          stoppedCount: result.targets.filter((target) => target.status === 'stopped').length,
          forcedCount: result.targets.filter((target) => target.forced).length,
          replayed: result.replayed,
        });
      } catch (cause) {
        return sendFailure(reply, cause, correlationId);
      }
    });
  }

  app.post<{ Body: unknown }>('/api/execution-gate/unlock', (request, reply) => {
    const session = getAuthenticatedSession(request);
    const correlationId = randomUUID();
    const body = record(request.body);
    let limited: ReturnType<EmergencyApiServices['rateLimit']>;
    try {
      limited = services.rateLimit({ authSessionId: session.id, correlationId });
    } catch {
      return reply
        .code(503)
        .send(error('service_unavailable', 'Emergency unlock failed safely.', correlationId));
    }
    if (!limited.allowed) {
      return reply
        .code(429)
        .header('Retry-After', String(limited.retryAfterSeconds))
        .send(error('rate_limited', 'Emergency control rate limit exceeded.', correlationId));
    }
    try {
      return services.unlock.unlock({
        authSessionId: session.id,
        ...(session.userId === undefined ? {} : { actorId: session.userId }),
        correlationId,
        idempotencyKey: requiredId(body?.['idempotencyKey']),
        expectedGeneration: requiredGeneration(body?.['expectedGeneration']),
        recentPassword: session.recentPassword,
        authorize: () => stillAuthorized(request, session.id, security, true),
      } satisfies EmergencyUnlockRequest);
    } catch (cause) {
      return sendFailure(reply, cause, correlationId);
    }
  });
}

function stillAuthorized(
  request: FastifyRequest,
  sessionId: string,
  options: HttpAppOptions,
  requireRecentPassword: boolean,
): boolean {
  const csrf = request.headers['x-csrf-token'];
  const current = reauthenticateRequest(request, options);
  return (
    typeof csrf === 'string' &&
    options.validateCsrf(request, csrf) &&
    current?.id === sessionId &&
    (current.role === undefined || current.role === 'OWNER') &&
    (!requireRecentPassword || current.recentPassword)
  );
}

function requiredId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/u.test(value)) {
    throw new Error('Emergency request is invalid.');
  }
  return value;
}

function requiredGeneration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('Emergency request is invalid.');
  }
  return value;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function sendFailure(reply: FastifyReply, cause: unknown, correlationId: string): unknown {
  const message = cause instanceof Error ? cause.message : '';
  if (/invalid/iu.test(message)) {
    return reply
      .code(400)
      .send(error('invalid_request', 'Emergency request is invalid.', correlationId));
  }
  if (/authorization/iu.test(message)) {
    return reply
      .code(403)
      .send(
        error(
          'forbidden',
          message === 'Emergency unlock authorization failed.'
            ? message
            : 'Emergency authorization failed.',
          correlationId,
        ),
      );
  }
  if (/conflict|verified process exit|cannot be replayed|unlock refused/iu.test(message)) {
    return reply.code(409).send(error('conflict', safeUnlockRefusal(message), correlationId));
  }
  return reply
    .code(503)
    .send(error('service_unavailable', 'Emergency action failed safely.', correlationId));
}

function safeUnlockRefusal(message: string): string {
  return [
    'Emergency unlock requires verified process exit.',
    'Emergency unlock idempotency conflict.',
    'Emergency unlock replay state conflict.',
    'Emergency unlock cannot be replayed.',
    'Emergency unlock state conflict.',
    'Emergency unlock refused: an emergency stop operation is unresolved.',
    'Emergency unlock refused: latch generation or state changed.',
    'Emergency unlock refused: safety state conflict.',
  ].includes(message)
    ? message
    : 'Emergency state conflict.';
}

function latchResponse(latch: SafetyLatch) {
  return {
    status: latch.locked ? ('locked' as const) : ('unlocked' as const),
    generation: latch.generation,
    ...(latch.reason === undefined ? {} : { reason: latch.reason }),
  };
}

function error(code: string, message: string, correlationId: string) {
  return { error: { code, message, correlationId } };
}

export interface EmergencyHttpStopResult {
  readonly status: 'stopped' | 'attention_required';
  readonly executionLocked: true;
  readonly latchPersisted: boolean;
  readonly targetCount: number;
  readonly stoppedCount: number;
  readonly forcedCount: number;
  readonly replayed: boolean;
}
export type EmergencyHttpUnlockResult = SafetyLatch;
