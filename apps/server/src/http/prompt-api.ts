import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  PromptMutationError,
  type PromptMutationService,
} from '../sessions/prompt-mutation-service.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';

export interface PromptApiServices {
  readonly prompts: Pick<PromptMutationService, 'send'>;
}

export function registerPromptApi(
  app: FastifyInstance,
  services: PromptApiServices,
  security: HttpAppOptions,
): void {
  app.post<{ Params: { sessionId: string }; Body: unknown }>(
    '/api/sessions/:sessionId/prompts',
    async (request, reply) => {
      const auth = getAuthenticatedSession(request);
      const correlationId = randomUUID();
      const body = record(request.body);
      const projectId = typeof body?.['projectId'] === 'string' ? body['projectId'] : '';
      try {
        const result = await services.prompts.send({
          sessionId: request.params.sessionId,
          projectId: body?.['projectId'],
          text: body?.['text'],
          idempotencyKey: body?.['idempotencyKey'],
          disposable: body?.['disposable'],
          authSessionId: auth.id,
          ...(auth.userId === undefined ? {} : { actorId: auth.userId }),
          correlationId,
          localhost: true,
          authorize: () => authorized(request, auth.id, projectId, security),
          signal: AbortSignal.timeout(30_000),
        });
        return await reply.code(result.replayed ? 200 : 202).send(result);
      } catch (error) {
        const typed =
          error instanceof PromptMutationError
            ? error
            : new PromptMutationError('service_unavailable', 'Prompt failed safely.');
        return await reply
          .code(status(typed.code))
          .send({ error: { code: typed.code, message: typed.message, correlationId } });
      }
    },
  );
}

function authorized(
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

function status(code: PromptMutationError['code']): 400 | 403 | 404 | 409 | 503 {
  if (code === 'invalid_request') return 400;
  if (code === 'forbidden') return 403;
  if (code === 'not_found') return 404;
  if (code === 'conflict') return 409;
  return 503;
}
