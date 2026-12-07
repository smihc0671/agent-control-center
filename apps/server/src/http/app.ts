import Fastify, { type FastifyInstance } from 'fastify';

import {
  getAuthenticatedSession,
  requireApiAuthentication,
  type AuthenticationOptions,
} from './authentication.js';
import { registerAuthApi, type AuthApiServices } from './auth-api.js';
import { registerApprovalApi, type ApprovalApiServices } from './approval-api.js';
import { eventStreamHeaders, type EventStreamGateway } from './event-stream.js';
import { registerEmergencyApi, type EmergencyApiServices } from './emergency-api.js';
import { registerReadApi, type ReadApiServices } from './read-api.js';
import { registerManualSessionApi, type ManualSessionApiServices } from './manual-session-api.js';
import { registerPromptApi, type PromptApiServices } from './prompt-api.js';
import { registerProjectApi, type ProjectApiServices } from './project-api.js';
import { registerStartSessionApi, type StartSessionApiServices } from './start-session-api.js';
import { registerStopSessionApi, type StopSessionApiServices } from './stop-session-api.js';
import { registerDeleteSessionApi, type DeleteSessionApiServices } from './delete-session-api.js';
import { registerUserApi, type UserApiServices } from './user-api.js';
import type { AuthorizationServices } from './authorization.js';
import type { StorageStatus } from '../retention/storage-gate.js';
import {
  applySecurityHeaders,
  enforceRequestSecurity,
  type RequestSecurityOptions,
} from './security.js';

export type HttpAppOptions = RequestSecurityOptions &
  AuthenticationOptions & {
    readonly eventStreamGateway?: EventStreamGateway;
    readonly authApi?: AuthApiServices;
    readonly readApi?: ReadApiServices;
    readonly projectApi?: ProjectApiServices;
    readonly approvalApi?: ApprovalApiServices;
    readonly emergencyApi?: EmergencyApiServices;
    readonly startSessionApi?: StartSessionApiServices;
    readonly promptApi?: PromptApiServices;
    readonly stopSessionApi?: StopSessionApiServices;
    readonly deleteSessionApi?: DeleteSessionApiServices;
    readonly manualSessionApi?: ManualSessionApiServices;
    readonly userApi?: UserApiServices;
    readonly authorization?: AuthorizationServices;
    readonly maintenanceHeld?: boolean;
    readonly storage?: { checkStorage(): Promise<boolean>; snapshot(): StorageStatus };
  };

export function createHttpApp(options: HttpAppOptions): FastifyInstance {
  const app = Fastify({
    bodyLimit: 64 * 1024,
    logger: false,
    trustProxy: false,
  });

  app.addHook('onRequest', async (request, reply) => {
    applySecurityHeaders(reply);
    await enforceRequestSecurity(request, reply, options);
    if (!reply.sent) await requireApiAuthentication(request, reply, options);
    if (
      !reply.sent &&
      options.storage !== undefined &&
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    ) {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      if (
        !new Set(['/api/auth/logout', '/api/emergency-stop']).has(pathname) &&
        !(await options.storage.checkStorage())
      ) {
        await reply.code(503).send({
          error: {
            code: 'storage_unavailable',
            message:
              'Storage capacity or retention verification requires attention. New mutations are blocked.',
          },
        });
      }
    }
    if (
      !reply.sent &&
      options.maintenanceHeld === true &&
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    ) {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      if (!new Set(['/api/auth/login', '/api/auth/logout', '/api/emergency-stop']).has(pathname)) {
        await reply.code(503).send({
          error: { code: 'maintenance', message: 'Agent work is held for owner maintenance.' },
        });
      }
    }
  });

  app.get('/health', () => ({ status: 'ok' }));
  if (options.storage !== undefined)
    app.get('/api/host/storage', () => options.storage?.snapshot());
  if (options.authApi !== undefined) registerAuthApi(app, options.authApi);
  else app.post('/api/auth/login', () => ({ status: 'not_implemented' }));
  if (options.readApi !== undefined) registerReadApi(app, options.readApi);
  if (options.userApi !== undefined) registerUserApi(app, options.userApi);
  if (options.projectApi !== undefined) registerProjectApi(app, options.projectApi);
  if (options.approvalApi !== undefined) registerApprovalApi(app, options.approvalApi, options);
  if (options.emergencyApi !== undefined) registerEmergencyApi(app, options.emergencyApi, options);
  if (options.startSessionApi !== undefined) {
    registerStartSessionApi(app, options.startSessionApi, options);
  }
  if (options.promptApi !== undefined) registerPromptApi(app, options.promptApi, options);
  if (options.stopSessionApi !== undefined) {
    registerStopSessionApi(app, options.stopSessionApi, options);
  }
  if (options.deleteSessionApi !== undefined) {
    registerDeleteSessionApi(app, options.deleteSessionApi, options);
  }
  if (options.manualSessionApi !== undefined) {
    registerManualSessionApi(app, options.manualSessionApi, options);
  }
  app.post('/api/test-mutation', (request) => ({
    status: 'accepted',
    sessionId: getAuthenticatedSession(request).id,
  }));
  app.get('/api/events', (request, reply) => {
    if (options.eventStreamGateway === undefined) {
      return { status: 'connected', sessionId: getAuthenticatedSession(request).id };
    }
    const session = getAuthenticatedSession(request);
    const after = new URL(request.url, 'https://localhost').searchParams.get('after') ?? undefined;
    const lastEventId = request.headers['last-event-id'];
    reply.hijack();
    reply.raw.writeHead(200, eventStreamHeaders());
    const connection = options.eventStreamGateway.connect({
      authSessionId: session.id,
      ...(session.userId === undefined ? {} : { userId: session.userId }),
      ...(typeof lastEventId === 'string' ? { lastEventId } : {}),
      ...(after === undefined ? {} : { after }),
      sink: {
        write: (frame) => reply.raw.write(frame),
        close: () => {
          reply.raw.end();
        },
      },
    });
    request.raw.once('close', connection.close);
    return undefined;
  });
  return app;
}
