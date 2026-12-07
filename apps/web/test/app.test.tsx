// @vitest-environment jsdom
import './setup.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app.js';
import type { Session } from '../src/types.js';
import {
  setupAppTest,
  project,
  session,
  FakeEventSource,
  mockFetch,
  mockFetchByPath,
  unavailableMetrics,
  unavailableOmniRoute,
  healthyMetrics,
  healthyOmniRoute,
  requestBody,
  requestUrl,
} from './app-fixture.js';

describe('mobile control slice', () => {
  beforeEach(setupAppTest);
  it('shows login and authenticates without storing the password', async () => {
    const fetch = mockFetch([
      { status: 401, body: {} },
      { body: { csrfToken: 'login_csrf' } },
      { body: { csrfToken: 'session_csrf' } },
      { body: { projects: [] } },
      { body: { sessions: [] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
    ]);
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Owner password'), 'owner-password-value');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Execution Console' })).toBeTruthy();
    await screen.findByText('Register a project before starting a session.');
    const loginCall = fetch.mock.calls.at(2) as [RequestInfo | URL, RequestInit] | undefined;
    expect(loginCall?.[0]).toBe('/api/auth/login');
    expect(loginCall?.[1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
    expect(localStorage.length).toBe(0);
  });
  it('supports mobile navigation, live activity, prompt acknowledgement, and confirmed normal stop', async () => {
    let manualViewReads = 0;
    let stopped = false;
    let unlocked = false;
    const fetch = mockFetchByPath((url, init) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions') return { sessions: [session] };
      if (url === '/api/host/metrics') return healthyMetrics;
      if (url === '/api/integrations/omniroute/summary') return healthyOmniRoute;
      if (url.includes('/git'))
        return {
          state: 'available',
          branch: 'main',
          changedCount: 2,
          latestCommit: {
            hash: 'a'.repeat(40),
            subject: 'Operational status',
            committedAt: '2026-09-22T00:00:00.000Z',
          },
        };
      if (url.endsWith('/manual-view')) {
        manualViewReads += 1;
        return {
          session: stopped ? { ...session, state: 'stopped', version: 4 } : session,
          messages: [],
        };
      }
      if (url.endsWith('/approvals')) return { approvals: [] };
      if (url.endsWith('/prompts'))
        return { sentAt: '2026-09-22T00:01:00.000Z', acceptedAt: '2026-09-22T00:01:01.000Z' };
      if (url.endsWith('/stop')) {
        stopped = true;
        return {
          session: { ...session, state: 'stopped', version: 4 },
          status: 'stopped',
          forced: false,
          latchLocked: false,
        };
      }
      if (url === '/api/execution-gate' && init?.method !== 'POST')
        return unlocked
          ? { status: 'unlocked', generation: 3 }
          : stopped
            ? { status: 'locked', generation: 2, reason: 'unclean_control_server_exit' }
            : { status: 'unlocked', generation: 1 };
      if (url === '/api/execution-gate/unlock') {
        unlocked = true;
        return { locked: false, generation: 3, updatedAt: '2026-09-22T00:02:00.000Z' };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Managed sessions' })).toBeTruthy();
    expect(await screen.findByText('42.5%')).toBeTruthy();
    expect(screen.getByText('Branch')).toBeTruthy();
    expect(screen.getByText('main')).toBeTruthy();
    expect(await screen.findByText('cx/gpt-safe')).toBeTruthy();
    expect(await screen.findByText('observed-model')).toBeTruthy();
    expect(
      screen.getByLabelText('Most recently used AI runtime: Cloud Provider · Observed Model'),
    ).toBeTruthy();
    expect(screen.getByText('Selected Combo')).toBeTruthy();
    expect(screen.getByText('Configured native model')).toBeTruthy();
    expect(screen.getByText('Observed provider/model')).toBeTruthy();
    expect(screen.getByText('Configured host route')).toBeTruthy();
    expect(screen.getByText('Observed host model')).toBeTruthy();
    expect(await screen.findByText('Requests')).toBeTruthy();
    expect(await screen.findByText(/Remaining quota is N\/A/u)).toBeTruthy();
    expect(screen.getAllByText('unknown')).toHaveLength(2);
    FakeEventSource.latest?.onopen?.();
    FakeEventSource.latest?.listeners.get('test_build.status')?.(
      new MessageEvent('test_build.status', {
        data: JSON.stringify({
          globalSequence: 8,
          sessionId: session.id,
          type: 'test_build.status',
          level: 'info',
          ingestedAt: '2026-09-22T00:00:30.000Z',
          payload: {
            operation: 'test',
            status: 'passed',
            durationMs: 1250,
            confidence: 'structured',
            source: 'opencode_structured_tool',
          },
        }),
      }),
    );
    expect(await screen.findByText('passed')).toBeTruthy();
    expect(screen.getByText(/1.3 s.*Structured OpenCode tool event/u)).toBeTruthy();
    await userEvent.type(await screen.findByLabelText('Message agent'), 'Review the failing test.');
    await userEvent.click(screen.getByRole('button', { name: 'Send prompt' }));
    expect(await screen.findByText(/Accepted/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Stop session' }));
    expect(screen.getByRole('button', { name: 'Confirm normal stop' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm normal stop' }));
    await waitFor(() => {
      expect(screen.getAllByText('Stopped').length).toBeGreaterThan(0);
    });
    await userEvent.click(screen.getByRole('button', { name: 'Safety' }));
    expect(await screen.findByText('unclean_control_server_exit')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Unlock execution' }));
    expect(await screen.findByRole('heading', { name: 'Unlocked' })).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Emergency stop all owned runtimes' })
        .disabled,
    ).toBe(false);
    const unlockCall = fetch.mock.calls.findLast(
      ([url]) => url === '/api/execution-gate/unlock',
    ) as [RequestInfo | URL, RequestInit] | undefined;
    expect(unlockCall?.[0]).toBe('/api/execution-gate/unlock');
    expect(unlockCall?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'session_csrf' },
    });
    const unlockBody = unlockCall?.[1].body;
    if (typeof unlockBody !== 'string') throw new Error('Expected JSON request body.');
    const parsedUnlockBody = JSON.parse(unlockBody) as unknown;
    expect(parsedUnlockBody).toMatchObject({ expectedGeneration: 2 });
    expect(
      typeof parsedUnlockBody === 'object' && parsedUnlockBody !== null
        ? (parsedUnlockBody as Record<string, unknown>)['idempotencyKey']
        : undefined,
    ).toMatch(/^unlock_[a-f0-9]{32}$/u);
    expect(manualViewReads).toBeGreaterThan(0);
  });
  it('disables prompt and stop controls offline without issuing mutations', async () => {
    const fetch = mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [project] } },
      { body: { sessions: [session] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
      { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
      { body: { session, messages: [] } },
      { body: { approvals: [] } },
    ]);
    render(<App />);
    await screen.findByRole('heading', { name: 'Managed sessions' });
    await screen.findByLabelText('Message agent');
    expect(
      screen.getByText(/reachable, but its read-only management credential is not configured/u),
    ).toBeTruthy();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    fireEvent(window, new Event('offline'));
    expect((await screen.findAllByText(/never queued/u)).length).toBeGreaterThan(0);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send prompt' }).disabled).toBe(
      true,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stop session' }).disabled).toBe(
      true,
    );
    expect(fetch).toHaveBeenCalledTimes(9);
  });
  it('shows an unavailable provider instead of the configured routing alias', async () => {
    mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [] } },
      { body: { sessions: [] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
    ]);
    render(<App />);
    expect(
      await screen.findByLabelText('Most recently used AI runtime: AI provider: Unavailable'),
    ).toBeTruthy();
    expect(screen.queryByLabelText(/cx\/gpt-safe/u)).toBeNull();
  });
  it('creates a name-only project and makes it immediately selectable for a session', async () => {
    const fetch = mockFetchByPath((url, init) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
      if (url === '/api/projects' && init?.method !== 'POST') return { projects: [] };
      if (url === '/api/sessions') return { sessions: [] };
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url === '/api/projects/create') return project;
      if (url.includes('/git'))
        return { state: 'unavailable', message: 'Git status is unavailable.' };
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Managed sessions' });
    await userEvent.click(screen.getByRole('button', { name: 'Projects' }));
    await userEvent.type(screen.getByLabelText('Project name'), 'RemoteTestApp');
    expect(screen.getByText(/F:\\Projects\\RemoteTestApp/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByText(project.path)).toBeTruthy();
    const createCall = fetch.mock.calls.find((call) => call[0] === '/api/projects/create') as
      [RequestInfo | URL, RequestInit] | undefined;
    expect(createCall?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'session_csrf' },
    });
    expect(JSON.parse(requestBody(createCall))).toEqual({ name: 'RemoteTestApp' });
    await userEvent.click(screen.getByRole('button', { name: 'Console' }));
    expect(screen.getByRole('option', { name: 'Fixture' })).toBeTruthy();
  });
  it.each(['waiting', 'running', 'stopped'] as const)(
    'keeps the %s status in a structured row with shrinkable session text',
    async (state) => {
      const longProject = {
        ...project,
        displayName: 'A very long project name that must not push status outside the session row',
      };
      const listedSession = { ...session, state };
      mockFetch([
        { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
        { body: { projects: [longProject] } },
        { body: { sessions: [listedSession] } },
        { body: unavailableMetrics },
        { body: unavailableOmniRoute },
        { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
        ...(state === 'waiting' || state === 'running'
          ? [{ body: { session: listedSession, messages: [] } }, { body: { approvals: [] } }]
          : []),
      ]);
      render(<App />);
      const select = await screen.findByRole('button', {
        name: new RegExp(
          `${state === 'stopped' ? 'Stopped' : state === 'running' ? 'Running' : 'Waiting'}$`,
          'u',
        ),
      });
      expect(select.classList.contains('session-select')).toBe(true);
      expect(select.querySelector('.session-copy')).not.toBeNull();
      expect(select.querySelector('.status')?.textContent).toBe(
        state === 'stopped' ? 'Stopped' : state === 'running' ? 'Running' : 'Waiting',
      );
      expect(select.closest('.session-row')).not.toBeNull();
    },
  );
  it('deletes a selected stopped session after confirmation and selects the next session', async () => {
    const stopped: Session = { ...session, id: 'session_stopped', state: 'stopped', version: 4 };
    const other: Session = { ...session, id: 'session_other', state: 'stopped', version: 5 };
    const fetch = mockFetchByPath((url, init) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions') return { sessions: [stopped, other] };
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url.includes('/git'))
        return { state: 'unavailable', message: 'Git status is unavailable.' };
      if (url.endsWith('/delete') && init?.method === 'POST')
        return { sessionId: stopped.id, status: 'deleted' };
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<App />);
    expect(await screen.findByText('2')).toBeTruthy();
    const deleteButtons = await screen.findAllByRole('button', {
      name: /Delete Fixture session .*stopped/u,
    });
    const firstDelete = deleteButtons[0];
    if (firstDelete === undefined) throw new Error('Delete control is unavailable.');
    await userEvent.click(firstDelete);
    expect(screen.getByText(/Project files will not be deleted/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /Fixture acc-balanced Stopped/u })).toHaveLength(
        1,
      );
    });
    const deleteCall = fetch.mock.calls.find((call) => requestUrl(call[0]).endsWith('/delete')) as
      [RequestInfo | URL, RequestInit] | undefined;
    expect(JSON.parse(requestBody(deleteCall))).toEqual({
      projectId: project.id,
      expectedVersion: 4,
    });
  });
  it('does not offer deletion for running or waiting sessions and preserves a stopped session on API failure', async () => {
    const stopped: Session = { ...session, id: 'session_stopped', state: 'stopped', version: 4 };
    mockFetchByPath((url, init) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions')
        return {
          sessions: [session, { ...session, id: 'waiting', state: 'waiting' as const }, stopped],
        };
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url.includes('/git'))
        return { state: 'unavailable', message: 'Git status is unavailable.' };
      if (url.endsWith('/manual-view')) return { session, messages: [] };
      if (url.endsWith('/approvals')) return { approvals: [] };
      if (url.endsWith('/delete') && init?.method === 'POST')
        return {
          status: 409,
          body: { error: { code: 'conflict', message: 'Session still has unresolved work.' } },
        };
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<App />);
    expect(await screen.findByText('3')).toBeTruthy();
    const deleteButton = await screen.findByRole('button', {
      name: /Delete Fixture session .*stopped/u,
    });
    expect(
      screen.getAllByRole('button', { name: /Delete Fixture session .*stopped/u }),
    ).toHaveLength(1);
    await userEvent.click(deleteButton);
    await userEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    expect(await screen.findByText('Session still has unresolved work.')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Fixture acc-balanced Stopped/u })).toHaveLength(
      1,
    );
  });
});
