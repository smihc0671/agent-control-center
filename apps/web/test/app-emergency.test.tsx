// @vitest-environment jsdom
import './setup.js';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app.js';
import {
  setupAppTest,
  mockFetchByPath,
  project,
  session,
  unavailableMetrics,
  unavailableOmniRoute,
  requestBody,
  requestUrl,
} from './app-fixture.js';

describe('manual emergency API and mobile shell integration', () => {
  beforeEach(setupAppTest);
  it('keeps an attention-required HTTP 503 visible, sends authenticated CSRF data, and blocks subsequent prompt work', async () => {
    let locked = false;
    const fetch = mockFetchByPath((url) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'fixture_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions') return { sessions: [session] };
      if (url.endsWith('/manual-view')) return { session, messages: [] };
      if (url.endsWith('/approvals')) return { approvals: [] };
      if (url.includes('/git')) return { state: 'unavailable' };
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url === '/api/host/storage') return { status: 'blocked', reason: 'storage_write_failed' };
      if (url === '/api/execution-gate')
        return {
          status: locked ? 'locked' : 'unlocked',
          generation: locked ? 2 : 1,
          emergencyStopAvailable: true,
        };
      if (url === '/api/emergency-stop') {
        locked = true;
        return {
          status: 503,
          body: {
            status: 'attention_required',
            executionLocked: true,
            latchPersisted: false,
            targetCount: 1,
            stoppedCount: 0,
            forcedCount: 1,
            replayed: false,
          },
        };
      }
      throw new Error(`Unexpected fixture route: ${url}`);
    });
    render(<App />);
    await screen.findByLabelText('Message agent');
    await userEvent.click(screen.getByRole('button', { name: 'Emergency controls' }));
    await userEvent.click(
      screen.getByRole('button', { name: 'Emergency stop all owned runtimes' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    expect(
      await screen.findByText(
        /Attention required: process exit or durable protection is unverified/u,
      ),
    ).toBeTruthy();
    const call = fetch.mock.calls.find(([url]) => requestUrl(url) === '/api/emergency-stop') as
      [RequestInfo | URL, RequestInit] | undefined;
    expect(call?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'fixture_csrf' },
    });
    expect(JSON.parse(requestBody(call))).toEqual({
      idempotencyKey: 'emergency_12345678123412341234123456789abc',
    });
    await userEvent.click(screen.getByRole('button', { name: 'Console' }));
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send prompt' }).disabled).toBe(
        true,
      );
    });
    expect(fetch.mock.calls.some(([url]) => requestUrl(url).endsWith('/unlock'))).toBe(false);
    expect(fetch.mock.calls.some(([url]) => requestUrl(url).endsWith('/prompts'))).toBe(false);
  });
});
