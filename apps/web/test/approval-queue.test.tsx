// @vitest-environment jsdom
import './setup.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalQueue } from '../src/approval-queue.js';
import { api } from '../src/control-api.js';
import type { PendingApproval } from '../src/types.js';
import { deferred, session, setupAppTest } from './app-fixture.js';

const approval: PendingApproval = {
  id: 'approval_1',
  sessionId: session.id,
  action: 'read',
  resources: ['src/<unsafe>.ts'],
  risk: 'elevated',
  policyEffect: 'ask',
  state: 'pending',
  nativeDelivery: 'pending',
  createdAt: '2026-11-05T17:00:00.000Z',
  expiresAt: '2026-11-05T17:05:00.000Z',
  version: 1,
};
function props() {
  return {
    approvals: [approval],
    session,
    project: 'Fixture',
    recentPassword: true,
    streamStatus: 'live' as const,
    readAt: Date.now(),
    fresh: true,
    onRefresh: vi.fn(),
    onResolved: vi.fn(),
  };
}
const ack = {
  approvalId: approval.id,
  state: 'approved' as const,
  nativeDelivery: 'confirmed' as const,
  version: 2,
};

describe('mobile structured approval review', () => {
  beforeEach(() => {
    setupAppTest();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-05T17:01:00.000Z'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shows exact resources as text and requires confirmation with a bound single request', async () => {
    const decide = vi.spyOn(api, 'decideApproval').mockResolvedValue(ack);
    const p = props();
    const view = render(<ApprovalQueue {...p} />);
    expect(screen.getByText('src/<unsafe>.ts').tagName).toBe('CODE');
    expect(view.container.querySelector('unsafe')).toBeNull();
    expect(screen.getByText(/Project: Fixture.*Session: session_1/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Approve once' }));
    expect(decide).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm approve once' }));
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      approvalId: approval.id,
      projectId: session.projectId,
      sessionId: session.id,
      expectedVersion: 1,
      decision: 'approve_once',
      idempotencyKey: 'approval_12345678123412341234123456789abc',
    });
    expect(p.onResolved).toHaveBeenCalledWith(approval.id);
  });

  it('cancels without issuing a decision and confirms denial separately', async () => {
    const decide = vi.spyOn(api, 'decideApproval').mockResolvedValue({ ...ack, state: 'denied' });
    render(<ApprovalQueue {...props()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel decision' }));
    expect(decide).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm denial' }));
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'deny' }));
  });

  it.each([
    ['offline', { streamStatus: 'offline' as const }],
    ['stale', { fresh: false }],
    ['old snapshot', { readAt: Date.parse('2026-11-05T16:59:00.000Z') }],
    ['recent password required', { recentPassword: false }],
    ['terminal session', { session: { ...session, state: 'stopped' as const } }],
  ])('disables decisions when %s', (_name, change) => {
    render(<ApprovalQueue {...props()} {...change} />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve once' }).disabled).toBe(
      true,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(true);
  });

  it.each([
    ['expired', { expiresAt: '2026-11-05T17:00:00.000Z' }],
    ['invalid expiry', { expiresAt: 'invalid' }],
    ['unknown delivery', { nativeDelivery: 'unknown' as const }],
    ['resolved', { state: 'approved' }],
    ['session mismatch', { sessionId: 'another_session' }],
  ])('blocks an %s request', (_name, change) => {
    render(<ApprovalQueue {...props()} approvals={[{ ...approval, ...change }]} />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(true);
  });

  it.each([{ risk: 'high' }, { risk: 'unknown' }, { policyEffect: 'deny' as const }])(
    'never approves disallowed risk/policy %j',
    (change) => {
      render(<ApprovalQueue {...props()} approvals={[{ ...approval, ...change }]} />);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve once' }).disabled).toBe(
        true,
      );
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(false);
    },
  );

  it('invalidates confirmation when the request changes without trusting its old version', async () => {
    const decide = vi.spyOn(api, 'decideApproval');
    const p = props();
    const view = render(<ApprovalQueue {...p} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve once' }));
    view.rerender(<ApprovalQueue {...p} approvals={[{ ...approval, resources: ['other.ts'] }]} />);
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm approve once' }).disabled,
    ).toBe(true);
    expect(screen.getByText(/Request changed or disappeared/u)).toBeTruthy();
    expect(decide).not.toHaveBeenCalled();
  });

  it('rechecks expiry and connectivity at the click even before a render timer runs', async () => {
    const decide = vi.spyOn(api, 'decideApproval');
    render(<ApprovalQueue {...props()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve once' }));
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(approval.expiresAt));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm approve once' }));
    expect(decide).not.toHaveBeenCalled();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-05T17:01:00.000Z'));
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm approve once' }));
    expect(decide).not.toHaveBeenCalled();
  });

  it('expires a displayed confirmation while idle', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const p = props();
    p.approvals = [{ ...approval, expiresAt: '2026-11-05T17:01:01.000Z' }];
    render(<ApprovalQueue {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve once' }));
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-05T17:01:02.000Z'));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm approve once' }).disabled,
    ).toBe(true);
  });

  it('prevents double submission and blocks both decisions after an ambiguous result until authoritative change', async () => {
    const pending = deferred<typeof ack>();
    const decide = vi.spyOn(api, 'decideApproval').mockReturnValue(pending.promise);
    const p = props();
    const view = render(<ApprovalQueue {...p} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve once' }));
    const button = screen.getByRole('button', { name: 'Confirm approve once' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(decide).toHaveBeenCalledTimes(1);
    await act(() => {
      pending.resolve({ ...ack, approvalId: 'wrong_ack' });
      return pending.promise;
    });
    await waitFor(() => {
      expect(p.onRefresh).toHaveBeenCalledTimes(1);
    });
    expect(p.onResolved).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Refresh approval state' }));
    view.rerender(<ApprovalQueue {...p} readAt={Date.now()} />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve once' }).disabled).toBe(
      true,
    );
    expect(decide).toHaveBeenCalledTimes(1);
    view.rerender(
      <ApprovalQueue {...p} approvals={[{ ...approval, version: 2, nativeDelivery: 'unknown' }]} />,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(true);
  });
});
