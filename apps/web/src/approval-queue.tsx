import { useEffect, useRef, useState } from 'react';
import { api } from './control-api.js';
import type { PendingApproval, Session } from './types.js';
import type { StreamStatus } from './use-event-stream.js';
import { formatTime, humanize, message, Notice } from './ui.js';

type Decision = 'approve_once' | 'deny';
interface Review {
  readonly approval: PendingApproval;
  readonly signature: string;
  readonly decision: Decision;
  readonly key: string;
}
interface QueueProps {
  readonly approvals: readonly PendingApproval[];
  readonly session: Session;
  readonly project: string;
  readonly recentPassword: boolean;
  readonly streamStatus: StreamStatus;
  readonly readAt: number;
  readonly fresh: boolean;
  readonly onRefresh: () => void;
  readonly onResolved: (id: string) => void;
}

// These UI checks supplement, never replace, action-time server policy/native/auth checks.
export function ApprovalQueue(props: QueueProps) {
  const [, refreshClock] = useState(0);
  const now = Date.now();
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [uncertain, setUncertain] = useState<ReadonlySet<string>>(new Set());
  const sending = useRef(false);
  const current =
    review === undefined ? undefined : props.approvals.find((a) => a.id === review.approval.id);
  const reviewCurrent = current !== undefined && signature(current) === review?.signature;
  const hasApprovals = props.approvals.length > 0;
  useEffect(() => {
    if (!hasApprovals) return;
    const timer = window.setInterval(() => {
      refreshClock((tick) => tick + 1);
    }, 1_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [hasApprovals]);
  const blocked = (approval: PendingApproval, time: number): string | undefined => {
    if (!navigator.onLine || props.streamStatus === 'offline')
      return 'Offline. Decisions are never queued.';
    if (!props.recentPassword)
      return 'Recent password authentication is required. Sign out and sign in again.';
    if (!props.fresh || time - props.readAt > 30_000 || props.readAt > time)
      return 'Approval state is stale. Refresh before deciding.';
    if (
      approval.sessionId !== props.session.id ||
      props.session.controlStatus !== 'normal' ||
      !['running', 'waiting', 'waiting_for_approval'].includes(props.session.state)
    )
      return 'Session is unavailable for decisions.';
    if (!Number.isFinite(Date.parse(approval.expiresAt)) || Date.parse(approval.expiresAt) <= time)
      return 'Request expired. Refresh its native state.';
    if (uncertain.has(signature(approval)) || approval.nativeDelivery !== 'pending')
      return 'Native outcome is unresolved. Refresh to reconcile; do not resend.';
    if (approval.state !== 'pending') return 'Request is no longer pending.';
    return undefined;
  };
  const begin = (approval: PendingApproval, decision: Decision) => {
    if (
      sending.current ||
      blocked(approval, Date.now()) !== undefined ||
      (decision === 'approve_once' && !canApprove(approval))
    )
      return;
    setError(undefined);
    setReview({
      approval,
      signature: signature(approval),
      decision,
      key: `approval_${crypto.randomUUID().replaceAll('-', '')}`,
    });
  };
  const confirm = async () => {
    if (
      sending.current ||
      review === undefined ||
      current === undefined ||
      !reviewCurrent ||
      blocked(current, Date.now()) !== undefined ||
      (review.decision === 'approve_once' && !canApprove(current))
    )
      return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.decideApproval({
        approvalId: current.id,
        projectId: props.session.projectId,
        sessionId: props.session.id,
        expectedVersion: current.version,
        decision: review.decision,
        idempotencyKey: review.key,
      });
      if (!confirmedResult(result, current, review.decision)) {
        throw new Error('Approval acknowledgement is unverified. Refresh to reconcile.');
      }
      props.onResolved(current.id);
      setReview(undefined);
    } catch (cause) {
      // Retain the original intent/key, but never resend it or offer an opposite decision.
      setUncertain((previous) => new Set([...previous, review.signature]));
      setError(message(cause));
      props.onRefresh();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  if (!hasApprovals) return null;
  return (
    <section className="approval-queue" aria-label="Permission approval queue">
      <h3>Permission requests · {props.approvals.length}</h3>
      <p>
        Project: {props.project} · Session: {props.session.id} · Adapter:{' '}
        {props.session.adapterType}
      </p>
      {props.approvals.map((approval) => {
        const reason = blocked(approval, now);
        const approving = canApprove(approval);
        return (
          <article className="approval-card" key={approval.id}>
            <h4>Approval required · {humanize(approval.action)}</h4>
            <p>
              Native operation: <code>{approval.action}</code>
            </p>
            <ul aria-label="Native resources">
              {approval.resources.map((resource, i) => (
                <li key={i}>
                  <code>{resource}</code>
                </li>
              ))}
            </ul>
            <p>
              {humanize(approval.risk)} risk · Policy: {approval.policyEffect} · Delivery:{' '}
              {approval.nativeDelivery}
            </p>
            <small>
              Requested {formatTime(approval.createdAt)} · Expires {formatTime(approval.expiresAt)}
            </small>
            <p>
              {approving
                ? 'This structured request needs your decision. The server rechecks policy, native pending state and authorization before replying.'
                : 'High, denied or unknown policy/risk cannot be approved. Denial remains subject to server checks.'}
            </p>
            {reason === undefined ? null : <Notice tone="warning">{reason}</Notice>}
            <div className="approval-actions">
              <button
                className="secondary-button"
                disabled={busy || reason !== undefined}
                onClick={() => {
                  begin(approval, 'deny');
                }}
              >
                Deny
              </button>
              <button
                className="primary-button"
                disabled={busy || reason !== undefined || !approving}
                onClick={() => {
                  begin(approval, 'approve_once');
                }}
              >
                Approve once
              </button>
            </div>
          </article>
        );
      })}
      {review === undefined ? null : (
        <section className="approval-card" aria-label="Confirm permission decision">
          <h4>{review.decision === 'approve_once' ? 'Confirm approve once' : 'Confirm denial'}</h4>
          <p>
            {review.approval.action} · {review.approval.resources.join(', ')}
          </p>
          <p>Applies only to this request and version. No persistent permission is granted.</p>
          {!reviewCurrent ? (
            <Notice tone="warning">
              Request changed or disappeared. Review the current request again.
            </Notice>
          ) : null}
          <div className="approval-actions">
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => {
                setReview(undefined);
              }}
            >
              Cancel decision
            </button>
            <button
              className="primary-button"
              disabled={
                busy ||
                current === undefined ||
                !reviewCurrent ||
                blocked(current, now) !== undefined
              }
              onClick={() => void confirm()}
            >
              {busy
                ? 'Sending decision...'
                : review.decision === 'approve_once'
                  ? 'Confirm approve once'
                  : 'Confirm denial'}
            </button>
          </div>
        </section>
      )}
      {error === undefined ? null : <Notice tone="danger">{error}</Notice>}
      <button
        className="secondary-button"
        disabled={busy || props.streamStatus === 'offline'}
        onClick={props.onRefresh}
      >
        Refresh approval state
      </button>
    </section>
  );
}

function canApprove(approval: PendingApproval): boolean {
  return (
    ['low', 'elevated'].includes(approval.risk) && ['allow', 'ask'].includes(approval.policyEffect)
  );
}
function signature(approval: PendingApproval): string {
  return JSON.stringify(approval);
}
function confirmedResult(value: unknown, approval: PendingApproval, decision: Decision): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    result['approvalId'] === approval.id &&
    result['state'] === (decision === 'approve_once' ? 'approved' : 'denied') &&
    result['nativeDelivery'] === 'confirmed' &&
    typeof result['version'] === 'number' &&
    Number.isSafeInteger(result['version']) &&
    result['version'] > approval.version
  );
}
