import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyReply } from 'fastify';

import type { CreatedAuthSession, SessionService } from '../auth/session-service.js';
import type { UserRecord, UserService } from '../auth/user-service.js';
import type { OwnerCredentialService } from '../auth/owner-credentials.js';
import { getAuthenticatedSession } from './authentication.js';

export interface AuthApiServices {
  readonly users?: Pick<UserService, 'authenticate'>;
  readonly credentials?: Pick<OwnerCredentialService, 'verifyPassword'>;
  readonly sessions: Pick<SessionService, 'create' | 'revoke' | 'clearCookie' | 'issueCsrfToken'>;
  readonly credentialVersion?: () => number | undefined;
  readonly loginCsrfToken: () => string;
  readonly rateLimit: (input: { readonly key: string; readonly correlationId: string }) => {
    readonly allowed: boolean;
    readonly retryAfterSeconds: number;
  };
}

export function registerAuthApi(app: FastifyInstance, services: AuthApiServices): void {
  app.get('/api/auth/bootstrap', () => ({ csrfToken: services.loginCsrfToken() }));

  app.post<{ Body: unknown }>('/api/auth/login', async (request, reply) => {
    const correlationId = randomUUID();
    const rateLimit = services.rateLimit({
      key: request.ip,
      correlationId,
    });
    if (!rateLimit.allowed) {
      return reply
        .code(429)
        .header('Retry-After', String(rateLimit.retryAfterSeconds))
        .send(error('rate_limited', 'Login is temporarily unavailable.', correlationId));
    }

    const login = loginFrom(request.body);
    const user =
      login === undefined || services.users === undefined
        ? undefined
        : await services.users.authenticate(login.username, login.password);
    const legacyPassword = passwordFrom(request.body);
    const legacyVersion = services.credentialVersion?.();
    const legacyAccepted =
      user === undefined &&
      legacyPassword !== undefined &&
      legacyVersion !== undefined &&
      (await services.credentials?.verifyPassword(legacyPassword)) === true;
    if (user === undefined && !legacyAccepted) {
      return reply
        .code(401)
        .send(error('invalid_credentials', 'Password was not accepted.', correlationId));
    }

    const session =
      user === undefined
        ? services.sessions.create(requiredLegacyVersion(legacyVersion))
        : services.sessions.create(user.id, user.credentialVersion);
    return sendSession(reply, session, user);
  });

  app.get('/api/auth/session', (request, reply) => {
    const session = getAuthenticatedSession(request);
    const csrfToken = services.sessions.issueCsrfToken(session.id);
    if (csrfToken === undefined) {
      return reply
        .code(401)
        .send({ error: { code: 'unauthenticated', message: 'Authentication required.' } });
    }
    return {
      authenticated: true,
      csrfToken,
      recentPassword: session.recentPassword,
      ...(session.userId === undefined ||
      session.username === undefined ||
      session.role === undefined
        ? {}
        : { user: { id: session.userId, username: session.username, role: session.role } }),
    };
  });

  app.post('/api/auth/logout', (request, reply) => {
    services.sessions.revoke(getAuthenticatedSession(request).id);
    return reply
      .header('Set-Cookie', services.sessions.clearCookie())
      .send({ authenticated: false });
  });
}

function sendSession(
  reply: FastifyReply,
  session: CreatedAuthSession,
  user: UserRecord | undefined,
): FastifyReply {
  return reply.header('Set-Cookie', session.cookie).send({
    authenticated: true,
    csrfToken: session.csrfToken,
    recentPassword: true,
    ...(user === undefined ? {} : { user: publicUser(user) }),
    idleExpiresAt: session.idleExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
  });
}

function loginFrom(value: unknown): { username: string; password: string } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const username = (value as Readonly<Record<string, unknown>>)['username'];
  const password = (value as Readonly<Record<string, unknown>>)['password'];
  if (typeof username !== 'string' || typeof password !== 'string') return undefined;
  const length = Buffer.byteLength(password, 'utf8');
  return length >= 1 && length <= 1024 ? { username, password } : undefined;
}

function passwordFrom(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const password = (value as Readonly<Record<string, unknown>>)['password'];
  return typeof password === 'string' ? password : undefined;
}

function publicUser(user: Pick<UserRecord, 'id' | 'username' | 'role'>) {
  return { id: user.id, username: user.username, role: user.role };
}

function requiredLegacyVersion(value: number | undefined): number {
  if (value === undefined) throw new Error('Legacy credential version is unavailable.');
  return value;
}

function error(code: string, message: string, correlationId: string) {
  return { error: { code, message, correlationId } };
}
