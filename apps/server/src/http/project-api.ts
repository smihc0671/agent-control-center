import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyReply } from 'fastify';

import type { ProjectRecord, ProjectService } from '../projects/project-service.js';
import {
  ProjectCreationError,
  type ProjectCreationService,
} from '../projects/project-creation-service.js';
import { getAuthenticatedSession } from './authentication.js';
import type { AuditRepository } from '../audit/audit-repository.js';

export interface ProjectApiServices {
  readonly projects: Pick<ProjectService, 'create'>;
  readonly creation?: Pick<ProjectCreationService, 'create' | 'root'>;
  readonly now?: () => Date;
  readonly audit?: Pick<AuditRepository, 'append'>;
}

export function registerProjectApi(app: FastifyInstance, services: ProjectApiServices): void {
  app.post<{ Body: unknown }>('/api/projects/create', async (request, reply) => {
    if (getAuthenticatedSession(request).role === 'COLLABORATOR') return forbidden(reply);
    if (services.creation === undefined) {
      return reply.code(503).send({
        error: { code: 'service_unavailable', message: 'Project creation is unavailable.' },
      });
    }
    const body = record(request.body);
    try {
      const project = await services.creation.create({
        authorized: true,
        name: body?.['name'],
        occurredAt: (services.now ?? (() => new Date()))().toISOString(),
      });
      auditProject(services, request, project.id);
      return await reply.code(201).send(projectResponse(project));
    } catch (error) {
      const typed =
        error instanceof ProjectCreationError
          ? error
          : new ProjectCreationError('unavailable', 'Project creation failed safely.');
      if (typed.code === 'invalid_name') {
        return validationFailure(reply, { name: typed.message }, 'Project creation is invalid.');
      }
      return reply.code(typed.code === 'conflict' ? 409 : 503).send({
        error: {
          code: typed.code === 'conflict' ? 'conflict' : 'service_unavailable',
          message: typed.message,
        },
      });
    }
  });

  app.post<{ Body: unknown }>('/api/projects', async (request, reply) => {
    if (getAuthenticatedSession(request).role === 'COLLABORATOR') return forbidden(reply);
    const body = record(request.body);
    const displayName = field(body, 'displayName');
    const path = field(body, 'path');
    if (displayName === undefined || path === undefined) {
      return validationFailure(reply, {
        ...(displayName === undefined
          ? { displayName: 'Enter a name between 1 and 100 characters.' }
          : {}),
        ...(path === undefined ? { path: 'Enter an existing local project path.' } : {}),
      });
    }

    try {
      const project = await services.projects.create({
        authorized: true,
        displayName,
        path,
        enabledAdapters: ['opencode'],
        occurredAt: (services.now ?? (() => new Date()))().toISOString(),
      });
      auditProject(services, request, project.id);
      return await reply.code(201).send(projectResponse(project));
    } catch (cause) {
      return validationFailure(reply, {
        path: safePathError(cause),
      });
    }
  });
}

function auditProject(
  services: ProjectApiServices,
  request: Parameters<typeof getAuthenticatedSession>[0],
  projectId: string,
): void {
  if (services.audit === undefined) return;
  const auth = getAuthenticatedSession(request);
  services.audit.append({
    occurredAt: (services.now ?? (() => new Date()))().toISOString(),
    actorId: auth.userId ?? 'owner',
    authSessionId: auth.id,
    operation: 'project.create',
    targetType: 'project',
    targetId: projectId,
    outcome: 'succeeded',
    correlationId: randomUUID(),
  });
}

function forbidden(reply: FastifyReply) {
  return reply
    .code(403)
    .send({ error: { code: 'forbidden', message: 'Owner access is required.' } });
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

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function field(
  body: Readonly<Record<string, unknown>> | undefined,
  name: string,
): string | undefined {
  const value = body?.[name];
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= (name === 'displayName' ? 100 : 1024)
    ? trimmed
    : undefined;
}

function safePathError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : '';
  if (/display name/iu.test(message)) return 'Enter a name between 1 and 100 characters.';
  return 'The path could not be registered. Use an existing supported local directory.';
}

function validationFailure(
  reply: FastifyReply,
  fields: Readonly<Record<string, string>>,
  message = 'Project registration is invalid.',
) {
  return reply.code(400).send({
    error: {
      code: 'invalid_request',
      message,
      fields,
    },
  });
}
