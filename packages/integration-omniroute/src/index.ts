export interface OmniRouteTelemetrySummary {
  readonly availability: 'available' | 'stale' | 'unavailable';
  readonly unavailableReason?: 'management_credential_unavailable' | 'telemetry_request_failed';
  readonly healthy: boolean;
  readonly scope: 'host_day_aggregate';
  readonly configuredRoute?: {
    readonly provider: 'omniroute';
    readonly model: string;
  };
  readonly sampledAt: string;
  readonly sourceAt?: string;
  readonly observedProvider?: string;
  readonly observedModel?: string;
  readonly requestCount?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
  readonly latencyMs?: number;
  readonly status?: string;
  readonly errorCount?: number;
  readonly estimatedCost?: number;
  readonly costLabel?: 'upstream_estimate';
  readonly activeRuntime: ActiveAiRuntime;
}

export interface ActiveAiRuntime {
  readonly scope: 'most_recent_host_request';
  readonly status: 'available' | 'stale' | 'waiting' | 'unknown' | 'unavailable';
  readonly provider?: string;
  readonly providerLabel?: string;
  readonly model?: string;
  readonly modelLabel?: string;
  readonly kind?: 'cloud' | 'local';
  readonly updatedAt: string;
}

export interface OmniRouteTelemetryPort {
  summary(signal?: AbortSignal): Promise<OmniRouteTelemetrySummary>;
}

export class OmniRouteClient implements OmniRouteTelemetryPort {
  readonly #token: string | undefined;
  readonly #configuredModel: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #failureThreshold: number;
  readonly #cooldownMs: number;
  #failureCount = 0;
  #openUntil = 0;
  #latest: OmniRouteTelemetrySummary | undefined;

  constructor(options: {
    readonly managementToken?: string;
    readonly configuredModel: string;
    readonly fetch?: typeof fetch;
    readonly now?: () => Date;
    readonly timeoutMs?: number;
    readonly failureThreshold?: number;
    readonly cooldownMs?: number;
  }) {
    if (!validModel(options.configuredModel)) {
      throw new Error('Configured OmniRoute model is invalid.');
    }
    if (options.managementToken !== undefined && !validToken(options.managementToken)) {
      throw new Error('OmniRoute management credential is invalid.');
    }
    this.#token = options.managementToken;
    this.#configuredModel = options.configuredModel;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = options.timeoutMs ?? 3_000;
    this.#failureThreshold = options.failureThreshold ?? 3;
    this.#cooldownMs = options.cooldownMs ?? 30_000;
  }

  async summary(signal?: AbortSignal): Promise<OmniRouteTelemetrySummary> {
    const sampledAt = this.#now();
    if (sampledAt.getTime() < this.#openUntil) return this.#fallback(sampledAt);
    let healthy: boolean | undefined;
    try {
      const health = await this.#get('/api/health', false, signal);
      healthy = mapHealth(health);
      if (this.#token === undefined) {
        return this.#fallback(sampledAt, healthy, 'management_credential_unavailable');
      }
      const analytics = await this.#get('/api/usage/analytics?period=day', true, signal);
      const logs = await this.#get('/api/usage/call-logs?limit=1&offset=0', true, signal);
      const summary = mapTelemetry(healthy, analytics, logs, sampledAt, this.#configuredModel);
      this.#failureCount = 0;
      this.#openUntil = 0;
      this.#latest = summary;
      return summary;
    } catch {
      this.#failureCount += 1;
      if (this.#failureCount >= this.#failureThreshold) {
        this.#openUntil = sampledAt.getTime() + this.#cooldownMs;
      }
      return this.#fallback(sampledAt, healthy, 'telemetry_request_failed');
    }
  }

  async #get(path: string, authenticated: boolean, signal?: AbortSignal): Promise<unknown> {
    if (authenticated && this.#token === undefined)
      throw new Error('Telemetry credential unavailable.');
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const response = await this.#fetch(`http://127.0.0.1:20128${path}`, {
      method: 'GET',
      redirect: 'error',
      signal: combined,
      headers:
        authenticated && this.#token !== undefined
          ? { Authorization: `Bearer ${this.#token}`, Accept: 'application/json' }
          : { Accept: 'application/json' },
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      throw new Error('OmniRoute returned an invalid response.');
    }
    const body = await readBounded(response, 256 * 1024);
    return JSON.parse(body) as unknown;
  }

  #fallback(
    now: Date,
    healthy?: boolean,
    unavailableReason: OmniRouteTelemetrySummary['unavailableReason'] = 'telemetry_request_failed',
  ): OmniRouteTelemetrySummary {
    if (this.#latest !== undefined) {
      return {
        ...this.#latest,
        availability: 'stale',
        unavailableReason,
        sampledAt: now.toISOString(),
        ...(healthy === undefined ? {} : { healthy }),
        activeRuntime: {
          ...this.#latest.activeRuntime,
          status:
            this.#latest.activeRuntime.status === 'available'
              ? 'stale'
              : this.#latest.activeRuntime.status,
        },
      };
    }
    return {
      availability: 'unavailable',
      unavailableReason,
      healthy: healthy ?? false,
      scope: 'host_day_aggregate',
      configuredRoute: { provider: 'omniroute', model: this.#configuredModel },
      sampledAt: now.toISOString(),
      activeRuntime: {
        scope: 'most_recent_host_request',
        status: 'unavailable',
        updatedAt: now.toISOString(),
      },
    };
  }
}

async function readBounded(response: Response, maximumBytes: number): Promise<string> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (reader === undefined) throw new Error('OmniRoute response body is unavailable.');
  const decoder = new TextDecoder('utf8', { fatal: true });
  let result = '';
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximumBytes) throw new Error('OmniRoute response exceeds the bounded size.');
      result += decoder.decode(chunk.value, { stream: true });
    }
    result += decoder.decode();
    return result;
  } finally {
    reader.releaseLock();
  }
}

