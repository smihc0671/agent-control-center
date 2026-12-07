import { describe, expect, it, vi } from 'vitest';

import type { ApprovalDecisionService } from '../apps/server/src/approvals/approval-decision-service.js';
import {
  ApprovalDecisionError,
  type ApprovalDecisionRequest,
} from '../apps/server/src/approvals/approval-decision-model.js';
import { createHttpApp } from '../apps/server/src/http/app.js';

const origin = 'https://control.example.ts.net';
const host = 'control.example.ts.net';
const url = '/api/approvals/approval_12345678/decision';
const body = {
  projectId: 'project_12345678',
  sessionId: 'session_12345678',
  expectedVersion: 1,
  decision: 'approve_once',
  idempotencyKey: 'idempotency_key_1',
};

describe('approval decision HTTP API', () => {
  it('requires authentication, origin, and CSRF before invoking the decision service', async () => {
    const { app, decide } = createApp();
    const unauthenticated = await app.inject({
      method: 'POST',
      url,
      headers: { host, origin, 'x-csrf-token': 'valid' },
      payload: body,
    });
    expect(unauthenticated.statusCode).toBe(401);
    const missingOrigin = await app.inject({
      method: 'POST',
      url,
      headers: { host, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'valid' },
      payload: body,
    });
    expect(missingOrigin.statusCode).toBe(403);
    const invalidCsrf = await app.inject({
      method: 'POST',
      url,
      headers: { host, origin, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'bad' },
      payload: body,
    });
    expect(invalidCsrf.statusCode).toBe(403);
    expect(decide).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes only bounded structured fields and supports action-time reauthentication', async () => {
    const authenticateToken = vi.fn(() => ({ id: 'auth_session_1234', recentPassword: true }));
    const { app, decide } = createApp({ authenticateToken });
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { host, origin, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'valid' },
      payload: body,
    });
    expect(response.statusCode).toBe(200);
    const request = decide.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      approvalId: 'approval_12345678',
      projectId: body.projectId,
      sessionId: body.sessionId,
      decision: 'approve_once',
      authSessionId: 'auth_session_1234',
      recentPassword: true,
    });
    expect(request?.authorize()).toBe(true);
    expect(authenticateToken).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('fails closed when recent password authentication is absent', async () => {
    const { app } = createApp({
      authenticateToken: () => ({ id: 'auth_session_1234', recentPassword: false }),
      decisionError: new ApprovalDecisionError('forbidden', 'Recent auth required.'),
    });
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { host, origin, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'valid' },
      payload: body,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'forbidden' } });
    await app.close();
  });
});

function createApp(
  options: {
    authenticateToken?: () => { id: string; recentPassword: boolean };
    decisionError?: Error;
  } = {},
) {
  const decide = vi.fn<ApprovalDecisionService['decide']>((request: ApprovalDecisionRequest) => {
    if (options.decisionError !== undefined) return Promise.reject(options.decisionError);
    return Promise.resolve({
      approvalId: String(request.approvalId),
      state: 'approved',
      nativeDelivery: 'confirmed',
      version: 2,
      replayed: false,
    });
  });
  return {
    decide,
    app: createHttpApp({
      allowedHosts: new Set([host]),
      allowedOrigins: new Set([origin]),
      validateCsrf: (_request, token) => token === 'valid',
      authenticateToken: (token) =>
        token === 'valid'
          ? (options.authenticateToken?.() ?? {
              id: 'auth_session_1234',
              recentPassword: true,
            })
          : undefined,
      publicApiPaths: new Set(['/api/auth/login']),
      approvalApi: { decisions: { decide } },
    }),
  };
}
