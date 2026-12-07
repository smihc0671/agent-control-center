// @vitest-environment jsdom

import './setup.js';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/app.js';

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;

  addEventListener() {
    return undefined;
  }

  close() {
    return undefined;
  }
}

const project = {
  id: 'project_1',
  displayName: 'Fixture',
  path: 'F:\\Projects\\Fixture',
  enabledAdapters: ['opencode'],
  version: 1,
};

describe('manual session start', () => {
  beforeEach(() => {
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('crypto', { randomUUID: () => '12345678-1234-1234-1234-123456789abc' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  it('defaults to Auto, sends the first prompt once, and displays the selected Combo', async () => {
    const fetch = startFixture('acc-balanced');
    render(<App />);
    await screen.findByRole('heading', { name: 'Managed sessions' });
    expect(screen.queryByRole('combobox', { name: 'Task kind' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Tool requirement' })).toBeNull();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Model route' }).value).toBe(
      'auto',
    );

    await userEvent.type(screen.getByLabelText('First prompt'), 'Add a unit test for the parser.');
    await userEvent.click(screen.getByRole('button', { name: 'Start session' }));
    expect((await screen.findAllByText('acc-balanced')).length).toBeGreaterThan(0);
    expect(screen.getByText('Selected Combo')).toBeTruthy();
    const body = startBody(fetch);
    expect(body).toMatchObject({
      projectId: project.id,
      disposable: false,
      modelChoice: 'auto',
      firstPrompt: 'Add a unit test for the parser.',
    });
    expect(body).not.toHaveProperty('taskKind');
    expect(body).not.toHaveProperty('toolRequirement');
    expect(
      fetch.mock.calls.filter(([path]) =>
        (typeof path === 'string' ? path : path instanceof URL ? path.href : path.url).includes(
          '/prompts',
        ),
      ),
    ).toHaveLength(0);
  });

  it.each([
    ['Simple', 'simple'],
    ['Balanced', 'balanced'],
    ['Strong', 'strong'],
  ] as const)('submits the explicit %s selection', async (label, value) => {
    const fetch = startFixture(`acc-${value}`);
    render(<App />);
    await screen.findByRole('heading', { name: 'Managed sessions' });
    await userEvent.selectOptions(screen.getByLabelText('Model route'), value);
    await userEvent.type(screen.getByLabelText('First prompt'), 'Implement this task.');
    await userEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await screen.findAllByText(`acc-${value}`);
    expect(startBody(fetch)).toMatchObject({ modelChoice: value });
  });

  it('shows configured identity separately and observed identity as unavailable', async () => {
    startFixture('acc-strong');
    render(<App />);
    await screen.findByRole('heading', { name: 'Managed sessions' });
    await userEvent.type(screen.getByLabelText('First prompt'), 'Make this better.');
    await userEvent.click(screen.getByRole('button', { name: 'Start session' }));
    expect(await screen.findByText('Configured native model')).toBeTruthy();
    expect(screen.getByText('Observed provider/model')).toBeTruthy();
    expect(screen.getAllByText('N/A').length).toBeGreaterThan(0);
  });
});

function startFixture(modelId: string) {
  const session = {
    id: 'session_started',
    projectId: project.id,
    adapterType: 'opencode',
    modelId,
    configuredNativeModel:
      modelId === 'acc-simple'
        ? 'omniroute/cx/gpt-5.6-sol-low'
        : modelId === 'acc-balanced'
          ? 'omniroute/cx/gpt-5.6-sol-medium'
          : 'omniroute/cx/gpt-5.6-sol-high',
    state: 'running',
    controlStatus: 'normal',
    retryCount: 0,
    createdAt: '2026-09-27T00:00:00.000Z',
    updatedAt: '2026-09-27T00:00:00.000Z',
    version: 3,
  };
  const fetch = vi.fn((path: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof path === 'string' ? path : path instanceof URL ? path.href : path.url;
    let body: unknown;
    if (url === '/api/auth/session') {
      body = { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
    } else if (url === '/api/projects') body = { projects: [project] };
    else if (url === '/api/execution-gate')
      body = { status: 'unlocked', generation: 1, emergencyStopAvailable: true };
    else if (url === '/api/sessions' && init?.method === 'POST') {
      body = {
        session,
        firstPrompt: {
          promptId: 'prompt_started',
          sentAt: '2026-09-27T00:00:00.000Z',
          acceptedAt: '2026-09-27T00:00:00.000Z',
        },
      };
    } else if (url === '/api/sessions') body = { sessions: [] };
    else if (url.endsWith('/manual-view')) body = { session, messages: [] };
    else if (url.endsWith('/approvals')) body = { approvals: [] };
    else if (url === '/api/host/metrics') {
      body = {
        stale: true,
        host: {},
        ownedProcesses: {},
        pressure: { allowed: false, level: 'unavailable', reasons: [] },
      };
    } else if (url === '/api/integrations/omniroute/summary') {
      body = {
        availability: 'unavailable',
        healthy: false,
        scope: 'host_day_aggregate',
        activeRuntime: {
          scope: 'most_recent_host_request',
          status: 'waiting',
          updatedAt: '2026-09-22T00:00:00.000Z',
        },
        sampledAt: '2026-09-27T00:00:00.000Z',
      };
    } else if (url.includes('/git')) body = { state: 'unavailable' };
    else throw new Error(`Unexpected fetch: ${url}`);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    } as Response);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function startBody(fetch: ReturnType<typeof startFixture>): Readonly<Record<string, unknown>> {
  const call = fetch.mock.calls.find(
    ([path, init]) => path === '/api/sessions' && init?.method === 'POST',
  );
  if (typeof call?.[1]?.body !== 'string') throw new Error('Expected JSON request body.');
  return JSON.parse(call[1].body) as Readonly<Record<string, unknown>>;
}
