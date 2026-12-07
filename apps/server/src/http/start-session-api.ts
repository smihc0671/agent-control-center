import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { StartSessionError, type StartSessionService } from '../sessions/start-session-service.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';
import { resolveNativeModelRoute } from '@agent-control-center/core';

export interface StartSessionApiServices {
  readonly sessions: Pick<StartSessionService, 'start'>;
}

export function registerStartSessionApi(
  app: FastifyInstance,
  services: StartSessionApiServices,
  security: HttpAppOptions,
): void {
  app.post<{ Body: unknown }>('/api/sessions', async (request, reply) => {
    const authenticated = getAuthenticatedSession(request);
    const correlationId = randomUUID();
    const body = record(request.body);
    const projectId = typeof body?.['projectId'] === 'string' ? body['projectId'] : '';
    try {
      const result = await services.sessions.start({
        projectId: body?.['projectId'],
        idempotencyKey: body?.['idempotencyKey'],
        disposable: body?.['disposable'],
        modelChoice: body?.['modelChoice'],
        firstPrompt: body?.['firstPrompt'],
        authSessionId: authenticated.id,
        ...(authenticated.userId === undefined ? {} : { actorId: authenticated.userId }),
        correlationId,
        localhost: true,
        authorize: () => stillAuthorized(request, authenticated.id, projectId, security),
        signal: AbortSignal.timeout(30_000),
      });
      return await reply.code(result.replayed ? 200 : 201).send(response(result));
    } catch (error) {
      if (error instanceof StartSessionError) {
        return reply.code(statusFor(error.code)).send({
          error: { code: error.code, message: error.message, correlationId },
        });
      }
      return reply.code(503).send({
        error: {
          code: 'service_unavailable',
          message: 'Session start failed safely.',
          correlationId,
        },
      });
    }
  });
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

function response(result: Awaited<ReturnType<StartSessionService['start']>>) {
  const session = result.session;
  return {
    session: {
      id: session.id,
      projectId: session.projectId,
      adapterType: session.adapterType,
      ...(session.modelId === undefined ? {} : { modelId: session.modelId }),
      ...(nativeModelId(session.modelId) === undefined
        ? {}
        : { configuredNativeModel: nativeModelId(session.modelId) }),
      ...(session.startedByUsername === undefined ? {} : { startedBy: session.startedByUsername }),
      state: session.state,
      controlStatus: session.controlStatus,
      retryCount: session.retryCount,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      version: session.version,
    },
    firstPrompt: result.firstPrompt,
    replayed: result.replayed,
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

function statusFor(code: StartSessionError['code']): 400 | 403 | 404 | 409 | 422 | 503 {
  if (code === 'invalid_request') return 400;
  if (code === 'forbidden') return 403;
  if (code === 'not_found') return 404;
  if (code === 'conflict') return 409;
  if (code === 'unsupported_capability') return 422;
  return 503;
}
