import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { resolveNativeModelRoute } from '@agent-control-center/core';

import {
  StopSessionError,
  type StopSessionResult,
  type StopSessionService,
} from '../sessions/stop-session-service.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';

export interface StopSessionApiServices {
  readonly sessions: Pick<StopSessionService, 'stop'>;
}

export function registerStopSessionApi(
  app: FastifyInstance,
  services: StopSessionApiServices,
  security: HttpAppOptions,
): void {
  app.post<{ Params: { sessionId: string }; Body: unknown }>(
    '/api/sessions/:sessionId/stop',
    async (request, reply) => {
      const authenticated = getAuthenticatedSession(request);
      const correlationId = randomUUID();
      const body = record(request.body);
      const projectId = typeof body?.['projectId'] === 'string' ? body['projectId'] : '';
      try {
        const result = await services.sessions.stop({
          sessionId: request.params.sessionId,
          projectId: body?.['projectId'],
          expectedVersion: body?.['expectedVersion'],
          idempotencyKey: body?.['idempotencyKey'],
          authSessionId: authenticated.id,
          ...(authenticated.userId === undefined ? {} : { actorId: authenticated.userId }),
          correlationId,
          authorize: () => stillAuthorized(request, authenticated.id, projectId, security),
          signal: AbortSignal.timeout(15_000),
          gracefulTimeoutMilliseconds: 5_000,
          forceTimeoutMilliseconds: 5_000,
        });
        return await reply.code(result.status === 'stop_failed' ? 503 : 200).send(response(result));
      } catch (error) {
        const typed =
          error instanceof StopSessionError
            ? error
            : new StopSessionError('service_unavailable', 'Session stop failed safely.');
        return await reply.code(status(typed.code)).send({
          error: { code: typed.code, message: typed.message, correlationId },
        });
      }
    },
  );
}

function stillAuthorized(
  request: FastifyRequest,
  sessionId: string,
  projectId: string,
  options: HttpAppOptions,
): boolean {
  const csrf = request.headers['x-csrf-token'];
  const current = reauthenticateRequest(request, options);
  if (options.authorization === undefined) return current?.id === sessionId;
  const user =
    current?.userId === undefined ? undefined : options.authorization.users.get(current.userId);
  return (
    typeof csrf === 'string' &&
    options.validateCsrf(request, csrf) &&
    current?.id === sessionId &&
    user !== undefined &&
    options.authorization.users.canAccessProject(user, projectId)
  );
}

function response(result: StopSessionResult) {
  return {
    session: {
      id: result.session.id,
      projectId: result.session.projectId,
      adapterType: result.session.adapterType,
      ...(result.session.modelId === undefined ? {} : { modelId: result.session.modelId }),
      ...(nativeModelId(result.session.modelId) === undefined
        ? {}
        : { configuredNativeModel: nativeModelId(result.session.modelId) }),
      ...(result.session.startedByUsername === undefined
        ? {}
        : { startedBy: result.session.startedByUsername }),
      state: result.session.state,
      controlStatus: result.session.controlStatus,
      retryCount: result.session.retryCount,
      createdAt: result.session.createdAt,
      updatedAt: result.session.updatedAt,
      version: result.session.version,
    },
    status: result.status,
    forced: result.forced,
    replayed: result.replayed,
    latchLocked: result.latchLocked,
  };
}

function nativeModelId(modelId: string | undefined): string | undefined {
  const model = resolveNativeModelRoute(modelId);
  return model === undefined ? undefined : `${model.providerId}/${model.modelId}`;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function status(code: StopSessionError['code']): 400 | 403 | 404 | 409 | 503 {
  if (code === 'invalid_request') return 400;
  if (code === 'forbidden') return 403;
  if (code === 'not_found') return 404;
  if (code === 'conflict') return 409;
  return 503;
}
