import type { FastifyInstance } from 'fastify';
import { resolveNativeModelRoute } from '@agent-control-center/core';

import {
  ManualSessionViewError,
  type ManualSessionViewService,
} from '../sessions/manual-session-view-service.js';
import type { SessionRecord } from '../sessions/session-repository.js';
import type { PromptOutcomeRecord } from '../sessions/prompt-outcome-repository.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';
import type { UserService } from '../auth/user-service.js';
import type { SessionRepository } from '../sessions/session-repository.js';

export interface ManualSessionApiServices {
  readonly sessions: Pick<ManualSessionViewService, 'get'>;
  readonly records?: Pick<SessionRepository, 'get'>;
  readonly users?: Pick<UserService, 'get' | 'canAccessProject'>;
}

export function registerManualSessionApi(
  app: FastifyInstance,
  services: ManualSessionApiServices,
  security: HttpAppOptions,
): void {
  app.get<{ Params: { sessionId: string } }>(
    '/api/sessions/:sessionId/manual-view',
    async (request, reply) => {
      const record = services.records?.get(request.params.sessionId);
      const auth = getAuthenticatedSession(request);
      const authorized = (projectId: string | undefined): boolean => {
        const current = reauthenticateRequest(request, security);
        if (current?.id !== auth.id) return false;
        if (services.users === undefined) return true;
        const user = current.userId === undefined ? undefined : services.users.get(current.userId);
        return (
          projectId !== undefined &&
          user !== undefined &&
          services.users.canAccessProject(user, projectId)
        );
      };
      if (!authorized(record?.projectId)) {
        return reply
          .code(404)
          .send({ error: { code: 'not_found', message: 'Session was not found.' } });
      }
      try {
        const result = await services.sessions.get({
          sessionId: request.params.sessionId,
          signal: AbortSignal.timeout(15_000),
        });
        // Reconciliation awaits native I/O. A grant or credential may have been revoked meanwhile.
        if (!authorized(result.session.projectId)) {
          return await reply
            .code(404)
            .send({ error: { code: 'not_found', message: 'Session was not found.' } });
        }
        return {
          session: sessionResponse(result.session),
          messages: result.messages,
          ...(result.latestPrompt === undefined
            ? {}
            : { latestPrompt: promptOutcomeResponse(result.latestPrompt) }),
        };
      } catch (error) {
        const typed =
          error instanceof ManualSessionViewError
            ? error
            : new ManualSessionViewError(
                'service_unavailable',
                'OpenCode session state is temporarily unavailable.',
              );
        return reply.code(status(typed.code)).send({
          error: { code: typed.code, message: typed.message },
        });
      }
    },
  );
}

function promptOutcomeResponse(prompt: PromptOutcomeRecord) {
  return {
    id: prompt.id,
    state: prompt.state,
    ...(prompt.errorCode === undefined ? {} : { errorCode: prompt.errorCode }),
    createdAt: prompt.createdAt,
    ...(prompt.acceptedAt === undefined ? {} : { acceptedAt: prompt.acceptedAt }),
    ...(prompt.completedAt === undefined ? {} : { completedAt: prompt.completedAt }),
    ...(prompt.failedAt === undefined ? {} : { failedAt: prompt.failedAt }),
  };
}

function sessionResponse(session: SessionRecord) {
  return {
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
  };
}

function nativeModelId(modelId: string | undefined): string | undefined {
  const model = resolveNativeModelRoute(modelId);
  return model === undefined ? undefined : `${model.providerId}/${model.modelId}`;
}

function status(code: ManualSessionViewError['code']): 400 | 404 | 409 | 503 {
  if (code === 'invalid_request') return 400;
  if (code === 'not_found') return 404;
  if (code === 'conflict') return 409;
  return 503;
}
