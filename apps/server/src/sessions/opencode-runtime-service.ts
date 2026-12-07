import type { ProcessIdentity } from '@agent-control-center/core';
import type { OpenCodeEndpoint } from '@agent-control-center/adapter-opencode';
import { waitForOpenCodeHealth } from '@agent-control-center/adapter-opencode';

import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type {
  ProcessExitResult,
  ProcessSupervisor,
  StopProcessResult,
} from './process-supervisor.js';

interface RuntimeSupervisor {
  launch(
    definitionId: string,
    runtimeConfiguration: {
      readonly arguments: readonly string[];
      readonly environment: Readonly<Record<string, string>>;
    },
  ): {
    runtimeId: string;
    identity: ProcessIdentity;
    exit: Promise<ProcessExitResult>;
  };
  stop(input: Parameters<ProcessSupervisor['stop']>[0]): Promise<StopProcessResult>;
}

export interface OpenCodeRuntimeHandle {
  readonly runtimeId: string;
  readonly identity: ProcessIdentity;
  readonly endpoint: OpenCodeEndpoint;
  readonly exit: Promise<ProcessExitResult>;
}

export class OpenCodeRuntimeService {
  readonly #journal: OperationJournal;
  readonly #supervisor: RuntimeSupervisor;
  readonly #definitionId: string;
  readonly #healthTimeoutMilliseconds: number;
  readonly #now: () => Date;
  readonly #health: typeof waitForOpenCodeHealth;

  constructor(
    database: DatabaseConnection,
    supervisor: RuntimeSupervisor,
    options: {
      readonly definitionId: string;
      readonly healthTimeoutMilliseconds: number;
      readonly now?: () => Date;
      readonly health?: typeof waitForOpenCodeHealth;
    },
  ) {
    this.#journal = new OperationJournal(database);
    this.#supervisor = supervisor;
    this.#definitionId = options.definitionId;
    this.#healthTimeoutMilliseconds = options.healthTimeoutMilliseconds;
    this.#now = options.now ?? (() => new Date());
    this.#health = options.health ?? waitForOpenCodeHealth;
  }

  async start(input: {
    readonly targetId: string;
    readonly idempotencyKey: string;
    readonly endpoint: OpenCodeEndpoint;
    readonly signal: AbortSignal;
    readonly onLaunch?: (
      runtime: Pick<OpenCodeRuntimeHandle, 'runtimeId' | 'identity' | 'exit'>,
    ) => void;
  }): Promise<OpenCodeRuntimeHandle> {
    let entry = this.#journal.prepare({
      idempotencyKey: input.idempotencyKey,
      operationType: 'runtime.spawn',
      targetId: input.targetId,
      occurredAt: this.#now().toISOString(),
    });
    if (entry.state !== 'prepared') throw new Error('Runtime start operation cannot be replayed.');
    entry = this.#transition(entry, 'sent');

    let launched: ReturnType<RuntimeSupervisor['launch']>;
    try {
      launched = this.#supervisor.launch(this.#definitionId, {
        arguments: [
          'serve',
          '--pure',
          '--hostname',
          '127.0.0.1',
          '--port',
          String(input.endpoint.port),
        ],
        environment: {
          OPENCODE_SERVER_USERNAME: input.endpoint.username,
          OPENCODE_SERVER_PASSWORD: input.endpoint.password,
        },
      });
    } catch (error) {
      this.#transition(entry, 'failed');
      throw error;
    }

    try {
      input.onLaunch?.(launched);
      await this.#health(input.endpoint, this.#healthTimeoutMilliseconds, input.signal);
      this.#transition(entry, 'confirmed', launched.runtimeId);
      return { ...launched, endpoint: input.endpoint };
    } catch (error) {
      try {
        const stopped = await this.#supervisor.stop({
          runtimeId: launched.runtimeId,
          expectedIdentity: launched.identity,
          mode: 'force',
          gracefulTimeoutMilliseconds: 0,
          forceTimeoutMilliseconds: 5_000,
        });
        this.#transition(entry, stopped.status === 'stopped' ? 'failed' : 'unknown');
      } catch {
        this.#transition(entry, 'unknown');
      }
      throw error;
    }
  }

  stop(
    runtimeId: string,
    expectedIdentity: ProcessIdentity,
    forceTimeoutMilliseconds: number,
  ): Promise<StopProcessResult> {
    return this.#supervisor.stop({
      runtimeId,
      expectedIdentity,
      mode: 'force',
      gracefulTimeoutMilliseconds: 0,
      forceTimeoutMilliseconds,
    });
  }

  #transition(
    entry: JournalEntry,
    state: 'sent' | 'confirmed' | 'failed' | 'unknown',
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
