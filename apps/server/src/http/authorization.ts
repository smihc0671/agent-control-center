import type { FastifyRequest } from 'fastify';

import type { UserService } from '../auth/user-service.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';

export interface AuthorizationServices {
  readonly users: Pick<UserService, 'get' | 'canAccessProject'>;
}

export function isOwner(request: FastifyRequest): boolean {
  return getAuthenticatedSession(request).role === 'OWNER';
}

export function canAccessProject(
  request: FastifyRequest,
  services: AuthorizationServices,
  projectId: string,
): boolean {
  const auth = getAuthenticatedSession(request);
  const user = auth.userId === undefined ? undefined : services.users.get(auth.userId);
  return user !== undefined && services.users.canAccessProject(user, projectId);
}

export function stillAuthorized(
  request: FastifyRequest,
  originalSessionId: string,
  options: HttpAppOptions,
  predicate: (current: ReturnType<typeof reauthenticateRequest> & {}) => boolean,
): boolean {
  const csrf = request.headers['x-csrf-token'];
  const current = reauthenticateRequest(request, options);
  return (
    typeof csrf === 'string' &&
    options.validateCsrf(request, csrf) &&
    current?.id === originalSessionId &&
    predicate(current)
  );
}