function mapTelemetry(
  healthy: boolean,
  analyticsValue: unknown,
  logsValue: unknown,
  sampledAt: Date,
  configuredModel: string,
): OmniRouteTelemetrySummary {
  const analytics = record(analyticsValue);
  const summary = record(analytics?.['summary']);
  const logs = array(logsValue);
  const latest = record(logs?.[0]);
  if (analytics === undefined || summary === undefined || logs === undefined) {
    throw new Error('OmniRoute telemetry schema is invalid.');
  }
  const sourceAt = timestamp(latest?.['timestamp']) ?? timestamp(summary['lastRequest']);
  const estimatedCost = number(summary['totalCost']);
  const errorCount = aggregateCount(analytics['errorBreakdown']);
  return {
    availability: 'available',
    healthy,
    scope: 'host_day_aggregate',
    configuredRoute: { provider: 'omniroute', model: configuredModel },
    sampledAt: sampledAt.toISOString(),
    ...(sourceAt === undefined ? {} : { sourceAt }),
    ...optionalString('observedProvider', latest?.['provider']),
    ...optionalString('observedModel', latest?.['model']),
    ...optionalNumber('requestCount', summary['totalRequests']),
    ...optionalNumber('inputTokens', summary['promptTokens']),
    ...optionalNumber('outputTokens', summary['completionTokens']),
    ...optionalNumber('cachedTokens', record(latest?.['tokens'])?.['cachedTokens']),
    ...optionalNumber('latencyMs', summary['avgLatencyMs']),
    ...optionalString('status', latest?.['status']),
    ...(errorCount === undefined ? {} : { errorCount }),
    ...(estimatedCost === undefined
      ? {}
      : { estimatedCost, costLabel: 'upstream_estimate' as const }),
    activeRuntime: mapActiveRuntime(latest, sourceAt ?? sampledAt.toISOString()),
  };
}

function mapActiveRuntime(
  latest: Readonly<Record<string, unknown>> | undefined,
  updatedAt: string,
): ActiveAiRuntime {
  if (latest === undefined) {
    return { scope: 'most_recent_host_request', status: 'waiting', updatedAt };
  }
  const provider = string(latest['provider']);
  const model = string(latest['model']);
  if (provider === undefined || model === undefined) {
    return { scope: 'most_recent_host_request', status: 'unknown', updatedAt };
  }
  const providerLabel = string(latest['providerLabel']);
  const modelLabel = string(latest['modelLabel']);
  const kind =
    latest['kind'] === 'cloud' || latest['kind'] === 'local' ? latest['kind'] : undefined;
  return {
    scope: 'most_recent_host_request',
    status: 'available',
    provider,
    model,
    ...(providerLabel === undefined ? {} : { providerLabel }),
    ...(modelLabel === undefined ? {} : { modelLabel }),
    ...(kind === undefined ? {} : { kind }),
    updatedAt,
  };
}

function mapHealth(value: unknown): boolean {
  const health = record(value);
  const status = string(health?.['status']);
  if (status === undefined) throw new Error('OmniRoute health schema is invalid.');
  return status === 'ok' || status === 'healthy';
}

function aggregateCount(value: unknown): number | undefined {
  const entries = array(value);
  if (entries === undefined) return undefined;
  let result = 0;
  for (const entry of entries) {
    const count = number(record(entry)?.['count']);
    if (count === undefined || !Number.isSafeInteger(count)) return undefined;
    result += count;
    if (!Number.isSafeInteger(result)) return undefined;
  }
  return result;
}

function optionalString(key: string, value: unknown): Record<string, string> {
  const parsed = string(value);
  return parsed === undefined ? {} : { [key]: parsed };
}

function optionalNumber(key: string, value: unknown): Record<string, number> {
  const parsed = number(value);
  return parsed === undefined ? {} : { [key]: parsed };
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function array(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) && value.length <= 10_000 ? value : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    !value.includes('\0')
    ? value
    : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  const parsed = string(value);
  return parsed !== undefined && Number.isFinite(Date.parse(parsed)) ? parsed : undefined;
}

function validToken(value: string): boolean {
  return value.length >= 16 && value.length <= 4096 && !/[\0\r\n]/u.test(value);
}

function validModel(value: string): boolean {
  return /^[A-Za-z0-9._:/-]{1,200}$/u.test(value);
}
