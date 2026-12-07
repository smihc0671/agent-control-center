import { randomUUID } from 'node:crypto';

import type { ProcessIdentity } from '@agent-control-center/core';

import type { DatabaseConnection } from '../persistence/database.js';
import type { ProcessSupervisor } from './process-supervisor.js';
import { SafetyRepository, type WorkLease } from '../safety/safety-repository.js';
import { SessionRepository, type SessionRecord } from './session-repository.js';
import { SessionTransitionService } from './session-transition-service.js';

const maximumTransitionAttempts = 3;

export class ProcessExitMonitor {
  readonly #supervisor: ProcessSupervisor;
  readonly #sessions: SessionRepository;
  readonly #transitions: SessionTransitionService;
  readonly #safety: SafetyRepository;
  readonly #now: () => Date;
  readonly #correlationId: () => string;
  readonly #pending = new Set<Promise<SessionRecord | undefined>>();
  readonly #failures: unknown[] = [];

  constructor(
    database: DatabaseConnection,
    supervisor: ProcessSupervisor,
    options: { readonly now?: () => Date; readonly correlationId?: () => string } = {},
  ) {
    this.#supervisor = supervisor;
    this.#sessions = new SessionRepository(database);
    this.#transitions = new SessionTransitionService(database);
    this.#safety = new SafetyRepository(database);
    this.#now = options.now ?? (() => new Date());
    this.#correlationId = options.correlationId ?? randomUUID;
  }

  monitor(
    sessionId: string,
    runtimeId: string,
    identity: ProcessIdentity,
    managedSessionLease?: WorkLease,
  ): Promise<SessionRecord | undefined> {
    const pending = this.#monitor(sessionId, runtimeId, identity, managedSessionLease);
    this.#pending.add(pending);
    void pending
      .catch((error: unknown) => {
        this.#failures.push(error);
      })
      .finally(() => this.#pending.delete(pending));
    return pending;
  }

  async settle(): Promise<void> {
    await Promise.allSettled([...this.#pending]);
    const failure = this.#failures.shift();
    this.#failures.length = 0;
    if (failure !== undefined) {
      throw failure instanceof Error ? failure : new Error('Process-exit reconciliation failed.');
    }
  }

  async #monitor(
    sessionId: string,
    runtimeId: string,
    identity: ProcessIdentity,
    managedSessionLease?: WorkLease,
  ): Promise<SessionRecord | undefined> {
    const exit = await this.#supervisor.observeExit(runtimeId, identity);
    if (exit.status === 'not_owned') return undefined;

    try {
      for (let attempt = 0; attempt < maximumTransitionAttempts; attempt += 1) {
        const current = this.#sessions.get(sessionId);
        if (current === undefined) return undefined;
        if (isTerminal(current)) {
          if (managedSessionLease !== undefined) this.#safety.releaseLease(managedSessionLease);
          return current;
        }
        try {
          const transitioned = this.#transitions.transition({
            sessionId,
            expectedVersion: current.version,
            to: exit.expected ? 'stopped' : 'failed',
            cause: exit.expected ? 'process_exit_after_stop_request' : 'unexpected_process_exit',
            correlationId: this.#correlationId(),
            occurredAt: this.#now().toISOString(),
          });
          if (managedSessionLease !== undefined) this.#safety.releaseLease(managedSessionLease);
          return transitioned;
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'Session version conflict.')
            throw error;
        }
      }
      throw new Error('Session exit transition repeatedly conflicted.');
    } finally {
      this.#supervisor.forgetExit(runtimeId);
    }
  }
}

function isTerminal(session: SessionRecord): boolean {
  return session.state === 'stopped' || session.state === 'failed' || session.state === 'completed';
}
