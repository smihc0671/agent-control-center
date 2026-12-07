import { randomUUID } from 'node:crypto';

import type {
  AgentAdapter,
  AgentCapabilities,
  AgentDetection,
  AgentHandle,
  AgentRuntimeHandle,
  OperationContext,
} from './agent-adapter.js';

export type FakeAdapterFailure = 'detect' | 'start' | 'create' | 'prompt' | 'stop' | 'crash';

export interface FakeAdapterOptions {
  readonly failure?: FakeAdapterFailure;
  readonly approvals?: readonly Readonly<Record<string, unknown>>[];
}

export class FakeAgentAdapter implements AgentAdapter {
  readonly type = 'fake';
  readonly #options: FakeAdapterOptions;
  readonly #events: Readonly<Record<string, unknown>>[] = [];

  constructor(options: FakeAdapterOptions = {}) {
    this.#options = options;
  }

  detect(signal: AbortSignal): Promise<AgentDetection> {
    throwIfAborted(signal);
    if (this.#options.failure === 'detect')
      return Promise.resolve({ available: false, reason: 'controlled failure' });
    return Promise.resolve({ available: true, version: 'fake-1' });
  }

  getCapabilities(): Promise<AgentCapabilities> {
    return Promise.resolve({
      prompt: { level: 'supported' },
      liveEvents: { level: 'supported' },
      approvals: { level: 'supported' },
      approveAlways: { level: 'unsupported', reason: 'Excluded from MVP.' },
      pause: { level: 'unsupported', reason: 'Fake pause is not modeled.' },
      resume: { level: 'unsupported', reason: 'Fake resume is not modeled.' },
      modelInfo: { level: 'supported' },
      tokenUsage: { level: 'supported' },
      gracefulAbort: { level: 'supported' },
    });
  }

  startRuntime(
    _input: Readonly<Record<string, unknown>>,
    _operation: OperationContext,
    signal: AbortSignal,
  ): Promise<AgentRuntimeHandle> {
    throwIfAborted(signal);
    if (this.#options.failure === 'start')
      return Promise.reject(new Error('Controlled runtime-start failure.'));
    return Promise.resolve({ runtimeId: randomUUID() });
  }

  createSession(
    runtime: AgentRuntimeHandle,
    _input: Readonly<Record<string, unknown>>,
    _operation: OperationContext,
    signal: AbortSignal,
  ): Promise<AgentHandle> {
    throwIfAborted(signal);
    if (this.#options.failure === 'create')
      return Promise.reject(new Error('Controlled session-create failure.'));
    return Promise.resolve({ runtimeId: runtime.runtimeId, sessionId: randomUUID() });
  }

  sendPrompt(handle: AgentHandle, prompt: string, signal: AbortSignal) {
    throwIfAborted(signal);
    if (this.#options.failure === 'prompt')
      return Promise.reject(new Error('Controlled prompt failure.'));
    this.#events.push({
      type: 'prompt.accepted',
      sessionId: handle.sessionId,
      promptLength: prompt.length,
    });
    return Promise.resolve({ promptId: randomUUID(), accepted: true });
  }

  getStatus(handle: AgentHandle, signal: AbortSignal) {
    throwIfAborted(signal);
    return Promise.resolve({
      sessionId: handle.sessionId,
      state: this.#options.failure === 'crash' ? 'failed' : 'running',
    });
  }

  async *subscribeEvents(
    handle: AgentHandle,
    _cursor: string | undefined,
    signal: AbortSignal,
  ): AsyncIterable<Readonly<Record<string, unknown>>> {
    await Promise.resolve();
    for (const event of this.#events) {
      throwIfAborted(signal);
      if (event['sessionId'] === handle.sessionId) yield event;
    }
    if (this.#options.failure === 'crash')
      yield { type: 'runtime.crashed', sessionId: handle.sessionId };
  }

  listApprovals(_handle: AgentHandle, signal: AbortSignal) {
    throwIfAborted(signal);
    return Promise.resolve(this.#options.approvals ?? []);
  }

  respondToApproval(
    _handle: AgentHandle,
    approvalId: string,
    decision: 'once' | 'reject',
    signal: AbortSignal,
  ) {
    throwIfAborted(signal);
    return Promise.resolve({ approvalId, decision, applied: true });
  }

  stopSession(handle: AgentHandle, mode: 'graceful' | 'force', signal: AbortSignal) {
    throwIfAborted(signal);
    if (this.#options.failure === 'stop')
      return Promise.reject(new Error('Controlled stop failure.'));
    return Promise.resolve({ sessionId: handle.sessionId, mode, exited: true });
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}
