// @vitest-environment jsdom
import './setup.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  emit,
  emitAssistantText,
  emitSnapshot,
  activity,
  deferred,
} from './app-fixture.js';

describe('mobile streamed reconciliation', () => {
  beforeEach(setupAppTest);
  it('shows only selected-session sanitized tool activity and deduplicates reconnect replay', async () => {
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
    emit('tool.started', {
      globalSequence: 20,
      sessionId: session.id,
      type: 'tool.started',
      level: 'info',
      ingestedAt: '2026-09-22T00:03:00.000Z',
      payload: { toolName: 'read', status: 'running', arguments: 'never display this' },
    });
    expect(await screen.findByText('Read tool')).toBeTruthy();
    expect(screen.getAllByText('Running').length).toBeGreaterThan(0);
    expect(screen.queryByText('never display this')).toBeNull();
    const completed = {
      globalSequence: 21,
      sessionId: session.id,
      type: 'tool.completed',
      level: 'info',
      ingestedAt: '2026-09-22T00:03:02.500Z',
      payload: { toolName: 'read', status: 'completed', durationMs: 2_500 },
    };
    emit('tool.completed', completed);
    emit('tool.completed', completed);
    emit('tool.completed', {
      ...completed,
      globalSequence: 22,
      sessionId: 'session_other',
      payload: { toolName: 'write', status: 'completed', durationMs: 30 },
    });
    expect(await screen.findByText(/2\.5 s/u)).toBeTruthy();
    expect(screen.getAllByText(/Completed/u).length).toBeGreaterThan(0);
    expect(screen.queryByText('Write tool')).toBeNull();
  });
  it('streams cumulative assistant text and reconciles the final message without duplication', async () => {
    const finalView = deferred<unknown>();
    mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [project] } },
      { body: { sessions: [session] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
      { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
      { body: finalView.promise },
      { body: { approvals: [] } },
    ]);
    render(<App />);
    await screen.findByRole('heading', { name: 'Live activity' });
    FakeEventSource.latest?.onopen?.();
    emitAssistantText({ sequence: 30, text: 'Hel' });
    expect(await screen.findByText('Hel')).toBeTruthy();
    expect(screen.getByText('Streaming')).toBeTruthy();
    emitAssistantText({
      sequence: 31,
      text: 'Hello world',
      extra: { arguments: 'raw tool arguments', reasoning: 'hidden chain' },
    });
    emitAssistantText({ sequence: 32, text: 'another session', sessionId: 'session_other' });
    emitAssistantText({ sequence: 33, text: 'hidden reasoning', role: 'reasoning' });
    expect(await screen.findByText('Hello world')).toBeTruthy();
    expect(screen.queryByText('Hel')).toBeNull();
    expect(screen.queryByText('raw tool arguments')).toBeNull();
    expect(screen.queryByText('hidden chain')).toBeNull();
    expect(screen.queryByText('another session')).toBeNull();
    expect(screen.queryByText('hidden reasoning')).toBeNull();
    finalView.resolve({
      session: { ...session, state: 'waiting', version: 4 },
      messages: [
        { id: 'user_1', role: 'user', text: 'Question' },
        {
          id: 'message_1',
          role: 'assistant',
          text: 'Hello world',
          sourceAt: '2026-09-22T00:04:00.000Z',
        },
      ],
    });
    expect(await screen.findByText('Question')).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText('Streaming')).toBeNull();
      expect(screen.getAllByText('Hello world')).toHaveLength(1);
    });
  });
  it('reconciles the final response and session status from lifecycle events without reload', async () => {
    let completed = false;
    let manualReads = 0;
    mockFetchByPath((url) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions')
        return {
          sessions: [
            {
              ...session,
              state: completed ? ('waiting' as const) : ('running' as const),
              version: 4,
            },
          ],
        };
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url.includes('/git'))
        return { state: 'unavailable', message: 'Git status is unavailable.' };
      if (url.endsWith('/manual-view')) {
        manualReads += 1;
        return {
          session: { ...session, state: completed ? 'waiting' : 'running', version: 4 },
          messages: completed
            ? [{ id: 'message_final', role: 'assistant', text: 'Finished automatically' }]
            : [],
          ...(completed
            ? {
                latestPrompt: {
                  id: 'prompt_1',
                  state: 'completed',
                  createdAt: '2026-09-22T00:04:00.000Z',
                  completedAt: '2026-09-22T00:04:03.000Z',
                },
              }
            : {}),
        };
      }
      if (url.endsWith('/approvals')) return { approvals: [] };
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Live activity' });
    await waitFor(() => {
      expect(manualReads).toBeGreaterThan(0);
    });
    completed = true;
    emit('session.status', activity(71, 'session.status', { state: 'waiting' }));
    expect(await screen.findByText('Finished automatically')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getAllByText('Waiting').length).toBeGreaterThan(0);
      expect(screen.getByText(/Execution completed\./u)).toBeTruthy();
    });
  });
  it('shows collaborator-created sessions from an authorized reconnect snapshot', async () => {
    mockFetch([
      { body: { authenticated: true, csrfToken: 'session_csrf', recentPassword: true } },
      { body: { projects: [project] } },
      { body: { sessions: [] } },
      { body: unavailableMetrics },
      { body: unavailableOmniRoute },
      { body: { state: 'unavailable', message: 'Git status is unavailable.' } },
      { body: { session, messages: [] } },
      { body: { approvals: [] } },
    ]);
    render(<App />);
    await screen.findByText('No session history is available.');
    emitSnapshot(80, [session]);
    expect(
      await screen.findByRole('button', { name: /Fixture acc-balanced Running/u }),
    ).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Live activity' })).toBeTruthy();
  });
  it('reconciles collaborator-created sessions after a lifecycle event', async () => {
    let refreshes = 0;
    const collaboratorSession: Session = { ...session, id: 'session_collaborator' };
    mockFetchByPath((url) => {
      if (url === '/api/auth/session')
        return { authenticated: true, csrfToken: 'session_csrf', recentPassword: true };
      if (url === '/api/projects') return { projects: [project] };
      if (url === '/api/sessions') {
        refreshes += 1;
        return { sessions: refreshes === 1 ? [] : [collaboratorSession] };
      }
      if (url === '/api/host/metrics') return unavailableMetrics;
      if (url === '/api/integrations/omniroute/summary') return unavailableOmniRoute;
      if (url.includes('/git'))
        return { state: 'unavailable', message: 'Git status is unavailable.' };
      if (url.endsWith('/manual-view')) return { session: collaboratorSession, messages: [] };
      if (url.endsWith('/approvals')) return { approvals: [] };
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<App />);
    await screen.findByText('No session history is available.');
    await waitFor(() => {
      expect(refreshes).toBe(1);
      expect(FakeEventSource.latest?.listeners.has('session.status')).toBe(true);
    });
    emit(
      'session.status',
      activity(85, 'session.status', { state: 'running' }, collaboratorSession.id),
    );
    expect(
      await screen.findByRole('button', { name: /Fixture acc-balanced Running/u }),
    ).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Live activity' })).toBeTruthy();
  });
  it('follows streamed events only while the user is near the timeline bottom', async () => {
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
    const heading = await screen.findByRole('heading', { name: 'Live activity' });
    const timeline = heading.closest<HTMLElement>('.timeline');
    if (timeline === null) throw new Error('Timeline is unavailable.');
    Object.defineProperties(timeline, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 300 },
    });
    timeline.scrollTop = 200;
    fireEvent.scroll(timeline);
    emit('tool.started', activity(90, 'tool.started', { toolName: 'read', status: 'running' }));
    await screen.findByText('Read tool');
    expect(timeline.scrollTop).toBe(200);
    timeline.scrollTop = 650;
    fireEvent.scroll(timeline);
    emit(
      'tool.completed',
      activity(91, 'tool.completed', { toolName: 'read', status: 'completed' }),
    );
    await waitFor(() => {
      expect(timeline.scrollTop).toBe(1_000);
    });
  });
});
