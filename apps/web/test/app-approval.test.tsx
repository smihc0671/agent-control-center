// @vitest-environment jsdom
import './setup.js';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app.js';
import {
  mockFetchByPath,
  project,
  requestBody,
  requestUrl,
  session,
  setupAppTest,
  unavailableMetrics,
  unavailableOmniRoute,
} from './app-fixture.js';

describe('approval review in the authenticated console', () => {
  beforeEach(setupAppTest);
  it('uses the shared authenticated CSRF client only after explicit review and confirmation', async () => {
    const fetch = mockFetchByPath((url) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'fixture_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions') return { sessions: [session] };
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url.includes('/git')) return { state: 'unavailable' };
      if (url.endsWith('/manual-view')) return { session, messages: [] };
      if (url.endsWith('/approvals'))
        return {
          approvals: [
            {
              id: 'approval_1',
              sessionId: session.id,
              action: 'read',
              resources: ['src/fixture.ts'],
              risk: 'elevated',
              policyEffect: 'ask',
              state: 'pending',
              nativeDelivery: 'pending',
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              version: 1,
            },
          ],
        };
      if (url.endsWith('/decision'))
        return {
          approvalId: 'approval_1',
          state: 'approved',
          nativeDelivery: 'confirmed',
          version: 2,
        };
      throw new Error(`Unexpected fixture route: ${url}`);
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve once' }));
    expect(fetch.mock.calls.filter(([url]) => requestUrl(url).endsWith('/decision'))).toHaveLength(
      0,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Confirm approve once' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Approve once' })).toBeNull();
    });
    const call = fetch.mock.calls.find(([url]) => requestUrl(url).endsWith('/decision')) as
      [RequestInfo | URL, RequestInit] | undefined;
    expect(call?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'fixture_csrf' },
    });
    expect(JSON.parse(requestBody(call))).toEqual({
      projectId: session.projectId,
      sessionId: session.id,
      decision: 'approve_once',
      expectedVersion: 1,
      idempotencyKey: 'approval_12345678123412341234123456789abc',
    });
  });
});
