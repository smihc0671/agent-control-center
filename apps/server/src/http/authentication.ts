import type { FastifyReply, FastifyRequest } from 'fastify';

export interface AuthenticatedRequestSession {
  readonly id: string;
  readonly userId?: string;
  readonly username?: string;
  readonly role?: 'OWNER' | 'COLLABORATOR';
  readonly recentPassword: boolean;
}

export interface AuthenticationOptions {
  readonly authenticateToken: (token: string) => AuthenticatedRequestSession | undefined;
  readonly publicApiPaths?: ReadonlySet<string>;
}

const requestSessions = new WeakMap<FastifyRequest, AuthenticatedRequestSession>();

export async function requireApiAuthentication(
  request: FastifyRequest,
  reply: FastifyReply,
  options: AuthenticationOptions,
): Promise<void> {
  if (!request.url.startsWith('/api/')) return;
  if (options.publicApiPaths?.has(request.url) === true) return;

  const token = parseCookie(request.headers.cookie, '__Host-acc-session');
  const session = token === undefined ? undefined : options.authenticateToken(token);
  if (session === undefined) {
    await reply
      .code(401)
      .header('WWW-Authenticate', 'Session')
      .send({ error: { code: 'unauthenticated', message: 'Authentication required.' } });
    return;
  }
  requestSessions.set(request, session);
}

export function getAuthenticatedSession(request: FastifyRequest): AuthenticatedRequestSession {
  const session = requestSessions.get(request);
  if (session === undefined) throw new Error('Authenticated session is unavailable.');
  return session;
}

export function reauthenticateRequest(
  request: FastifyRequest,
  options: AuthenticationOptions,
): AuthenticatedRequestSession | undefined {
  const token = parseCookie(request.headers.cookie, '__Host-acc-session');
  return token === undefined ? undefined : options.authenticateToken(token);
}

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined || header.length > 8192) return undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return undefined;
}
