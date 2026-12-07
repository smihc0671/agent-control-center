import type {
  ActivityEvent,
  GitSummary,
  MetricsSnapshot,
  OmniRouteSummary,
  PromptOutcome,
  Session,
} from './types.js';
import type { StreamStatus } from './use-event-stream.js';
import { formatDuration, TestBuildCard } from './operational-panels.js';
import { EventRow, formatTime, humanize, stateTone, Status } from './ui.js';

export function SessionInspector(props: {
  readonly session: Session;
  readonly visibleState: Session['state'];
  readonly streamStatus: StreamStatus;
  readonly latestPrompt: PromptOutcome | undefined;
  readonly metrics: MetricsSnapshot | undefined;
  readonly git: GitSummary | undefined;
  readonly omniroute: OmniRouteSummary | undefined;
  readonly events: ActivityEvent[];
  readonly testBuild: { readonly test?: ActivityEvent; readonly build?: ActivityEvent };
}) {
  const telemetryAvailable = props.omniroute?.availability === 'available';
  const metricsAvailable = props.metrics !== undefined && !props.metrics.stale;
  return (
    <aside className="console-inspector" aria-label="Session inspector">
      <section className="panel inspector-panel">
        <div className="section-heading compact-heading">
          <div>
            <p className="panel-kicker">Session</p>
            <h2>Runtime</h2>
          </div>
          <Status tone={stateTone(props.visibleState)}>{humanize(props.visibleState)}</Status>
        </div>
        <dl className="inspector-facts">
          <Fact label="Selected Combo" value={props.session.modelId ?? 'N/A'} />
          <Fact
            label="Configured native model"
            value={props.session.configuredNativeModel ?? 'N/A'}
          />
          <Fact label="Observed provider/model" value="N/A" />
          <Fact label="Adapter" value={props.session.adapterType} />
          <Fact label="Started by" value={props.session.startedBy ?? 'N/A'} />
          <Fact label="Control" value={humanize(props.session.controlStatus)} />
          <Fact label="Updated" value={formatTime(props.session.updatedAt)} />
          <Fact label="Live stream" value={humanize(props.streamStatus)} />
        </dl>
        <PromptOutcomeSummary outcome={props.latestPrompt} />
      </section>
      <section className="panel inspector-panel">
        <div className="section-heading compact-heading">
          <div>
            <p className="panel-kicker">Host/day aggregate</p>
            <h2>Telemetry</h2>
          </div>
          <Status tone={telemetryAvailable ? 'good' : 'neutral'}>
            {props.omniroute?.availability ?? 'N/A'}
          </Status>
        </div>
        <dl className="inspector-facts two-column">
          <Fact
            label="Configured host route"
            value={props.omniroute?.configuredRoute?.model ?? 'N/A'}
          />
          <Fact label="Observed host model" value={props.omniroute?.observedModel ?? 'N/A'} />
          <Fact
            label="Requests"
            value={metricValue(telemetryAvailable, props.omniroute?.requestCount)}
          />
          <Fact
            label="Input tokens"
            value={metricValue(telemetryAvailable, props.omniroute?.inputTokens)}
          />
          <Fact
            label="Output tokens"
            value={metricValue(telemetryAvailable, props.omniroute?.outputTokens)}
          />
          <Fact
            label="Latency"
            value={metricValue(telemetryAvailable, props.omniroute?.latencyMs, ' ms')}
          />
          <Fact
            label="CPU"
            value={metricValue(metricsAvailable, props.metrics?.host.cpuPercent, '%')}
          />
          <Fact
            label="RAM"
            value={metricValue(metricsAvailable, props.metrics?.host.ramPercent, '%')}
          />
        </dl>
        {props.omniroute?.unavailableReason === 'management_credential_unavailable' ? (
          <p className="inspector-note">
            OmniRoute is reachable, but its read-only management credential is not configured.
          </p>
        ) : null}
        <p className="inspector-note">Not session-attributed. Remaining quota is N/A.</p>
      </section>
      <section className="panel inspector-panel">
        <div className="section-heading compact-heading">
          <div>
            <p className="panel-kicker">Validated operations</p>
            <h2>Checks</h2>
          </div>
        </div>
        <div className="test-build-grid" aria-label="Latest test and build status">
          <TestBuildCard operation="test" event={props.testBuild.test} />
          <TestBuildCard operation="build" event={props.testBuild.build} />
        </div>
        <dl className="inspector-facts repository-facts">
          <Fact
            label="Branch"
            value={props.git?.state === 'available' ? (props.git.branch ?? 'N/A') : 'N/A'}
          />
          <Fact
            label="Changes"
            value={
              props.git?.state === 'available' ? String(props.git.changedCount ?? 'N/A') : 'N/A'
            }
          />
        </dl>
      </section>
      <section className="panel inspector-panel recent-events">
        <div className="section-heading compact-heading">
          <div>
            <p className="panel-kicker">Selected session</p>
            <h2>Recent events</h2>
          </div>
        </div>
        {props.events.length === 0 ? (
          <p className="inspector-note">No session events received.</p>
        ) : (
          props.events
            .slice(-5)
            .reverse()
            .map((event) => <EventRow event={event} key={event.globalSequence} />)
        )}
      </section>
    </aside>
  );
}

export function ConsoleEventRow({ event }: { readonly event: ActivityEvent }) {
  const detail = consoleEventDetail(event);
  return (
    <article className={`console-event ${detail.tone}`}>
      <span className={`event-symbol ${detail.tone}`} aria-hidden="true">
        {detail.symbol}
      </span>
      <div>
        <div className="message-heading">
          <strong>{detail.title}</strong>
          <small>{formatTime(event.ingestedAt)}</small>
        </div>
        <p>{detail.description}</p>
      </div>
    </article>
  );
}

