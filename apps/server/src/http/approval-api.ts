import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { type ApprovalDecisionService } from '../approvals/approval-decision-service.js';
import {
  ApprovalDecisionError,
  type ApprovalDecisionRequest,
} from '../approvals/approval-decision-model.js';
import { getAuthenticatedSession, reauthenticateRequest } from './authentication.js';
import type { HttpAppOptions } from './app.js';

export interface ApprovalApiServices {
  readonly decisions: Pick<ApprovalDecisionService, 'decide'>;
}

export function registerApprovalApi(
  app: FastifyInstance,
  services: ApprovalApiServices,
  security: HttpAppOptions,
): void {
  app.post<{ Params: { approvalId: string }; Body: unknown }>(
    '/api/approvals/:approvalId/decision',
    async (request, reply) => {
      const session = getAuthenticatedSession(request);
      const body = record(request.body);
      const projectId = typeof body?.['projectId'] === 'string' ? body['projectId'] : '';
      const decisionRequest: ApprovalDecisionRequest = {
        approvalId: request.params.approvalId,
        projectId: body?.['projectId'],
        sessionId: body?.['sessionId'],
        expectedVersion: body?.['expectedVersion'],
        decision: body?.['decision'],
        idempotencyKey: body?.['idempotencyKey'],
        authSessionId: session.id,
        ...(session.userId === undefined ? {} : { actorId: session.userId }),
        recentPassword: session.recentPassword,
        correlationId: randomUUID(),
        authorize: () => stillAuthorized(request, session.id, projectId, security),
        signal: AbortSignal.timeout(15_000),
      };
      try {
        return await services.decisions.decide(decisionRequest);
      } catch (error) {
        if (error instanceof ApprovalDecisionError) {
          return reply.code(statusFor(error.code)).send({
            error: {
              code: error.code,
              message: error.message,
              correlationId: decisionRequest.correlationId,
            },
          });
        }
        return reply.code(500).send({
          error: {
            code: 'internal_error',
            message: 'Approval decision failed safely.',
            correlationId: decisionRequest.correlationId,
          },
        });
      }
    },
  );
}

function stillAuthorized(
  request: FastifyRequest,
  sessionId: string,
  projectId: string,
  options: HttpAppOptions,
): boolean {
  const csrf = request.headers['x-csrf-token'];
  const current = reauthenticateRequest(request, options);
  if (options.authorization === undefined) {
    return current?.id === sessionId && current.recentPassword;
  }
  const user =
    current?.userId === undefined ? undefined : options.authorization.users.get(current.userId);
  return (
    typeof csrf === 'string' &&
    options.validateCsrf(request, csrf) &&
    current?.id === sessionId &&
    current.recentPassword &&
    user !== undefined &&
    options.authorization.users.canAccessProject(user, projectId)
  );
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function statusFor(code: ApprovalDecisionError['code']): 400 | 403 | 404 | 409 | 503 {
  if (code === 'invalid_request') return 400;
  if (code === 'forbidden') return 403;
  if (code === 'not_found') return 404;
  if (code === 'conflict') return 409;
  return 503;
}
