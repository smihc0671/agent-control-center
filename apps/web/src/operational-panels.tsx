import type { ActivityEvent, GitSummary, MetricsSnapshot, OmniRouteSummary } from './types.js';
import { formatTime, humanize, Status } from './ui.js';

export function OmniRoutePanel({ summary }: { readonly summary: OmniRouteSummary | undefined }) {
  const availability = summary?.availability ?? 'unavailable';
  const tone =
    availability === 'available' && summary?.healthy
      ? 'good'
      : availability === 'stale'
        ? 'warning'
        : 'neutral';
  const values = [
    ['Requests · host/day', summary?.requestCount],
    ['Input tokens · host/day', summary?.inputTokens],
    ['Output tokens · host/day', summary?.outputTokens],
    ['Latest cache tokens', summary?.cachedTokens],
    [
      'Average latency · host/day',
      summary?.latencyMs === undefined ? undefined : `${summary.latencyMs.toFixed(0)} ms`,
    ],
    ['Latest request status', summary?.status],
    ['Errors · host/day', summary?.errorCount],
    [
      'Estimated cost',
      summary?.estimatedCost === undefined
        ? undefined
        : `$${summary.estimatedCost.toFixed(4)} estimate`,
    ],
  ] as const;
  return (
    <section className="panel omniroute-panel" aria-labelledby="omniroute-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Host-day aggregate</p>
          <h2 id="omniroute-title">OmniRoute telemetry</h2>
        </div>
        <Status tone={tone}>{availability}</Status>
      </div>
      <p className="telemetry-route">
        Configured route: <strong>{summary?.configuredRoute?.provider ?? 'omniroute'}</strong> /{' '}
        <strong>{summary?.configuredRoute?.model ?? 'Unavailable'}</strong>
      </p>
      {availability === 'available' ? null : (
        <p className="muted telemetry-note">{unavailableMessage(summary)}</p>
      )}
      <div className="telemetry-grid">
        {values.map(([label, value]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>{value ?? 'Unavailable'}</strong>
          </div>
        ))}
      </div>
      <p className="muted telemetry-note">
        Observed host-wide provider/model:{' '}
        {summary?.observedProvider === undefined && summary?.observedModel === undefined
          ? 'Unavailable'
          : `${summary.observedProvider ?? 'unknown provider'} / ${summary.observedModel ?? 'unknown model'}`}
      </p>
      <p className="muted telemetry-note">
        Aggregate only. Per-session attribution and remaining quota are not verified.
      </p>
    </section>
  );
}

function unavailableMessage(summary: OmniRouteSummary | undefined): string {
  if (summary?.unavailableReason === 'management_credential_unavailable') {
    return 'OmniRoute is reachable, but its read-only management credential is not configured.';
  }
  if (summary?.healthy) return 'OmniRoute is reachable, but usage telemetry is unavailable.';
  return 'OmniRoute telemetry is unavailable.';
}

export function GitPanel({ summary }: { readonly summary: GitSummary | undefined }) {
  const available = summary?.state === 'available';
  return (
    <section className="panel git-panel" aria-labelledby="git-title">
      <div className="section-heading">
        <h2 id="git-title">Repository</h2>
        <Status tone={available ? 'good' : summary?.state === 'error' ? 'danger' : 'neutral'}>
          {summary?.state ?? 'unavailable'}
        </Status>
      </div>
      {available ? (
        <dl className="git-facts">
          <div>
            <dt>Branch</dt>
            <dd>{summary.branch}</dd>
          </div>
          <div>
            <dt>Changes</dt>
            <dd>{summary.changedCount}</dd>
          </div>
          <div>
            <dt>Latest commit</dt>
            <dd>{summary.latestCommit?.subject ?? 'Unavailable'}</dd>
          </div>
        </dl>
      ) : (
        <p className="muted">{summary?.message ?? 'Git status is unavailable.'}</p>
      )}
    </section>
  );
}

