import type { FastifyInstance } from 'fastify';

import type { ProjectRecord, ProjectService } from '../projects/project-service.js';
import type { SessionRecord, SessionRepository } from '../sessions/session-repository.js';
import type { MetricsSnapshot } from '../metrics/metrics-service.js';
import type { GitReadService } from '../git/git-service.js';
import type { OmniRouteTelemetryPort } from '@agent-control-center/integration-omniroute';
import { resolveNativeModelRoute } from '@agent-control-center/core';
import type { ApprovalRepository } from '../approvals/approval-repository.js';
import { getAuthenticatedSession } from './authentication.js';
import type { UserService } from '../auth/user-service.js';

export interface ReadApiServices {
  readonly projects: Pick<ProjectService, 'list' | 'getRequired'>;
  readonly sessions: Pick<SessionRepository, 'list' | 'get'>;
  readonly metrics?: { snapshot(): MetricsSnapshot };
  readonly git?: Pick<GitReadService, 'summary'>;
  readonly omniroute?: OmniRouteTelemetryPort;
  readonly approvals?: Pick<ApprovalRepository, 'listPending'>;
  readonly users?: Pick<UserService, 'get' | 'canAccessProject'>;
}

export function registerReadApi(app: FastifyInstance, services: ReadApiServices): void {
  app.get('/api/projects', (request) => ({
    projects: services.projects
      .list(true)
      .filter((project) => authorized(request, services, project.id))
      .map(projectResponse),
  }));
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId', (request, reply) => {
    if (!validId(request.params.projectId)) {
      return reply.code(400).send(error('invalid_request', 'Project identifier is invalid.'));
    }
    if (!authorized(request, services, request.params.projectId)) {
      return reply.code(404).send(error('not_found', 'Project was not found.'));
    }
    try {
      return projectResponse(services.projects.getRequired(request.params.projectId, true));
    } catch {
      return reply.code(404).send(error('not_found', 'Project was not found.'));
    }
  });
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/git',
    async (request, reply) => {
      if (!validId(request.params.projectId)) {
        return reply.code(400).send(error('invalid_request', 'Project identifier is invalid.'));
      }
      if (!authorized(request, services, request.params.projectId)) {
        return reply.code(404).send(error('not_found', 'Project was not found.'));
      }
      if (services.git === undefined) {
        return { state: 'unavailable', message: 'Git status is unavailable.' };
      }
      return services.git.summary(request.params.projectId);
    },
  );
  app.get('/api/sessions', (request) => ({
    sessions: services.sessions
      .list()
      .filter((session) => authorized(request, services, session.projectId))
      .map(sessionResponse),
  }));
  app.get('/api/host/metrics', () =>
    services.metrics === undefined ? unavailableMetrics() : services.metrics.snapshot(),
  );
  app.get('/api/integrations/omniroute/summary', () =>
    services.omniroute === undefined
      ? {
          availability: 'unavailable',
          healthy: false,
          scope: 'host_day_aggregate',
          sampledAt: new Date().toISOString(),
          activeRuntime: {
            scope: 'most_recent_host_request',
            status: 'unavailable',
            updatedAt: new Date().toISOString(),
          },
        }
      : services.omniroute.summary(),
  );
  app.get<{ Params: { sessionId: string } }>('/api/sessions/:sessionId', (request, reply) => {
    if (!validId(request.params.sessionId)) {
      return reply.code(400).send(error('invalid_request', 'Session identifier is invalid.'));
    }
    const session = services.sessions.get(request.params.sessionId);
    return session === undefined
      ? reply.code(404).send(error('not_found', 'Session was not found.'))
      : authorized(request, services, session.projectId)
        ? sessionResponse(session)
        : reply.code(404).send(error('not_found', 'Session was not found.'));
  });
  app.get<{ Params: { sessionId: string } }>(
    '/api/sessions/:sessionId/approvals',
    (request, reply) => {
      if (!validId(request.params.sessionId)) {
        return reply.code(400).send(error('invalid_request', 'Session identifier is invalid.'));
      }
      const session = services.sessions.get(request.params.sessionId);
      if (session === undefined) {
        return reply.code(404).send(error('not_found', 'Session was not found.'));
      }
      if (!authorized(request, services, session.projectId)) {
        return reply.code(404).send(error('not_found', 'Session was not found.'));
      }
      if (!['running', 'waiting', 'waiting_for_approval'].includes(session.state)) {
        return { approvals: [] };
      }
      return {
        approvals: (services.approvals?.listPending(session.id) ?? []).map(approvalResponse),
      };
    },
  );
}

function approvalResponse(approval: ReturnType<ApprovalRepository['listPending']>[number]) {
  return {
    id: approval.id,
    sessionId: approval.sessionId,
    action: approval.action,
    resources: approval.resources,
    risk: approval.risk,
    policyEffect: approval.policyEffect,
    state: approval.state,
    nativeDelivery: approval.nativeDelivery,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
    version: approval.version,
  };
}

function unavailableMetrics(): MetricsSnapshot {
  return {
    stale: true,
    host: {},
    ownedProcesses: {},
    pressure: {
      allowed: false,
      level: 'unavailable',
      reasons: ['Resource sample is unavailable or stale.'],
    },
  };
}

function projectResponse(project: ProjectRecord) {
  return {
    id: project.id,
    displayName: project.displayName,
    path: project.canonicalRoot,
    enabledAdapters: project.enabledAdapters,
    version: project.version,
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

function authorized(
  request: Parameters<typeof getAuthenticatedSession>[0],
  services: ReadApiServices,
  projectId: string,
): boolean {
  const auth = getAuthenticatedSession(request);
  if (services.users === undefined) return true;
  const user = auth.userId === undefined ? undefined : services.users.get(auth.userId);
  return user !== undefined && services.users.canAccessProject(user, projectId);
}

function nativeModelId(modelId: string | undefined): string | undefined {
  const model = resolveNativeModelRoute(modelId);
  return model === undefined ? undefined : `${model.providerId}/${model.modelId}`;
}

function validId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && /^[a-zA-Z0-9_-]+$/u.test(value);
}

function error(code: string, message: string) {
  return { error: { code, message } };
}
