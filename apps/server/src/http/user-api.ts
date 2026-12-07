import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

import type { UserRecord, UserService } from '../auth/user-service.js';
import type { AuditRepository } from '../audit/audit-repository.js';
import { getAuthenticatedSession } from './authentication.js';

export interface UserApiServices {
  readonly users: Pick<
    UserService,
    'list' | 'createCollaborator' | 'updateCollaborator' | 'changePassword'
  >;
  readonly audit: Pick<AuditRepository, 'append'>;
  readonly now?: () => Date;
}

export function registerUserApi(app: FastifyInstance, services: UserApiServices): void {
  app.get('/api/users', (request, reply) => {
    if (getAuthenticatedSession(request).role === 'COLLABORATOR') return forbidden(reply);
    return { users: services.users.list().map(response) };
  });

  app.post<{ Body: unknown }>('/api/users', async (request, reply) => {
    const auth = getAuthenticatedSession(request);
    if (auth.role === 'COLLABORATOR') return forbidden(reply);
    const body = record(request.body);
    try {
      const user = await services.users.createCollaborator({
        username: body?.['username'],
        password: body?.['password'],
        projectIds: body?.['projectIds'],
        occurredAt: now(services),
      });
      audit(services, auth, 'user.create', user.id);
      return await reply.code(201).send(response(user));
    } catch {
      return reply.code(400).send(error('invalid_request', 'User could not be created.'));
    }
  });

  app.patch<{ Params: { userId: string }; Body: unknown }>(
    '/api/users/:userId',
    (request, reply) => {
      const auth = getAuthenticatedSession(request);
      if (auth.role === 'COLLABORATOR') return forbidden(reply);
      const body = record(request.body);
      try {
        const user = services.users.updateCollaborator({
          userId: request.params.userId,
          enabled: body?.['enabled'],
          projectIds: body?.['projectIds'],
          occurredAt: now(services),
        });
        audit(services, auth, 'user.update', user.id);
        return response(user);
      } catch {
        return reply.code(400).send(error('invalid_request', 'User could not be updated.'));
      }
    },
  );

  app.post<{ Params: { userId: string }; Body: unknown }>(
    '/api/users/:userId/password',
    async (request, reply) => {
      const auth = getAuthenticatedSession(request);
      if (auth.role === 'COLLABORATOR') return forbidden(reply);
      try {
        const user = await services.users.changePassword(
          request.params.userId,
          record(request.body)?.['password'],
          now(services),
        );
        audit(services, auth, 'user.password_change', user.id);
        return response(user);
      } catch {
        return reply.code(400).send(error('invalid_request', 'Password could not be changed.'));
      }
    },
  );
}

function response(user: UserRecord) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    enabled: user.enabled,
    createdAt: user.createdAt,
    allowedProjectIds: user.allowedProjectIds,
  };
}

function audit(
  services: UserApiServices,
  auth: ReturnType<typeof getAuthenticatedSession>,
  operation: string,
  targetId: string,
): void {
  services.audit.append({
    occurredAt: now(services),
    actorId: auth.userId ?? 'owner',
    authSessionId: auth.id,
    operation,
    targetType: 'user',
    targetId,
    outcome: 'succeeded',
    correlationId: randomUUID(),
  });
}

function now(services: UserApiServices): string {
  return (services.now ?? (() => new Date()))().toISOString();
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function forbidden(reply: { code(status: number): { send(value: unknown): unknown } }) {
  return reply.code(403).send(error('forbidden', 'Owner access is required.'));
}

function error(code: string, message: string) {
  return { error: { code, message } };
}
