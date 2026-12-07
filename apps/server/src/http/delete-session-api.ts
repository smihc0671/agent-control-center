import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  DeleteSessionError,
  type DeleteSessionService,
} from '../sessions/delete-session-service.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';

export interface DeleteSessionApiServices {
  readonly sessions: Pick<DeleteSessionService, 'delete'>;
}

export function registerDeleteSessionApi(
  app: FastifyInstance,
  services: DeleteSessionApiServices,
  security: HttpAppOptions,
): void {
  app.post<{ Params: { sessionId: string }; Body: unknown }>(
    '/api/sessions/:sessionId/delete',
    async (request, reply) => {
      const authenticated = getAuthenticatedSession(request);
      const correlationId = randomUUID();
      const body = record(request.body);
      const projectId = typeof body?.['projectId'] === 'string' ? body['projectId'] : '';
      try {
        const result = await services.sessions.delete({
          sessionId: request.params.sessionId,
          projectId: body?.['projectId'],
          expectedVersion: body?.['expectedVersion'],
          authSessionId: authenticated.id,
          ...(authenticated.userId === undefined ? {} : { actorId: authenticated.userId }),
          correlationId,
          authorize: () => stillAuthorized(request, authenticated.id, projectId, security),
        });
        return { ...result, status: 'deleted' };
      } catch (error) {
        const typed =
          error instanceof DeleteSessionError
            ? error
            : new DeleteSessionError('service_unavailable', 'Session deletion failed safely.');
        return reply.code(status(typed.code)).send({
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

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function status(code: DeleteSessionError['code']): 400 | 403 | 404 | 409 | 503 {
  if (code === 'invalid_request') return 400;
  if (code === 'forbidden') return 403;
  if (code === 'not_found') return 404;
  if (code === 'conflict') return 409;
  return 503;
}
