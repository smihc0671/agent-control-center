import { randomUUID } from 'node:crypto';

import {
  evaluateContextRotation,
  validateProviderQuotaAvailability,
  validateUnattendedWorkerObservation,
  type UnattendedQuotaPort,
  type UnattendedWorkerPort,
} from '@agent-control-center/core';

import type { SafetyRepository } from '../safety/safety-repository.js';
import type {
  UnattendedTaskRepository,
  UnattendedSupervisorControl,
  UnattendedTaskRecord,
} from './unattended-task-repository.js';
import { shutdownUnattendedSupervisor } from './unattended-supervisor-shutdown.js';

export interface UnattendedSupervisorTick {
  readonly status: 'disabled' | 'paused' | 'idle' | 'waiting' | 'advanced' | 'attention_required';
  readonly task?: UnattendedTaskRecord;
}

export class UnattendedSupervisor {
  readonly #tasks: UnattendedTaskRepository;
  readonly #safety: Pick<SafetyRepository, 'getLatch'>;
  readonly #worker: UnattendedWorkerPort;
  readonly #quota: UnattendedQuotaPort;
  readonly #now: () => Date;
  readonly #correlationId: () => string;
  readonly #executionAllowed: () => boolean;
  readonly #automaticWorkerStartEnabled: boolean;
  readonly #baseQuotaBackoffMs: number;
  readonly #maximumQuotaBackoffMs: number;
  readonly #maximumTrustedRetryAfterMs: number;
  #tick: Promise<UnattendedSupervisorTick> | undefined;

