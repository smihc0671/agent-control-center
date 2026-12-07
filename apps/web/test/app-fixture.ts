import { vi } from 'vitest';
import type { Session, ExecutionGateState } from '../src/types.js';

export class FakeEventSource {
  static latest: FakeEventSource | undefined;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  readonly listeners = new Map<string, (event: MessageEvent<string>) => void>();
  constructor() {
    FakeEventSource.latest = this;
  }
  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    this.listeners.set(type, listener as (event: MessageEvent<string>) => void);
  }
  close() {
    return undefined;
  }
}
export function setupAppTest() {
  FakeEventSource.latest = undefined;
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('crypto', { randomUUID: () => '12345678-1234-1234-1234-123456789abc' });
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
}
export const project = {
  id: 'project_1',
  displayName: 'Fixture',
  path: 'F:\\Projects\\Fixture',
  enabledAdapters: ['opencode'],
  version: 1,
};
export const session: Session = {
  id: 'session_1',
  projectId: project.id,
  adapterType: 'opencode',
  modelId: 'acc-balanced',
  state: 'running',
  controlStatus: 'normal',
  retryCount: 0,
  createdAt: '2026-09-22T00:00:00.000Z',
  updatedAt: '2026-09-22T00:00:00.000Z',
  version: 3,
};
export const unavailableMetrics = {
  stale: true,
  host: {},
  ownedProcesses: {},
  pressure: { allowed: false, level: 'unavailable', reasons: ['Resource sample is unavailable.'] },
};
export const healthyMetrics = {
  sampledAt: '2026-09-22T00:00:00.000Z',
  stale: false,
  host: { cpuPercent: 42.5, ramPercent: 63, diskFreeBytes: 10 * 1024 ** 3 },
  ownedProcesses: { cpuPercent: 8, memoryBytes: 512 * 1024 ** 2, processCount: 2 },
  pressure: { allowed: true, level: 'normal', reasons: [] },
};
export const unavailableOmniRoute = {
  availability: 'unavailable',
  unavailableReason: 'management_credential_unavailable',
  healthy: false,
  scope: 'host_day_aggregate',
  configuredRoute: { provider: 'omniroute', model: 'cx/gpt-safe' },
  sampledAt: '2026-09-22T00:00:00.000Z',
  activeRuntime: {
    scope: 'most_recent_host_request',
    status: 'unavailable',
    updatedAt: '2026-09-22T00:00:00.000Z',
  },
};
export const healthyOmniRoute = {
  availability: 'available',
  healthy: true,
  scope: 'host_day_aggregate',
  configuredRoute: { provider: 'omniroute', model: 'cx/gpt-safe' },
  sampledAt: '2026-09-22T00:00:00.000Z',
  observedProvider: 'cloud-provider',
  observedModel: 'observed-model',
  requestCount: 3,
  inputTokens: 100,
  outputTokens: 40,
  latencyMs: 250,
  status: 'success',
  errorCount: 1,
  estimatedCost: 0.0123,
  costLabel: 'upstream_estimate',
  activeRuntime: {
    scope: 'most_recent_host_request',
    status: 'available',
    provider: 'cloud-provider',
    providerLabel: 'Cloud Provider',
    model: 'observed-model',
    modelLabel: 'Observed Model',
    kind: 'cloud',
    updatedAt: '2026-09-22T00:00:00.000Z',
  },
};

export function mockFetch(
  responses: { status?: number; body: unknown }[],
  gate: ExecutionGateState = { status: 'unlocked', generation: 1, emergencyStopAvailable: true },
) {
  const fetch = vi.fn<(path: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async (url) => {
      if (requestUrl(url) === '/api/execution-gate')
        return {
          ok: true,
          status: 200,
          json: () => Promise.resolve(gate),
        } as Response;
      if (requestUrl(url) === '/api/host/storage')
        return {
          ok: true,
          status: 200,
          json: () => Promise.resolve({ status: 'ready', reason: 'ready' }),
        } as Response;
      const response = responses.shift();
      if (response === undefined) throw new Error('Unexpected fetch.');
      const body = await response.body;
      return {
        ok: (response.status ?? 200) < 400,
        status: response.status ?? 200,
        json: () => Promise.resolve(body),
      } as Response;
    },
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
export function mockFetchByPath(response: (url: string, init?: RequestInit) => unknown) {
  const fetch = vi.fn<(path: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async (path, init) => {
      const url = typeof path === 'string' ? path : path instanceof URL ? path.href : path.url;
      let result: unknown;
      try {
        result = await response(url, init);
      } catch (cause) {
        if (url === '/api/execution-gate')
          result = { status: 'unlocked', generation: 1, emergencyStopAvailable: true };
        else if (url === '/api/host/storage') result = { status: 'ready', reason: 'ready' };
        else throw cause;
      }
      const envelope =
        typeof result === 'object' &&
        result !== null &&
        typeof (result as { status?: unknown }).status === 'number' &&
        'body' in result
          ? (result as { status: number; body: unknown })
          : undefined;
      const status = envelope?.status ?? (url.endsWith('/prompts') ? 202 : 200);
      return {
        ok: status < 400,
        status,
        json: () => Promise.resolve(envelope?.body ?? result),
      } as Response;
    },
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
export function requestUrl(path: RequestInfo | URL): string {
  return typeof path === 'string' ? path : path instanceof URL ? path.href : path.url;
}
export function requestBody(call: [RequestInfo | URL, RequestInit] | undefined): string {
  const body = call?.[1].body;
  if (typeof body !== 'string') throw new Error('Expected a JSON request body.');
  return body;
}
export function emit(type: string, value: unknown): void {
  FakeEventSource.latest?.listeners.get(type)?.(
    new MessageEvent(type, { data: JSON.stringify(value) }),
  );
}
export function emitSnapshot(highWater: number, sessions: Session[]): void {
  FakeEventSource.latest?.listeners.get('snapshot')?.(
    new MessageEvent('snapshot', {
      data: JSON.stringify({ sessions }),
      lastEventId: String(highWater),
    }),
  );
}
export function activity(
  globalSequence: number,
  type: string,
  payload: Readonly<Record<string, unknown>>,
  sessionId = session.id,
) {
  return {
    globalSequence,
    sessionId,
    type,
    level: 'info',
    ingestedAt: '2026-09-22T00:04:00.000Z',
    payload,
  };
}
export function emitAssistantText(input: {
  readonly sequence: number;
  readonly text: string;
  readonly sessionId?: string;
  readonly role?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}): void {
  emit('message.text.updated', {
    globalSequence: input.sequence,
    sessionId: input.sessionId ?? session.id,
    type: 'message.text.updated',
    level: 'info',
    ingestedAt: '2026-09-22T00:04:00.000Z',
    payload: {
      messageId: 'message_1',
      partId: 'part_1',
      role: input.role ?? 'assistant',
      text: input.text,
      ...input.extra,
    },
  });
}
export function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  if (resolvePromise === undefined) throw new Error('Deferred promise was not initialized.');
  return { promise, resolve: resolvePromise };
}
