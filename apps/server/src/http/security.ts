import type { FastifyReply, FastifyRequest } from 'fastify';

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface RequestSecurityOptions {
  readonly allowedOrigins: ReadonlySet<string>;
  readonly allowedHosts: ReadonlySet<string>;
  readonly validateCsrf: (request: FastifyRequest, token: string) => boolean;
}

export function applySecurityHeaders(reply: FastifyReply): void {
  reply
    .header(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    )
    .header('Referrer-Policy', 'no-referrer')
    .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    .header('X-Content-Type-Options', 'nosniff')
    .header('X-Frame-Options', 'DENY')
    .header('Cross-Origin-Resource-Policy', 'same-origin')
    .header('Cross-Origin-Opener-Policy', 'same-origin')
    .header('Cache-Control', 'no-store');
}

export async function enforceRequestSecurity(
  request: FastifyRequest,
  reply: FastifyReply,
  options: RequestSecurityOptions,
): Promise<void> {
  const host = request.headers.host?.toLocaleLowerCase('en-US');
  if (host === undefined || !options.allowedHosts.has(host)) {
    await reply.code(400).send({ error: { code: 'invalid_request', message: 'Invalid host.' } });
    return;
  }

  const origin = request.headers.origin;
  if (origin !== undefined && !options.allowedOrigins.has(origin)) {
    await reply.code(403).send({ error: { code: 'forbidden', message: 'Invalid origin.' } });
    return;
  }

  if (!safeMethods.has(request.method)) {
    if (origin === undefined) {
      await reply.code(403).send({ error: { code: 'forbidden', message: 'Origin required.' } });
      return;
    }
    const csrfToken = request.headers['x-csrf-token'];
    if (typeof csrfToken !== 'string' || !options.validateCsrf(request, csrfToken)) {
      await reply.code(403).send({ error: { code: 'forbidden', message: 'Invalid CSRF token.' } });
    }
  }
}