export function MetricsPanel({ metrics }: { readonly metrics: MetricsSnapshot | undefined }) {
  const unavailable = metrics === undefined || metrics.stale;
  const level = unavailable ? 'unavailable' : metrics.pressure.level;
  const tone =
    level === 'critical'
      ? 'danger'
      : level === 'warning' || level === 'cold_start'
        ? 'warning'
        : 'neutral';
  return (
    <section className="panel metrics-panel" aria-labelledby="resource-title">
      <div className="section-heading">
        <h2 id="resource-title">Host resources</h2>
        <Status tone={level === 'normal' ? 'good' : tone}>{humanize(level)}</Status>
      </div>
      <div className="metric-grid">
        <Metric label="CPU" value={unavailable ? undefined : metrics.host.cpuPercent} suffix="%" />
        <Metric label="RAM" value={unavailable ? undefined : metrics.host.ramPercent} suffix="%" />
        <Metric
          label="Disk free"
          value={unavailable ? undefined : metrics.host.diskFreeBytes}
          bytes
        />
        <Metric
          label="Owned RAM"
          value={unavailable ? undefined : metrics.ownedProcesses.memoryBytes}
          bytes
        />
        <Metric
          label="Owned CPU"
          value={unavailable ? undefined : metrics.ownedProcesses.cpuPercent}
          suffix="%"
        />
        <Metric
          label="Owned processes"
          value={unavailable ? undefined : metrics.ownedProcesses.processCount}
        />
      </div>
      {metrics?.pressure.reasons.length ? (
        <p className="resource-reason">{metrics.pressure.reasons.join(' ')}</p>
      ) : null}
    </section>
  );
}

export function TestBuildCard({
  operation,
  event,
}: {
  readonly operation: 'test' | 'build';
  readonly event: ActivityEvent | undefined;
}) {
  const status = testBuildStatus(event);
  const duration = event?.payload['durationMs'];
  return (
    <article className="test-build-card">
      <div className="section-heading">
        <h3>Latest {operation}</h3>
        <Status
          tone={
            status === 'passed'
              ? 'good'
              : status === 'failed'
                ? 'danger'
                : status === 'running'
                  ? 'warning'
                  : 'neutral'
          }
        >
          {status}
        </Status>
      </div>
      {event === undefined ? (
        <p>No validated structured {operation} event is available.</p>
      ) : (
        <p>
          {typeof duration === 'number' ? `${formatDuration(duration)} · ` : ''}
          {formatTime(event.ingestedAt)} · Structured OpenCode tool event
        </p>
      )}
    </article>
  );
}

export function latestTestBuild(events: ActivityEvent[], sessionId: string) {
  const result: { test?: ActivityEvent; build?: ActivityEvent } = {};
  for (const event of events) {
    if (event.sessionId !== sessionId || event.type !== 'test_build.status') continue;
    const operation = event.payload['operation'];
    if (operation === 'test' || operation === 'build') result[operation] = event;
  }
  return result;
}

function Metric({
  label,
  value,
  suffix = '',
  bytes = false,
}: {
  readonly label: string;
  readonly value: number | undefined;
  readonly suffix?: string;
  readonly bytes?: boolean;
}) {
  const displayed =
    value === undefined
      ? 'Unavailable'
      : bytes
        ? formatBytes(value)
        : `${value.toFixed(suffix === '%' ? 1 : 0)}${suffix}`;
  return (
    <div>
      <span>{label}</span>
      <strong>{displayed}</strong>
    </div>
  );
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return 'Unavailable';
  const gibibytes = value / (1024 * 1024 * 1024);
  return gibibytes >= 1
    ? `${gibibytes.toFixed(1)} GiB`
    : `${(value / (1024 * 1024)).toFixed(0)} MiB`;
}

function testBuildStatus(
  event: ActivityEvent | undefined,
): 'running' | 'passed' | 'failed' | 'unknown' {
  const status = event?.payload['status'];
  return status === 'running' || status === 'passed' || status === 'failed' ? status : 'unknown';
}

export function formatDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return 'Unknown duration';
  if (milliseconds < 1_000) return `${String(Math.round(milliseconds))} ms`;
  return `${(milliseconds / 1_000).toFixed(milliseconds < 10_000 ? 1 : 0)} s`;
}
