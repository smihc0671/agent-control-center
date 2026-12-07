// @vitest-environment jsdom
import './setup.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEmergencyControl } from '../src/use-emergency-control.js';
import { EmergencyStatus } from '../src/emergency-status.js';
import { SafetyPanel } from '../src/secondary-views.js';
import { api } from '../src/control-api.js';
import type { EmergencyStopSummary } from '../src/emergency-data.js';
import type { ExecutionGateState } from '../src/types.js';
import { emergencyResult } from '../src/emergency-data.js';
import { deferred, setupAppTest } from './app-fixture.js';

const stopped: EmergencyStopSummary = {
  status: 'stopped',
  executionLocked: true,
  latchPersisted: true,
  targetCount: 1,
  stoppedCount: 1,
  forcedCount: 1,
  replayed: false,
};
function Harness({
  authenticated = true,
  owner = true,
  recentPassword = false,
}: {
  readonly authenticated?: boolean;
  readonly owner?: boolean;
  readonly recentPassword?: boolean;
}) {
  const control = useEmergencyControl(authenticated);
  return (
    <>
      <EmergencyStatus control={control} owner={owner} onOpen={() => undefined} />
      {owner ? <SafetyPanel control={control} api={api} recentPassword={recentPassword} /> : null}
    </>
  );
}
describe('authenticated mobile emergency controls', () => {
  beforeEach(() => {
    setupAppTest();
    vi.spyOn(api, 'executionGate').mockResolvedValue({
      status: 'unlocked',
      generation: 1,
      emergencyStopAvailable: true,
    });
    vi.spyOn(api, 'storage').mockResolvedValue({ status: 'ready', reason: 'ready' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  it('requires a separate confirmation, locks the banner immediately and reports only verified exit', async () => {
    const pending = deferred<EmergencyStopSummary>();
    const stop = vi.spyOn(api, 'emergencyStop').mockReturnValue(pending.promise);
    vi.spyOn(api, 'executionGate').mockResolvedValue({
      status: 'locked',
      generation: 2,
      emergencyStopAvailable: true,
    });
    const unlock = vi.spyOn(api, 'unlockExecution');
    render(<Harness />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Emergency stop all owned runtimes' }),
    );
    expect(stop).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    expect(
      await screen.findByText(/Execution locked or emergency outcome unverified/u),
    ).toBeTruthy();
    expect(screen.queryByText(/Owned process exit verified/u)).toBeNull();
    await act(() => {
      pending.resolve(stopped);
      return pending.promise;
    });
    expect(await screen.findByText(/Owned process exit verified/u)).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(unlock).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Unlock execution' }).disabled,
    ).toBe(true);
  });
  it('preserves an uncertain key for explicit retry without automatic requests or unlocking', async () => {
    const stop = vi
      .spyOn(api, 'emergencyStop')
      .mockRejectedValueOnce(new Error('Fixture disconnected'))
      .mockResolvedValueOnce({ ...stopped, replayed: true });
    render(<Harness />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Emergency stop all owned runtimes' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    expect(await screen.findByText(/Outcome is unverified; do not assume stopped/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh safety state' }));
    expect(stop).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Retry same emergency operation' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    expect(stop.mock.calls[0]?.[0]).toBe(stop.mock.calls[1]?.[0]);
    expect(stop).toHaveBeenCalledTimes(2);
  });
  it('never issues or queues an offline stop, including disconnection after confirmation opens', async () => {
    const gate = vi.spyOn(api, 'executionGate');
    const stop = vi.spyOn(api, 'emergencyStop');
    render(<Harness />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Emergency stop all owned runtimes' }),
    );
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    expect(stop).not.toHaveBeenCalled();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    fireEvent(window, new Event('online'));
    await waitFor(() => {
      expect(gate).toHaveBeenCalledTimes(2);
    });
    expect(stop).not.toHaveBeenCalled();
  });
  it('preserves attention-required status and explains failed durable persistence', async () => {
    vi.spyOn(api, 'emergencyStop').mockResolvedValue({
      ...stopped,
      status: 'attention_required',
      stoppedCount: 0,
      latchPersisted: false,
    });
    render(<Harness />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Emergency stop all owned runtimes' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    expect(
      await screen.findByText(
        /Attention required: process exit or durable protection is unverified/u,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Database lock persistence failed/u)).toBeTruthy();
    expect(screen.queryByText(/Owned process exit verified/u)).toBeNull();
  });
  it('hides owner-global controls from collaborators', async () => {
    const gate = vi.spyOn(api, 'executionGate');
    render(<Harness owner={false} />);
    await waitFor(() => {
      expect(gate).toHaveBeenCalled();
    });
    expect(screen.queryByRole('button', { name: /Emergency/u })).toBeNull();
  });
  it('suppresses double submission and ignores a late acknowledgement after sign-out', async () => {
    const pending = deferred<EmergencyStopSummary>();
    const stop = vi.spyOn(api, 'emergencyStop').mockReturnValue(pending.promise);
    const view = render(<Harness />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Emergency stop all owned runtimes' }),
    );
    const confirm = screen.getByRole('button', { name: 'Confirm emergency stop' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(stop).toHaveBeenCalledTimes(1);
    view.rerender(<Harness authenticated={false} />);
    await act(() => {
      pending.resolve(stopped);
      return pending.promise;
    });
    expect(screen.queryByText(/Owned process exit verified/u)).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it('ignores an older unlock acknowledgement after a newer emergency and retains its retry key', async () => {
    const pendingUnlock = deferred<ExecutionGateState>();
    vi.spyOn(api, 'executionGate').mockResolvedValue({
      status: 'locked',
      generation: 2,
      emergencyStopAvailable: true,
    });
    vi.spyOn(api, 'unlockExecution').mockReturnValue(pendingUnlock.promise);
    const stop = vi.spyOn(api, 'emergencyStop').mockResolvedValue(stopped);
    render(<Harness recentPassword />);
    await screen.findByRole('heading', { name: 'Locked' });
    await userEvent.click(screen.getByRole('button', { name: 'Unlock execution' }));
    await userEvent.click(
      screen.getByRole('button', { name: 'Emergency stop all owned runtimes' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    await screen.findByText(/Owned process exit verified/u);
    await act(() => {
      pendingUnlock.resolve({ status: 'unlocked', generation: 3 });
      return pendingUnlock.promise;
    });
    expect(screen.getByText(/Execution locked or emergency outcome unverified/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Retry same emergency operation' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency stop' }));
    expect(stop).toHaveBeenCalledTimes(2);
    expect(stop.mock.calls[0]?.[0]).toBe(stop.mock.calls[1]?.[0]);
  });
  it('does not overwrite a newer observed locked generation with an older unlock response', async () => {
    const pending = deferred<ExecutionGateState>();
    const gate = vi
      .spyOn(api, 'executionGate')
      .mockResolvedValue({ status: 'locked', generation: 2, emergencyStopAvailable: true });
    vi.spyOn(api, 'unlockExecution').mockReturnValue(pending.promise);
    render(<Harness recentPassword />);
    await screen.findByRole('heading', { name: 'Locked' });
    await userEvent.click(screen.getByRole('button', { name: 'Unlock execution' }));
    gate.mockResolvedValue({ status: 'locked', generation: 4, emergencyStopAvailable: true });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh safety state' }));
    await screen.findByText('4');
    await act(() => {
      pending.resolve({ status: 'unlocked', generation: 3 });
      return pending.promise;
    });
    expect(screen.getByRole('heading', { name: 'Locked' })).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
  });
  it.each([
    null,
    {},
    { ...stopped, executionLocked: false },
    { ...stopped, stoppedCount: 0 },
    { ...stopped, targetCount: -1 },
  ])('rejects unverified or contradictory acknowledgements %j', (value) => {
    expect(() => emergencyResult(value)).toThrow();
  });
});
