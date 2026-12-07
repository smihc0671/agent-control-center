// @vitest-environment jsdom
import './setup.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app.js';
import {
  setupAppTest,
  project,
  session,
  FakeEventSource,
  mockFetch,
  mockFetchByPath,
  unavailableMetrics,
  unavailableOmniRoute,
  emit,
  emitAssistantText,
  deferred,
} from './app-fixture.js';

describe('mobile prompt, isolation and safety', () => {
  beforeEach(setupAppTest);
  it('shows a persisted generic last-prompt error while the healthy session remains waiting', async () => {
    mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [project] } },
      { body: { sessions: [session] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
      { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
      {
        body: {
          session: { ...session, state: 'waiting', version: 4 },
          messages: [],
          latestPrompt: {
            id: 'prompt_1',
            state: 'failed',
            errorCode: 'native_session_error',
            createdAt: '2026-09-22T00:04:00.000Z',
            failedAt: '2026-09-22T00:04:02.000Z',
          },
        },
      },
      { body: { approvals: [] } },
    ]);
    render(<App />);
    expect((await screen.findAllByText('Waiting')).length).toBeGreaterThan(0);
    expect(await screen.findByText('Last prompt failed.')).toBeTruthy();
    expect(
      screen.getAllByText(/OpenCode reported a session error before completing it/u).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/The prompt was not retried/u)).toBeTruthy();
  });
  it.each([
    {
      state: 'accepted',
      timestamp: { acceptedAt: '2026-09-22T00:04:01.000Z' },
      message: 'Delivery accepted; completion is not yet confirmed.',
    },
    {
      state: 'completed',
      timestamp: { completedAt: '2026-09-22T00:04:03.000Z' },
      message: 'Execution completed.',
    },
  ])('keeps the persisted $state prompt outcome distinct after refresh', async (outcome) => {
    mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [project] } },
      { body: { sessions: [session] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
      { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
      {
        body: {
          session: { ...session, state: 'waiting', version: 4 },
          messages: [],
          latestPrompt: {
            id: 'prompt_1',
            state: outcome.state,
            createdAt: '2026-09-22T00:04:00.000Z',
            ...outcome.timestamp,
          },
        },
      },
      { body: { approvals: [] } },
    ]);
    render(<App />);
    expect(
      await screen.findByText(new RegExp(outcome.message.replace('.', '\\.'), 'u')),
    ).toBeTruthy();
    expect(
      screen.getAllByText(outcome.state === 'accepted' ? 'Accepted' : 'Completed').length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText('Last prompt failed.')).toBeNull();
  });
  it('renders only allowlisted event detail and keeps raw event payload fields hidden', async () => {
    mockFetch([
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
    await screen.findByRole('heading', { name: 'Live activity' });
    emit('session.status', {
      globalSequence: 60,
      sessionId: session.id,
      type: 'session.status',
      level: 'error',
      ingestedAt: '2026-09-22T00:05:00.000Z',
      payload: {
        state: 'failed',
        reason: 'native_session_error',
        rawError: 'private provider response',
        command: 'never show this command',
      },
    });
    expect(await screen.findByText('Failed · Native session error')).toBeTruthy();
    expect(screen.queryByText('private provider response')).toBeNull();
    expect(screen.queryByText('never show this command')).toBeNull();
    emit('session.status', {
      globalSequence: 61,
      sessionId: session.id,
      type: 'session.status',
      level: 'error',
      ingestedAt: '2026-09-22T00:05:01.000Z',
      payload: { state: 'failed', reason: 'private prompt content in an allowlisted field' },
    });
    expect(await screen.findAllByText('Failed')).toHaveLength(1);
    expect(screen.queryByText('private prompt content in an allowlisted field')).toBeNull();
  });
  it('prevents a second prompt mutation while the first request is in flight', async () => {
    const promptResult = deferred<unknown>();
    const fetch = mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [project] } },
      { body: { sessions: [session] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
      { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
      { body: { session, messages: [] } },
      { body: { approvals: [] } },
      { body: promptResult.promise },
    ]);
    render(<App />);
    const prompt = await screen.findByLabelText('Message agent');
    await userEvent.type(prompt, 'One focused request');
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send prompt' });
    const form = send.closest('form');
    if (form === null) throw new Error('Prompt form is unavailable.');
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => {
      expect(send.disabled).toBe(true);
    });
    const promptCalls = fetch.mock.calls.filter((call) => {
      const path = call[0];
      const url = typeof path === 'string' ? path : path instanceof URL ? path.href : path.url;
      return url.endsWith(`/api/sessions/${session.id}/prompts`);
    });
    expect(promptCalls).toHaveLength(1);
    promptResult.resolve({
      promptId: 'prompt_1',
      sentAt: '2026-09-22T00:06:00.000Z',
      acceptedAt: '2026-09-22T00:06:01.000Z',
    });
    expect(await screen.findByText(/Accepted/u)).toBeTruthy();
  });
  it('reuses the prompt idempotency key when retrying an uncertain response', async () => {
    let promptAttempts = 0;
    const keys: string[] = [];
    mockFetchByPath((url, init) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions') return { sessions: [session] };
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url.endsWith('/git')) return { state: 'unavailable', message: 'Git unavailable.' };
      if (url.endsWith('/manual')) return { session, messages: [] };
      if (url.endsWith('/approvals')) return { approvals: [] };
      if (url.endsWith('/prompts')) {
        if (typeof init?.body !== 'string') throw new Error('Expected prompt JSON body.');
        const body = JSON.parse(init.body) as { idempotencyKey: string };
        keys.push(body.idempotencyKey);
        promptAttempts += 1;
        if (promptAttempts === 1) throw new Error('response lost');
        return {
          promptId: 'prompt_1',
          sentAt: '2026-09-22T00:06:00.000Z',
          acceptedAt: '2026-09-22T00:06:01.000Z',
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Message agent'), 'Retry exactly once');
    await userEvent.click(screen.getByRole('button', { name: 'Send prompt' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Retry same operation' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send prompt' }));
    expect(await screen.findByText(/Accepted/u)).toBeTruthy();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });
  it('keeps partial text during reconnect and replaces replayed cumulative snapshots', async () => {
    mockFetch([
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
    await screen.findByRole('heading', { name: 'Live activity' });
    FakeEventSource.latest?.onopen?.();
    emitAssistantText({ sequence: 40, text: 'Still working' });
    expect(await screen.findByText('Still working')).toBeTruthy();
    FakeEventSource.latest?.onerror?.();
    expect(await screen.findByText('Stream interrupted')).toBeTruthy();
    emitAssistantText({ sequence: 40, text: 'replayed stale text' });
    expect(screen.queryByText('replayed stale text')).toBeNull();
    expect(screen.getByText('Still working')).toBeTruthy();
    FakeEventSource.latest?.onopen?.();
    emitAssistantText({ sequence: 41, text: 'Still working safely' });
    expect(await screen.findByText('Still working safely')).toBeTruthy();
    expect(screen.queryByText('Still working')).toBeNull();
    expect(screen.getByText('Streaming')).toBeTruthy();
  });
  it('switches conversations without leaking text from the previous session', async () => {
    const secondProject = { ...project, id: 'project_2', displayName: 'Second fixture' };
    const secondSession = { ...session, id: 'session_2', projectId: secondProject.id };
    mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [project, secondProject] } },
      { body: { sessions: [session, secondSession] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
      { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
      { body: { session, messages: [] } },
      { body: { approvals: [] } },
      { body: { state: 'available', branch: 'second-project', changedCount: 0 } },
      { body: { session: secondSession, messages: [] } },
      { body: { approvals: [] } },
    ]);
    render(<App />);
    await screen.findByRole('heading', { name: 'Live activity' });
    FakeEventSource.latest?.onopen?.();
    emitAssistantText({ sequence: 50, text: 'First response' });
    emitAssistantText({ sequence: 51, text: 'Second response', sessionId: secondSession.id });
    expect(await screen.findByText('First response')).toBeTruthy();
    expect(screen.queryByText('Second response')).toBeNull();
    await userEvent.click(
      screen.getByRole('button', { name: /Second fixture acc-balanced Running/u }),
    );
    expect(await screen.findByText('Second response')).toBeTruthy();
    expect(screen.queryByText('First response')).toBeNull();
    expect(await screen.findByText('second-project')).toBeTruthy();
  });
  it('shows the server refusal reason and requires recent password state to unlock', async () => {
    mockFetch(
      [
        { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
        { body: { projects: [] } },
        { body: { sessions: [] } },
        { body: unavailableMetrics },
        { body: unavailableOmniRoute },
        {
          status: 409,
          body: {
            error: {
              code: 'conflict',
              message: 'Emergency unlock requires verified process exit.',
            },
          },
        },
      ],
      { status: 'locked', generation: 4, reason: 'emergency_stop', emergencyStopAvailable: true },
    );
    render(<App />);
    await screen.findByRole('heading', { name: 'Managed sessions' });
    await userEvent.click(screen.getByRole('button', { name: 'Safety' }));
    const unlock = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Unlock execution',
    });
    expect(unlock.disabled).toBe(false);
    await userEvent.click(unlock);
    expect(
      await screen.findByText('Emergency unlock requires verified process exit.'),
    ).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Locked' })).toBeTruthy();
  });
  it('does not offer unlock without recent password authentication', async () => {
    mockFetch(
      [
        { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: false } },
        { body: { projects: [] } },
        { body: { sessions: [] } },
        { body: unavailableMetrics },
        { body: unavailableOmniRoute },
      ],
      {
        status: 'locked',
        generation: 4,
        reason: 'unclean_control_server_exit',
        emergencyStopAvailable: true,
      },
    );
    render(<App />);
    await screen.findByRole('heading', { name: 'Managed sessions' });
    await userEvent.click(screen.getByRole('button', { name: 'Safety' }));
    expect(await screen.findByText(/Recent password authentication is required/u)).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Unlock execution' }).disabled,
    ).toBe(true);
  });
});
