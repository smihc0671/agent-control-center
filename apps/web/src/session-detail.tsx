import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './control-api.js';
import { ApprovalQueue } from './approval-queue.js';
import { ConsoleEventRow, isConsoleTimelineEvent, SessionInspector } from './live-console.js';
import { latestTestBuild } from './operational-panels.js';
import type {
  Project,
  Session,
  ActivityEvent,
  MetricsSnapshot,
  GitSummary,
  OmniRouteSummary,
  PromptReceipt,
  ManualSessionView,
  PendingApproval,
  PromptOutcome,
  SessionMessage,
} from './types.js';
import type { AssistantTextPart, ReconciliationSignal, StreamStatus } from './use-event-stream.js';
import {
  EmptyState,
  Notice,
  Status,
  message,
  projectName,
  stateTone,
  humanize,
  formatTime,
} from './ui.js';

export function SessionDetail(props: {
  readonly executionHeld: boolean;
  readonly recentPassword: boolean;
  readonly projects: Project[];
  readonly session: Session;
  readonly events: ActivityEvent[];
  readonly assistantTextParts: AssistantTextPart[];
  readonly reconciliation: ReconciliationSignal;
  readonly streamStatus: StreamStatus;
  readonly metrics: MetricsSnapshot | undefined;
  readonly git: GitSummary | undefined;
  readonly omniroute: OmniRouteSummary | undefined;
  readonly onSession: (session: Session) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [receipts, setReceipts] = useState<PromptReceipt[]>([]);
  const [sending, setSending] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [view, setView] = useState<ManualSessionView>();
  const [viewError, setViewError] = useState<string>();
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [approvalsReadAt, setApprovalsReadAt] = useState(0);
  const sendingRef = useRef(false);
  const pendingPrompt = useRef<{ text: string; key: string } | undefined>(undefined);
  const pendingStopKey = useRef<string | undefined>(undefined);
  const onSession = useRef(props.onSession);
  onSession.current = props.onSession;
  const active = ['running', 'waiting', 'waiting_for_approval'].includes(props.session.state);
  const currentView = view?.session.id === props.session.id ? view : undefined;
  const visibleState = active
    ? (currentView?.session.state ?? props.session.state)
    : props.session.state;
  const refreshRequested = useRef<() => void>(() => undefined);
  const latestProps = useRef(props);
  latestProps.current = props;
  useEffect(() => {
    let cancelled = false;
    let running = false;
    let requested = false;
    const refresh = async () => {
      if (running) {
        requested = true;
        return;
      }
      running = true;
      try {
        const current = latestProps.current;
        const isActive = ['running', 'waiting', 'waiting_for_approval'].includes(
          current.session.state,
        );
        const [result, approvalResult] = await Promise.all([
          api.manualSession(current.session.id),
          isActive ? api.approvals(current.session.id) : Promise.resolve({ approvals: [] }),
        ]);
        if (cancelled) return;
        setView(result);
        setApprovalsReadAt(Date.now());
        setApprovals(
          ['running', 'waiting', 'waiting_for_approval'].includes(result.session.state)
            ? approvalResult.approvals
            : [],
        );
        setViewError(undefined);
        onSession.current(result.session);
      } catch (cause) {
        if (!cancelled) setViewError(message(cause));
      } finally {
        running = false;
        if (requested && !cancelled) {
          requested = false;
          void refresh();
        }
      }
    };
    refreshRequested.current = () => void refresh();
    void refresh();
    const timer = window.setInterval(() => {
      if (
        ['running', 'waiting', 'waiting_for_approval'].includes(latestProps.current.session.state)
      )
        void refresh();
    }, 15_000);
    return () => {
      cancelled = true;
      refreshRequested.current = () => undefined;
      window.clearInterval(timer);
    };
  }, [props.session.id]);
  useEffect(() => {
    if (
      props.reconciliation.version > 0 &&
      (props.reconciliation.sessionId === undefined ||
        props.reconciliation.sessionId === props.session.id)
    )
      refreshRequested.current();
  }, [props.reconciliation, props.session.id]);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (
      sendingRef.current ||
      props.executionHeld ||
      !navigator.onLine ||
      props.streamStatus === 'offline' ||
      prompt.trim().length === 0
    )
      return;
    sendingRef.current = true;
    const text = prompt;
    const pending = pendingPrompt.current;
    const id = pending?.text === text ? pending.key : crypto.randomUUID();
    const idempotencyKey =
      pending?.text === text ? pending.key : `prompt_${crypto.randomUUID().replaceAll('-', '')}`;
    pendingPrompt.current = { text, key: idempotencyKey };
    setPrompt('');
    setSending(true);
    setReceipts((items) => [{ id, state: 'sending' }, ...items.filter((item) => item.id !== id)]);
    try {
      const receipt = await api.prompt(
        props.session.id,
        props.session.projectId,
        text,
        idempotencyKey,
      );
      pendingPrompt.current = undefined;
      setReceipts((items) =>
        items.map((item) => (item.id === id ? { id, state: 'accepted', ...receipt } : item)),
      );
      refreshRequested.current();
    } catch (cause) {
      setReceipts((items) =>
        items.map((item) =>
          item.id === id
            ? { id, state: 'unknown', message: message(cause), text, idempotencyKey }
            : item,
        ),
      );
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };
  const stop = async () => {
    setStopping(true);
    try {
      pendingStopKey.current ??= `stop_${crypto.randomUUID().replaceAll('-', '')}`;
      const result = await api.stop(props.session, pendingStopKey.current);
      pendingStopKey.current = undefined;
      props.onSession(result.session);
    } catch (cause) {
      setReceipts((items) => [
        { id: crypto.randomUUID(), state: 'unknown', message: message(cause) },
        ...items,
      ]);
    } finally {
      setStopping(false);
      setConfirmStop(false);
    }
  };
  const sessionEvents = props.events.filter((event) => event.sessionId === props.session.id);
  const timelineEvents = sessionEvents.filter(isConsoleTimelineEvent).slice(-24);
  const testBuild = latestTestBuild(props.events, props.session.id);
  const conversation = reconcileConversation(
    currentView?.messages ?? [],
    props.assistantTextParts,
    props.session.id,
    visibleState === 'running',
    props.streamStatus,
  );
  const currentApprovals = approvals.filter((approval) => approval.sessionId === props.session.id);
  const latestPrompt = currentView?.latestPrompt;
  const timelineRef = useRef<HTMLElement>(null);
  const followTimeline = useRef(true);
  const lastConversationId = conversation.at(-1)?.id;
  const lastConversationLength = conversation.at(-1)?.text?.length;
  const lastTimelineSequence = timelineEvents.at(-1)?.globalSequence;
  useLayoutEffect(() => {
    const timeline = timelineRef.current;
    if (timeline !== null && followTimeline.current) timeline.scrollTop = timeline.scrollHeight;
  }, [lastConversationId, lastConversationLength, lastTimelineSequence, currentApprovals.length]);
  return (
    <>
      <section className="panel detail-panel console-main" aria-labelledby="session-detail-title">
        <div className="session-console-header">
          <div className="session-identity">
            <span className={`runtime-indicator ${stateTone(visibleState)}`} aria-hidden="true" />
            <div>
              <p className="eyebrow">OpenCode runtime</p>
              <h2 id="session-detail-title">
                {projectName(props.projects, props.session.projectId)}
              </h2>
              <p>
                {humanize(visibleState)} · {props.session.modelId ?? 'Model N/A'}
              </p>
            </div>
          </div>
          <Status tone={stateTone(visibleState)}>{props.session.controlStatus}</Status>
        </div>
        {latestPrompt?.state === 'failed' ? (
          <Notice tone="danger">
            <strong>Last prompt failed.</strong> {promptFailureMessage(latestPrompt.errorCode)} The
            prompt was not retried.
          </Notice>
        ) : null}
        <section
          className="timeline"
          aria-labelledby="live-activity-title"
          aria-live="polite"
          ref={timelineRef}
          onScroll={(event) => {
            const timeline = event.currentTarget;
            followTimeline.current =
              timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 80;
          }}
        >
          <div className="timeline-heading">
            <div>
              <p className="panel-kicker">Verified stream</p>
              <h3 id="live-activity-title">Live activity</h3>
            </div>
            <span>{timelineEvents.length} recent events</span>
          </div>
          {conversation.length === 0 &&
          timelineEvents.length === 0 &&
          currentApprovals.length === 0 ? (
            <EmptyState>No verified activity has been received for this session.</EmptyState>
          ) : null}
          <div className="conversation">
            {conversation.map((item) => (
              <article
                className={`message-card ${item.role}${item.liveState === undefined ? '' : ' live'}`}
                key={item.id}
              >
                <div className="message-heading">
                  <strong>
                    {item.role === 'assistant' ? 'Agent response' : humanize(item.role)}
                  </strong>
                  {item.liveState === undefined ? (
                    item.sourceAt === undefined ? null : (
                      <small>{formatTime(item.sourceAt)}</small>
                    )
                  ) : (
                    <small className={`stream-state ${item.liveState}`}>
                      {item.liveState === 'streaming' ? 'Streaming' : 'Stream interrupted'}
                    </small>
                  )}
                </div>
                <p>
                  {item.text ?? safeMessageError(item.errorType)}
                  {item.liveState === 'streaming' ? (
                    <span className="stream-cursor" aria-hidden="true" />
                  ) : null}
                </p>
              </article>
            ))}
            <ApprovalQueue
              approvals={currentApprovals}
              session={props.session}
              project={projectName(props.projects, props.session.projectId)}
              recentPassword={props.recentPassword}
              streamStatus={props.streamStatus}
              readAt={approvalsReadAt}
              fresh={viewError === undefined && !props.executionHeld}
              onRefresh={() => {
                refreshRequested.current();
              }}
              onResolved={(id) => {
                setApprovals((current) => current.filter((item) => item.id !== id));
              }}
            />
            {timelineEvents.map((event) => (
              <ConsoleEventRow event={event} key={event.globalSequence} />
            ))}
          </div>
        </section>
        {viewError === undefined ? null : <Notice tone="danger">{viewError}</Notice>}
        <div className="composer-dock">
          <form className="composer" onSubmit={(event) => void send(event)}>
            <label htmlFor="prompt">Message agent</label>
            <div className="composer-box">
              <textarea
                id="prompt"
                rows={3}
                value={prompt}
                maxLength={65_536}
                onChange={(event) => {
                  setPrompt(event.target.value);
                }}
                placeholder="Describe the next focused task..."
                required
                disabled={!active || sending}
              />
              <button
                className="send-button"
                disabled={
                  !active || sending || props.executionHeld || props.streamStatus === 'offline'
                }
              >
                {sending ? 'Sending...' : 'Send prompt'}
              </button>
            </div>
            <div className="composer-meta">
              <span>Prompts are sent once and never queued offline.</span>
              <span>{prompt.length.toLocaleString()} / 65,536</span>
            </div>
            {props.streamStatus === 'offline' ? (
              <p className="field-error">Offline. Prompts are not queued or replayed.</p>
            ) : null}
          </form>
          <div className="receipt-list" aria-live="polite">
            {receipts.map((receipt) => (
              <div className="receipt" key={receipt.id}>
                <Status
                  tone={
                    receipt.state === 'accepted'
                      ? 'good'
                      : receipt.state === 'unknown'
                        ? 'danger'
                        : 'neutral'
                  }
                >
                  {receipt.state}
                </Status>
                <span>
                  {receipt.acceptedAt === undefined
                    ? (receipt.message ?? 'Awaiting server acknowledgement')
                    : `Accepted ${formatTime(receipt.acceptedAt)}`}
                </span>
                {receipt.state === 'unknown' && receipt.text !== undefined ? (
                  <button
                    className="quiet-button"
                    type="button"
                    onClick={() => {
                      setPrompt(receipt.text ?? '');
                      if (receipt.idempotencyKey !== undefined)
                        pendingPrompt.current = {
                          text: receipt.text ?? '',
                          key: receipt.idempotencyKey,
                        };
                    }}
                  >
                    Retry same operation
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </div>
        <div className="stop-zone">
          <div>
            <h3>Normal stop</h3>
            <p>Requests graceful abort, then uses owned-process escalation if required.</p>
          </div>
          {confirmStop ? (
            <div className="confirm-row">
              <button
                className="secondary-button"
                onClick={() => {
                  setConfirmStop(false);
                }}
              >
                Cancel
              </button>
              <button className="stop-button" disabled={stopping} onClick={() => void stop()}>
                {stopping ? 'Stopping...' : 'Confirm normal stop'}
              </button>
            </div>
          ) : (
            <button
              className="stop-button"
              disabled={!active || props.streamStatus === 'offline'}
              onClick={() => {
                setConfirmStop(true);
              }}
            >
              Stop session
            </button>
          )}
        </div>
      </section>
      <SessionInspector
        session={props.session}
        visibleState={visibleState}
        streamStatus={props.streamStatus}
        latestPrompt={latestPrompt}
        metrics={props.metrics}
        git={props.git}
        omniroute={props.omniroute}
        events={sessionEvents}
        testBuild={testBuild}
      />
    </>
  );
}

function promptFailureMessage(errorCode: PromptOutcome['errorCode']): string {
  return errorCode === 'native_session_error'
    ? 'OpenCode reported a session error before completing it.'
    : 'The prompt could not be completed safely.';
}
function safeMessageError(errorType: string | undefined): string {
  if (errorType === undefined) return 'Message received.';
  return errorType === 'native_session_error'
    ? 'OpenCode could not complete this response.'
    : 'The response failed safely.';
}
interface ConversationMessage extends SessionMessage {
  readonly liveState?: 'streaming' | 'interrupted';
}
function reconcileConversation(
  history: readonly SessionMessage[],
  updates: readonly AssistantTextPart[],
  sessionId: string,
  generating: boolean,
  streamStatus: StreamStatus,
): ConversationMessage[] {
  const partsByMessage = new Map<string, AssistantTextPart[]>();
  for (const update of updates) {
    if (update.sessionId !== sessionId) continue;
    const parts = partsByMessage.get(update.messageId) ?? [];
    parts.push(update);
    partsByMessage.set(update.messageId, parts);
  }
  const streamed = new Map<string, string>();
  let latestStreamedMessageId: string | undefined;
  let latestStreamSequence = 0;
  for (const [messageId, parts] of partsByMessage) {
    streamed.set(
      messageId,
      parts
        .sort((left, right) => left.firstSequence - right.firstSequence)
        .map((part) => part.text)
        .join(''),
    );
    const messageSequence = Math.max(...parts.map((part) => part.globalSequence));
    if (messageSequence > latestStreamSequence) {
      latestStreamSequence = messageSequence;
      latestStreamedMessageId = messageId;
    }
  }
  const reconciled = history.map<ConversationMessage>((item) => {
    const text = item.role === 'assistant' ? streamed.get(item.id) : undefined;
    if (text === undefined) return item;
    streamed.delete(item.id);
    if (item.text === text)
      return generating && item.id === latestStreamedMessageId
        ? { ...item, liveState: liveState(streamStatus) }
        : item;
    if (item.text !== undefined && (item.text.startsWith(text) || !text.startsWith(item.text)))
      return item;
    return { ...item, text, liveState: generating ? liveState(streamStatus) : 'interrupted' };
  });
  for (const [messageId, text] of streamed)
    reconciled.push({
      id: messageId,
      role: 'assistant',
      text,
      liveState: generating ? liveState(streamStatus) : 'interrupted',
    });
  return reconciled;
}
function liveState(streamStatus: StreamStatus): 'streaming' | 'interrupted' {
  return streamStatus === 'live' ? 'streaming' : 'interrupted';
}