export function isConsoleTimelineEvent(event: ActivityEvent): boolean {
  return [
    'session.status',
    'approval.pending',
    'approval.resolved',
    'message.updated',
    'tool.started',
    'tool.completed',
    'test_build.status',
    'activity.gap',
  ].includes(event.type);
}

function Fact({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function PromptOutcomeSummary({ outcome }: { readonly outcome: PromptOutcome | undefined }) {
  if (outcome === undefined) {
    return (
      <div className="prompt-outcome empty">
        <span>Latest prompt</span>
        <strong>N/A</strong>
        <small>No persisted prompt outcome is available.</small>
      </div>
    );
  }
  const tone =
    outcome.state === 'failed' ? 'danger' : outcome.state === 'completed' ? 'good' : 'warning';
  const timestamp =
    outcome.failedAt ?? outcome.completedAt ?? outcome.acceptedAt ?? outcome.createdAt;
  return (
    <div className={`prompt-outcome ${tone}`}>
      <span>Latest prompt</span>
      <strong>{humanize(outcome.state)}</strong>
      <small>
        {outcome.state === 'accepted'
          ? 'Delivery accepted; completion is not yet confirmed.'
          : outcome.state === 'completed'
            ? 'Execution completed.'
            : outcome.state === 'failed'
              ? `${promptFailureMessage(outcome.errorCode)} Not retried.`
              : `Persisted outcome: ${humanize(outcome.state)}.`}{' '}
        {formatTime(timestamp)}
      </small>
    </div>
  );
}

function promptFailureMessage(errorCode: PromptOutcome['errorCode']): string {
  return errorCode === 'native_session_error'
    ? 'OpenCode reported a session error before completing it.'
    : 'The prompt could not be completed safely.';
}

function metricValue(available: boolean, value: number | undefined, suffix = ''): string {
  return available && value !== undefined && Number.isFinite(value)
    ? `${String(value)}${suffix}`
    : 'N/A';
}

function consoleEventDetail(event: ActivityEvent): {
  readonly title: string;
  readonly description: string;
  readonly tone: 'neutral' | 'good' | 'warning' | 'danger';
  readonly symbol: string;
} {
  if (isToolActivity(event)) {
    const name = event.payload['toolName'] as string;
    const status = event.payload['status'] as string;
    const duration = event.payload['durationMs'];
    return {
      title: `${humanize(name)} tool`,
      description: `${humanize(status)}${typeof duration === 'number' ? ` · ${formatDuration(duration)}` : ''}`,
      tone: status === 'failed' ? 'danger' : status === 'completed' ? 'good' : 'warning',
      symbol: status === 'completed' ? '✓' : status === 'failed' ? '×' : '›',
    };
  }
  if (event.type === 'session.status') {
    const state =
      enumValue(event.payload['state'], [
        'starting',
        'running',
        'waiting',
        'waiting_for_approval',
        'paused',
        'stopped',
        'failed',
        'completed',
      ]) ?? 'updated';
    const reason = enumValue(event.payload['reason'], ['native_session_error']);
    return {
      title: 'Session status',
      description:
        reason === undefined ? humanize(state) : `${humanize(state)} · ${humanize(reason)}`,
      tone:
        event.level === 'error'
          ? 'danger'
          : state === 'waiting_for_approval'
            ? 'warning'
            : 'neutral',
      symbol: '●',
    };
  }
  if (event.type === 'approval.pending' || event.type === 'approval.resolved') {
    return {
      title: event.type === 'approval.pending' ? 'Approval requested' : 'Approval resolved',
      description: 'Structured permission event',
      tone: event.type === 'approval.pending' ? 'warning' : 'good',
      symbol: event.type === 'approval.pending' ? '!' : '✓',
    };
  }
  if (event.type === 'message.updated') {
    const role = enumValue(event.payload['role'], ['assistant', 'user']);
    return {
      title: 'Message activity',
      description: `${humanize(role ?? 'message')} message received`,
      tone: 'neutral',
      symbol: '·',
    };
  }
  if (event.type === 'test_build.status') {
    const operation = enumValue(event.payload['operation'], ['test', 'build']) ?? 'operation';
    const status = enumValue(event.payload['status'], ['running', 'passed', 'failed']) ?? 'unknown';
    return {
      title: `${humanize(operation)} status`,
      description: humanize(status),
      tone: status === 'failed' ? 'danger' : status === 'passed' ? 'good' : 'warning',
      symbol: status === 'passed' ? '✓' : status === 'failed' ? '×' : '›',
    };
  }
  return {
    title: humanize(event.type),
    description:
      event.level === 'error'
        ? 'A sanitized error event was received.'
        : 'Operational event received.',
    tone: event.level === 'error' ? 'danger' : event.level === 'warn' ? 'warning' : 'neutral',
    symbol: event.level === 'error' ? '×' : '·',
  };
}

function isToolActivity(event: ActivityEvent): boolean {
  if (event.type !== 'tool.started' && event.type !== 'tool.completed') return false;
  const toolName = event.payload['toolName'];
  const status = event.payload['status'];
  return (
    typeof toolName === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u.test(toolName) &&
    (status === 'running' || status === 'completed' || status === 'failed') &&
    ((event.type === 'tool.started' && status === 'running') ||
      (event.type === 'tool.completed' && status !== 'running'))
  );
}

function enumValue<const T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}
