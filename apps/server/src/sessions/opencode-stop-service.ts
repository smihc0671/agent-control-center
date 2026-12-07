import {
  abortOpenCodeSession,
  type OpenCodeEndpoint,
} from '@agent-control-center/adapter-opencode';

import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { ProjectService } from '../projects/project-service.js';
import type { ProcessSupervisor, StopProcessResult } from './process-supervisor.js';
import type { ProcessIdentity } from '@agent-control-center/core';

type NativeAbort = typeof abortOpenCodeSession;

interface StopSupervisor {
  stop(input: Parameters<ProcessSupervisor['stop']>[0]): Promise<StopProcessResult>;
}

export class OpenCodeStopService {
  readonly #journal: OperationJournal;
  readonly #projects: Pick<ProjectService, 'revalidateForOperation'>;
  readonly #supervisor: StopSupervisor;
  readonly #abortNative: NativeAbort;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    projects: Pick<ProjectService, 'revalidateForOperation'>,
    supervisor: StopSupervisor,
    options: { readonly abortNative?: NativeAbort; readonly now?: () => Date } = {},
  ) {
    this.#journal = new OperationJournal(database);
    this.#projects = projects;
    this.#supervisor = supervisor;
    this.#abortNative = options.abortNative ?? abortOpenCodeSession;
    this.#now = options.now ?? (() => new Date());
  }

  async stop(input: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly nativeSessionId: string;
    readonly runtimeId: string;
    readonly expectedIdentity: ProcessIdentity;
    readonly idempotencyKey: string;
    readonly endpoint: OpenCodeEndpoint;
    readonly gracefulTimeoutMilliseconds: number;
    readonly forceTimeoutMilliseconds: number;
    readonly signal?: AbortSignal;
    readonly beforeStop?: () => void;
  }): Promise<StopProcessResult> {
    const project = await this.#projects.revalidateForOperation(input.projectId, true);
    if (!project.enabledAdapters.includes('opencode')) {
      throw new Error('OpenCode is not enabled for the registered project.');
    }
    input.beforeStop?.();
    let entry = this.#journal.prepare({
      idempotencyKey: input.idempotencyKey,
      operationType: 'session.abort',
      targetId: input.sessionId,
      occurredAt: this.#now().toISOString(),
    });
    if (
      entry.state !== 'prepared' ||
      entry.operationType !== 'session.abort' ||
      entry.targetId !== input.sessionId
    ) {
      throw new Error('Session abort operation cannot be replayed.');
    }
    entry = this.#transition(entry, 'sent');

    const stopped = await this.#supervisor.stop({
      runtimeId: input.runtimeId,
      expectedIdentity: input.expectedIdentity,
      mode: 'graceful',
      gracefulAbort: (signal) =>
        this.#abortNative({
          endpoint: input.endpoint,
          directory: project.canonicalRoot,
          nativeSessionId: input.nativeSessionId,
          signal,
        }),
      gracefulTimeoutMilliseconds: input.gracefulTimeoutMilliseconds,
      forceTimeoutMilliseconds: input.forceTimeoutMilliseconds,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    this.#transition(
      entry,
      stopped.status === 'stopped' ? 'confirmed' : 'unknown',
      stopped.status === 'stopped' ? input.runtimeId : undefined,
    );
    return stopped;
  }

  #transition(
    entry: JournalEntry,
    state: 'sent' | 'confirmed' | 'unknown',
    safeReference?: string,
  ): JournalEntry {
    return this.#journal.transition(
      entry.id,
      entry.version,
      state,
      this.#now().toISOString(),
      safeReference,
    );
  }
}
