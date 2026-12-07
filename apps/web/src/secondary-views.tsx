import { useRef, useState } from 'react';

import type { ApiClient } from './api.js';
import type { ActivityEvent } from './types.js';
import type { EmergencyControl } from './use-emergency-control.js';
import { StorageStatusPanel } from './storage-status.js';
import type { StreamStatus } from './use-event-stream.js';
import {
  ConnectionBanner,
  EmptyState,
  EventRow,
  humanize,
  message,
  Notice,
  PageTitle,
  Status,
} from './ui.js';

export function Activity({
  events,
  status,
}: {
  readonly events: ActivityEvent[];
  readonly status: StreamStatus;
}) {
  return (
    <div className="content-stack">
      <PageTitle
        title="Activity"
        description="Bounded operational events from the authenticated server stream."
      />
      <section className="panel">
        <ConnectionBanner status={status} compact />
        {events.length === 0 ? (
          <EmptyState>No live activity has arrived.</EmptyState>
        ) : (
          events
            .slice()
            .reverse()
            .map((event) => <EventRow event={event} key={event.globalSequence} />)
        )}
      </section>
    </div>
  );
}

export function SafetyPanel({
  api,
  recentPassword,
  control,
}: {
  readonly api: Pick<ApiClient, 'executionGate' | 'unlockExecution'>;
  readonly recentPassword: boolean;
  readonly control: EmergencyControl;
}) {
  const latch = control.gate;
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmStop, setConfirmStop] = useState(false);
  const unlockSending = useRef(false);

  const unlock = async () => {
    if (latch?.status !== 'locked' || unlockSending.current || control.pending) return;
    unlockSending.current = true;
    setUnlocking(true);
    setError(undefined);
    try {
      if (!navigator.onLine) throw new Error('Offline. Emergency unlock is not queued.');
      control.update(await api.unlockExecution(latch.generation));
      await control.refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setUnlocking(false);
      unlockSending.current = false;
    }
  };

  return (
    <div className="content-stack">
      <PageTitle
        title="Safety"
        description="Emergency control is intentionally separate from normal session actions."
      />
      <button className="secondary-button" onClick={() => void control.refresh()}>
        Refresh safety state
      </button>
      {control.error === undefined ? null : <Notice tone="danger">{control.error}</Notice>}
      {error === undefined ? null : <Notice tone="danger">{error}</Notice>}
      {latch === undefined ? null : (
        <section className="panel" aria-labelledby="execution-gate-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Execution gate</p>
              <h2 id="execution-gate-title">{humanize(latch.status)}</h2>
            </div>
            <Status tone={latch.status === 'locked' ? 'danger' : 'good'}>{latch.status}</Status>
          </div>
          <dl className="fact-grid">
            <div>
              <dt>Generation</dt>
              <dd>{latch.generation}</dd>
            </div>
            <div>
              <dt>Reason</dt>
              <dd>{latch.reason ?? 'None'}</dd>
            </div>
          </dl>
          {latch.status === 'locked' && !recentPassword ? (
            <Notice tone="warning">
              Recent password authentication is required. Sign out and sign in again before
              unlocking.
            </Notice>
          ) : null}
          <button
            className="secondary-button"
            disabled={
              latch.status !== 'locked' ||
              !recentPassword ||
              unlocking ||
              control.pending ||
              !navigator.onLine
            }
            onClick={() => void unlock()}
          >
            {unlocking ? 'Unlocking...' : 'Unlock execution'}
          </button>
          <small>
            Unlock succeeds only when process exit is verified and no emergency stop operation is
            unresolved.
          </small>
        </section>
      )}
      <section className="panel emergency-panel">
        <p className="eyebrow">Emergency only</p>
        <h2>Stop all owned agent runtimes</h2>
        <p>
          This control requires a live connection and will lock future execution. It will never
          restart or shut down the PC.
        </p>
        {confirmStop ? (
          <div className="confirm-row">
            <button
              className="secondary-button"
              disabled={control.pending}
              onClick={() => {
                setConfirmStop(false);
              }}
            >
              Cancel emergency stop
            </button>
            <button
              className="emergency-button"
              disabled={control.pending || !navigator.onLine}
              onClick={() => {
                setConfirmStop(false);
                void control.stop();
              }}
            >
              Confirm emergency stop
            </button>
          </div>
        ) : (
          <button
            className="emergency-button"
            disabled={
              control.pending || !navigator.onLine || latch?.emergencyStopAvailable === false
            }
            onClick={() => {
              setConfirmStop(true);
            }}
          >
            {control.pending
              ? 'Stopping owned runtimes...'
              : control.uncertain
                ? 'Retry same emergency operation'
                : 'Emergency stop all owned runtimes'}
          </button>
        )}
        <small>
          Stops only runtimes owned by this server. Never queued offline. A retry keeps the same
          operation key; it does not unlock execution.
        </small>
        {control.result === undefined ? null : (
          <Notice tone={control.result.status === 'stopped' ? 'warning' : 'danger'}>
            {control.result.status === 'stopped'
              ? 'Owned process exit verified.'
              : 'Attention required: process exit or durable protection is unverified.'}{' '}
            {control.result.stoppedCount} / {control.result.targetCount} stopped. Execution remains
            locked.
            {!control.result.latchPersisted
              ? ' Database lock persistence failed; restart recovery must verify the emergency marker.'
              : ''}
          </Notice>
        )}
      </section>
      <StorageStatusPanel />
    </div>
  );
}