  constructor(
    tasks: UnattendedTaskRepository,
    dependencies: {
      readonly safety: Pick<SafetyRepository, 'getLatch'>;
      readonly worker: UnattendedWorkerPort;
      readonly quota: UnattendedQuotaPort;
    },
    options: {
      readonly now?: () => Date;
      readonly correlationId?: () => string;
      readonly executionAllowed?: () => boolean;
      readonly automaticWorkerStartEnabled?: boolean;
      readonly baseQuotaBackoffMs?: number;
      readonly maximumQuotaBackoffMs?: number;
      readonly maximumTrustedRetryAfterMs?: number;
    } = {},
  ) {
    this.#tasks = tasks;
    this.#safety = dependencies.safety;
    this.#worker = dependencies.worker;
    this.#quota = dependencies.quota;
    this.#now = options.now ?? (() => new Date());
    this.#correlationId = options.correlationId ?? randomUUID;
    this.#executionAllowed = options.executionAllowed ?? (() => true);
    this.#automaticWorkerStartEnabled = options.automaticWorkerStartEnabled ?? false;
    this.#baseQuotaBackoffMs = boundedDuration(
      options.baseQuotaBackoffMs ?? 60_000,
      'base quota backoff',
    );
    this.#maximumQuotaBackoffMs = boundedDuration(
      options.maximumQuotaBackoffMs ?? 3_600_000,
      'maximum quota backoff',
    );
    this.#maximumTrustedRetryAfterMs = boundedDuration(
      options.maximumTrustedRetryAfterMs ?? 604_800_000,
      'maximum trusted retry-after',
    );
    if (this.#maximumQuotaBackoffMs < this.#baseQuotaBackoffMs) {
      throw new Error('Unattended supervisor quota backoff range is invalid.');
    }
  }

  initialize(): readonly UnattendedTaskRecord[] {
    return this.#tasks.recoverInterrupted(this.#correlationId(), this.#timestamp());
  }

  async recover(signal: AbortSignal): Promise<readonly UnattendedTaskRecord[]> {
    const recovered = [...this.initialize()];
    for (const interruptedWorker of this.#tasks.listInterruptedWorkers()) {
      const workerSessionId = interruptedWorker.workerSessionId;
      if (workerSessionId === undefined) continue;
      try {
        const result = await this.#worker.reconcileStop(workerSessionId, signal);
        throwIfAborted(signal);
        if (result.status === 'stopped') {
          recovered.push(
            interruptedWorker.checkpoint === undefined
              ? this.#tasks.confirmInterruptedCleanup({
                  id: interruptedWorker.id,
                  expectedVersion: interruptedWorker.version,
                  correlationId: this.#correlationId(),
                  occurredAt: this.#timestamp(),
                })
              : this.#transition(
                  interruptedWorker,
                  'ready_to_continue',
                  'supervisor_restart_rotation_cleanup_confirmed',
                  { workerSessionId: null },
                ),
          );
        }
      } catch {
        if (signal.aborted) throw signal.reason;
      }
    }
    const starting = this.#tasks.getStartingWorker();
    if (starting?.state !== 'starting_worker') return recovered;
    if (starting.attempt < 1) {
      recovered.push(
        this.#transition(starting, 'attention_required', 'worker_start_attempt_missing'),
      );
      return recovered;
    }
    try {
      const result = await this.#worker.reconcileStart(starting, starting.attempt, signal);
      throwIfAborted(signal);
      recovered.push(
        result.status === 'started'
          ? this.#transition(starting, 'running', 'worker_start_reconciled', {
              workerSessionId: result.sessionId,
            })
          : this.#transition(starting, 'attention_required', 'worker_start_not_observed'),
      );
    } catch {
      if (signal.aborted) throw signal.reason;
      recovered.push(
        this.#transition(starting, 'attention_required', 'worker_start_reconciliation_failed'),
      );
    }
    return recovered;
  }

  control(): UnattendedSupervisorControl {
    return this.#tasks.getControl();
  }

  nextRetryAt(): string | undefined {
    return this.#tasks.nextRetryAt();
  }

  setOwnerControl(input: {
    readonly expectedGeneration: number;
    readonly enabled: boolean;
    readonly paused: boolean;
    readonly reason: string;
  }): UnattendedSupervisorControl {
    return this.#tasks.setControl({
      ...input,
      correlationId: this.#correlationId(),
      occurredAt: this.#timestamp(),
    });
  }

  tick(signal: AbortSignal): Promise<UnattendedSupervisorTick> {
    if (this.#tick !== undefined) return this.#tick;
    const tick = this.#runTick(signal).finally(() => {
      if (this.#tick === tick) this.#tick = undefined;
    });
    this.#tick = tick;
    return tick;
  }

  async emergencyStop(signal: AbortSignal): Promise<UnattendedSupervisorTick> {
    const task = this.#tasks.getActive();
    if (task === undefined || task.workerSessionId === undefined) return { status: 'idle' };
    const stopping = this.#transition(task, 'stopping_worker', 'emergency_stop_requested');
    let stopped = false;
    try {
      stopped = (await this.#worker.stop(task.workerSessionId, 'emergency_stop', signal)).stopped;
    } catch {
      // The application emergency service remains authoritative for process-tree termination.
    }
    const updated = this.#transition(
      stopping,
      stopped ? 'cancelled' : 'attention_required',
      stopped ? 'emergency_stop_confirmed' : 'emergency_stop_worker_outcome_unknown',
      stopped ? { workerSessionId: null } : {},
    );
    return { status: stopped ? 'advanced' : 'attention_required', task: updated };
  }

  async cancelActive(signal: AbortSignal): Promise<UnattendedSupervisorTick> {
    const task = this.#tasks.getActive();
    if (task === undefined) return { status: 'idle' };
    if (task.workerSessionId === undefined) {
      if (task.state === 'starting_worker') {
        const unknown = this.#transition(
          task,
          'attention_required',
          'owner_cancel_start_outcome_unknown',
        );
        return { status: 'attention_required', task: unknown };
      }
      const cancelled = this.#transition(task, 'cancelled', 'owner_cancelled');
      return { status: 'advanced', task: cancelled };
    }
    const stopping = this.#transition(task, 'stopping_worker', 'owner_cancel_requested');
    try {
      const stopped = await this.#worker.stop(task.workerSessionId, 'owner_cancelled', signal);
      if (!stopped.stopped) throw new Error('Worker stop was not verified.');
      const cancelled = this.#transition(stopping, 'cancelled', 'owner_cancelled', {
        workerSessionId: null,
      });
      return { status: 'advanced', task: cancelled };
    } catch {
      const failed = this.#transition(
        stopping,
        'attention_required',
        'owner_cancel_worker_outcome_unknown',
      );
      return { status: 'attention_required', task: failed };
    }
  }

  async shutdown(signal: AbortSignal): Promise<UnattendedSupervisorTick> {
    return shutdownUnattendedSupervisor({
      tasks: this.#tasks,
      worker: this.#worker,
      signal,
      transition: (task, to, reason, updates) => this.#transition(task, to, reason, updates),
    });
  }

  async #runTick(signal: AbortSignal): Promise<UnattendedSupervisorTick> {
    const control = this.#tasks.getControl();
    if (!control.enabled) return { status: 'disabled' };
    if (control.paused) return { status: 'paused' };
    if (!this.#executionAllowed() || this.#safety.getLatch().locked) {
      return { status: 'paused' };
    }
    throwIfAborted(signal);

    const unresolvedWorker = this.#tasks.getUnresolvedWorker();
    if (unresolvedWorker !== undefined) {
      return { status: 'attention_required', task: unresolvedWorker };
    }
    const active = this.#tasks.getActive();
    if (active !== undefined) return this.#advanceActive(active, signal);

    let task = this.#tasks.nextRunnable(this.#timestamp());
    if (task === undefined) return { status: 'idle' };
    if (task.state === 'paused_for_owner') {
      if (!this.#automaticWorkerStartEnabled) return { status: 'paused', task };
      task = this.#transition(
        task,
        task.checkpoint === undefined ? 'queued' : 'ready_to_continue',
        'owner_resumed',
      );
    }
    if (task.state === 'waiting_for_provider_quota') {
      task = this.#transition(task, 'ready_to_continue', 'provider_quota_recheck_due', {
        retryAt: null,
      });
    }

    let quota;
    try {
      quota = validateProviderQuotaAvailability(await this.#quota.check(task, signal));
    } catch {
      if (signal.aborted) throw signal.reason;
      const failed = this.#transition(task, 'attention_required', 'provider_quota_unknown');
      return { status: 'attention_required', task: failed };
    }
    throwIfAborted(signal);
    if (quota.status === 'unknown') {
      const failed = this.#transition(task, 'attention_required', 'provider_quota_unknown');
      return { status: 'attention_required', task: failed };
    }
    if (quota.status === 'quota_restricted') {
      const quotaAttempt = task.quotaAttempt + 1;
      const waiting = this.#transition(
        task,
        'waiting_for_provider_quota',
        'verified_provider_quota_restriction',
        {
          quotaAttempt,
          retryAt: this.#retryAt(quota.retryAt, quotaAttempt),
        },
      );
      return { status: 'waiting', task: waiting };
    }
    if (!this.#automaticWorkerStartEnabled) {
      const paused = this.#transition(
        task,
        'paused_for_owner',
        'automatic_worker_start_activation_gate_closed',
      );
      return { status: 'paused', task: paused };
    }
    if (task.attempt >= task.maximumAttempts) {
      const failed = this.#transition(
        task,
        'attention_required',
        'maximum_worker_attempts_reached',
      );
      return { status: 'attention_required', task: failed };
    }

    const attempt = task.attempt + 1;
    const starting = this.#transition(task, 'starting_worker', 'worker_start_intent_persisted', {
      attempt,
      workerSessionId: null,
      retryAt: null,
    });
    let started: { readonly sessionId: string };
    try {
      this.#requireExecutionAllowed();
      started = await this.#worker.start({
        task: starting,
        ...(starting.checkpoint === undefined ? {} : { checkpoint: starting.checkpoint }),
        idempotencyKey: `unattended-${starting.id}-attempt-${String(attempt)}`,
        signal,
      });
      validateSessionId(started.sessionId);
    } catch {
      const failed = this.#transition(
        starting,
        'attention_required',
        'worker_start_outcome_unknown',
        { workerSessionId: null },
      );
      return { status: 'attention_required', task: failed };
    }
    const running = this.#transition(starting, 'running', 'worker_start_confirmed', {
      workerSessionId: started.sessionId,
      quotaAttempt: 0,
    });
    try {
      this.#requireExecutionAllowed();
      return { status: 'advanced', task: running };
    } catch {
      const stopping = this.#transition(
        running,
        'stopping_worker',
        'execution_gate_closed_after_worker_start',
      );
      try {
        const stopped = await this.#worker.stop(started.sessionId, 'emergency_stop', signal);
        if (!stopped.stopped) throw new Error('Worker stop was not verified.');
        const cancelled = this.#transition(
          stopping,
          'cancelled',
          'execution_gate_closed_worker_stop_confirmed',
          { workerSessionId: null },
        );
        return { status: 'advanced', task: cancelled };
      } catch {
        const failed = this.#transition(
          stopping,
          'attention_required',
          'execution_gate_closed_worker_outcome_unknown',
        );
        return { status: 'attention_required', task: failed };
      }
    }
  }

  async #advanceActive(
    task: UnattendedTaskRecord,
    signal: AbortSignal,
  ): Promise<UnattendedSupervisorTick> {
    if (task.state !== 'running' && task.state !== 'waiting_for_approval') {
      const failed = this.#transition(
        task,
        'attention_required',
        'interrupted_transition_detected',
      );
      return { status: 'attention_required', task: failed };
    }
    if (task.workerSessionId === undefined) {
      const failed = this.#transition(
        task,
        'attention_required',
        'worker_session_identity_missing',
      );
      return { status: 'attention_required', task: failed };
    }

    let observation;
    try {
      observation = validateUnattendedWorkerObservation(
        await this.#worker.observe(task.workerSessionId, signal),
      );
    } catch {
      if (signal.aborted) throw signal.reason;
      const failed = this.#transition(task, 'attention_required', 'worker_observation_failed');
      return { status: 'attention_required', task: failed };
    }
    throwIfAborted(signal);
    if (observation.status === 'waiting_for_approval') {
      const waiting =
        task.state === 'waiting_for_approval'
          ? task
          : this.#transition(task, 'waiting_for_approval', 'structured_permission_pending', {
              ...usageUpdate(observation.usage),
            });
      return { status: 'waiting', task: waiting };
    }
    if (task.state === 'waiting_for_approval') {
      task = this.#transition(task, 'running', 'structured_permission_resolved', {
        ...usageUpdate(observation.usage),
      });
    }
    if (observation.status === 'completed') {
      return this.#finish(
        task,
        'completed',
        'verified_worker_completion',
        signal,
        observation.usage,
      );
    }
    if (observation.status === 'failed') {
      return this.#finish(task, 'failed', observation.failureCode, signal, observation.usage);
    }

    const decision = evaluateContextRotation(observation.context);
    if (decision === 'request_rotation' || decision === 'block_new_work') {
      return this.#checkpointAndRotate(task, signal, observation.usage);
    }
    // Unknown context occupancy cannot drive a threshold. The queue limits this worker to one
    // atomic task and waits for the explicit completion protocol instead.
    return { status: 'waiting', task };
  }

  async #checkpointAndRotate(
    task: UnattendedTaskRecord,
    signal: AbortSignal,
    usage: Parameters<UnattendedTaskRepository['transition']>[0]['usage'],
  ): Promise<UnattendedSupervisorTick> {
    if (task.workerSessionId === undefined) throw new Error('Worker session identity is missing.');
    let current = this.#transition(task, 'checkpoint_requested', 'context_rotation_requested', {
      ...usageUpdate(usage),
    });
    current = this.#transition(current, 'checkpointing', 'checkpoint_request_persisted');
    try {
      const checkpoint = await this.#worker.requestCheckpoint(task.workerSessionId, task, signal);
      current = this.#tasks.persistCheckpoint({
        id: current.id,
        expectedVersion: current.version,
        checkpoint,
        correlationId: this.#correlationId(),
        occurredAt: this.#timestamp(),
      });
      const stopping = this.#transition(
        current,
        'stopping_worker',
        'rotation_worker_stop_requested',
      );
      current = stopping;
      const stopped = await this.#worker.stop(task.workerSessionId, 'rotation', signal);
      if (!stopped.stopped) {
        const failed = this.#transition(
          stopping,
          'attention_required',
          'rotation_worker_stop_unverified',
        );
        return { status: 'attention_required', task: failed };
      }
      return {
        status: 'advanced',
        task: this.#tasks.confirmRotationCleanup({
          id: stopping.id,
          expectedVersion: stopping.version,
          correlationId: this.#correlationId(),
          occurredAt: this.#timestamp(),
        }),
      };
    } catch {
      if (signal.aborted) throw signal.reason;
      const failed = this.#transition(
        current,
        'attention_required',
        current.state === 'stopping_worker'
          ? 'rotation_worker_stop_unverified'
          : 'checkpoint_outcome_unknown',
      );
      return { status: 'attention_required', task: failed };
    }
  }

  async #finish(
    task: UnattendedTaskRecord,
    outcome: 'completed' | 'failed',
    reason: string,
    signal: AbortSignal,
    usage: Parameters<UnattendedTaskRepository['transition']>[0]['usage'],
  ): Promise<UnattendedSupervisorTick> {
    if (task.workerSessionId === undefined) throw new Error('Worker session identity is missing.');
    const stopping = this.#transition(task, 'stopping_worker', 'worker_stop_requested', {
      ...usageUpdate(usage),
    });
    try {
      const stopped = await this.#worker.stop(task.workerSessionId, 'completion', signal);
      if (!stopped.stopped) throw new Error('Worker stop was not verified.');
      const finished = this.#transition(stopping, outcome, reason, { workerSessionId: null });
      return { status: 'advanced', task: finished };
    } catch {
      const failed = this.#transition(
        stopping,
        'attention_required',
        'completed_worker_cleanup_unverified',
      );
      return { status: 'attention_required', task: failed };
    }
  }

  #transition(
    task: UnattendedTaskRecord,
    to: Parameters<UnattendedTaskRepository['transition']>[0]['to'],
    reason: string,
    updates: Partial<
      Pick<
        Parameters<UnattendedTaskRepository['transition']>[0],
        'workerSessionId' | 'attempt' | 'retryAt' | 'quotaAttempt' | 'usage'
      >
    > = {},
  ): UnattendedTaskRecord {
    return this.#tasks.transition({
      id: task.id,
      expectedVersion: task.version,
      to,
      reason,
      correlationId: this.#correlationId(),
      occurredAt: this.#timestamp(),
      ...updates,
    });
  }

  #retryAt(trustedRetryAt: string | undefined, attempt: number): string {
    const now = this.#now().getTime();
    if (trustedRetryAt !== undefined) {
      const trusted = Date.parse(trustedRetryAt);
      if (trusted > now && trusted - now <= this.#maximumTrustedRetryAfterMs) {
        return new Date(trusted).toISOString();
      }
    }
    const exponent = Math.min(attempt - 1, 30);
    const delay = Math.min(this.#baseQuotaBackoffMs * 2 ** exponent, this.#maximumQuotaBackoffMs);
    return new Date(now + delay).toISOString();
  }

  #requireExecutionAllowed(): void {
    if (!this.#executionAllowed() || this.#safety.getLatch().locked) {
      throw new Error('Execution gate blocks unattended work.');
    }
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}

function validateSessionId(value: string): void {
  if (value.length < 1 || value.length > 128 || !/^[A-Za-z0-9._:-]+$/u.test(value)) {
    throw new Error('Unattended worker session identity is invalid.');
  }
}

function boundedDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 604_800_000) {
    throw new Error(`Unattended supervisor ${label} is invalid.`);
  }
  return value;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

function usageUpdate(
  usage: Parameters<UnattendedTaskRepository['transition']>[0]['usage'],
): Pick<Parameters<UnattendedTaskRepository['transition']>[0], 'usage'> | object {
  return usage === undefined ? {} : { usage };
}
