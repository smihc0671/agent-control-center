import { randomUUID } from 'node:crypto';

import type {
  RotationCheckpointContent,
  UnattendedTaskDefinition,
  UnattendedWorkerObservation,
  UnattendedWorkerPort,
} from '@agent-control-center/core';
import type {
  OpenCodeEndpoint,
  OpenCodeReconciliationSnapshot,
} from '@agent-control-center/adapter-opencode';
import type { reconcileOpenCodeSession as reconcileOpenCodeSessionType } from '@agent-control-center/adapter-opencode';

import type { ProjectService } from '../projects/project-service.js';
import type { OpenCodePromptService } from '../sessions/opencode-prompt-service.js';
import type { OpenCodeRuntimeService } from '../sessions/opencode-runtime-service.js';
import type { OpenCodeSessionService } from '../sessions/opencode-session-service.js';
import type { OpenCodeStopService } from '../sessions/opencode-stop-service.js';
import type { ProcessSupervisor } from '../sessions/process-supervisor.js';
import type {
  UnattendedWorkerRecord,
  UnattendedWorkerRepository,
} from './unattended-worker-repository.js';
import {
  boundedWorkerTimeout,
  hasCompleteIdentity,
  hasRuntimeIdentity,
  type OwnedUnattendedWorker,
  parseWorkerAttempt,
  throwIfWorkerAborted,
  unknownContext,
  validateTaskRoute,
  workerObservation,
  workerPrompt,
} from './unattended-worker-support.js';

interface WorkerProjects {
  revalidateForOperation(
    projectId: string,
    authorized: boolean,
  ): ReturnType<ProjectService['revalidateForOperation']>;
}

export class OpenCodeUnattendedWorker implements UnattendedWorkerPort {
  readonly #workers: UnattendedWorkerRepository;
  readonly #projects: WorkerProjects;
  readonly #runtime: Pick<OpenCodeRuntimeService, 'start' | 'stop'>;
  readonly #nativeSessions: Pick<OpenCodeSessionService, 'create' | 'validate'>;
  readonly #prompts: Pick<OpenCodePromptService, 'send'>;
  readonly #stops: Pick<OpenCodeStopService, 'stop'>;
  readonly #supervisor: Pick<ProcessSupervisor, 'identity' | 'owns' | 'observeExit'>;
  readonly #endpoint: () => OpenCodeEndpoint;
  readonly #reconcile: typeof reconcileOpenCodeSessionType;
  readonly #now: () => Date;
  readonly #workerSessionId: () => string;
  readonly #gracefulTimeoutMilliseconds: number;
  readonly #forceTimeoutMilliseconds: number;
  readonly #denyAllPermissions: boolean;
  readonly #endpoints = new Map<string, OpenCodeEndpoint>();

  constructor(
    workers: UnattendedWorkerRepository,
    dependencies: {
      readonly projects: WorkerProjects;
      readonly runtime: Pick<OpenCodeRuntimeService, 'start' | 'stop'>;
      readonly nativeSessions: Pick<OpenCodeSessionService, 'create' | 'validate'>;
      readonly prompts: Pick<OpenCodePromptService, 'send'>;
      readonly stops: Pick<OpenCodeStopService, 'stop'>;
      readonly supervisor: Pick<ProcessSupervisor, 'identity' | 'owns' | 'observeExit'>;
      readonly endpoint: () => OpenCodeEndpoint;
    },
    options: {
      readonly reconcile?: typeof reconcileOpenCodeSessionType;
      readonly now?: () => Date;
      readonly workerSessionId?: () => string;
      readonly gracefulTimeoutMilliseconds?: number;
      readonly forceTimeoutMilliseconds?: number;
      readonly denyAllPermissions?: boolean;
    } = {},
  ) {
    this.#workers = workers;
    this.#projects = dependencies.projects;
    this.#runtime = dependencies.runtime;
    this.#nativeSessions = dependencies.nativeSessions;
    this.#prompts = dependencies.prompts;
    this.#stops = dependencies.stops;
    this.#supervisor = dependencies.supervisor;
    this.#endpoint = dependencies.endpoint;
    if (options.reconcile === undefined) {
      throw new Error('A validated OpenCode reconciliation implementation is required.');
    }
    this.#reconcile = options.reconcile;
    this.#now = options.now ?? (() => new Date());
    this.#workerSessionId = options.workerSessionId ?? randomUUID;
    this.#gracefulTimeoutMilliseconds = boundedWorkerTimeout(
      options.gracefulTimeoutMilliseconds ?? 2_000,
    );
    this.#forceTimeoutMilliseconds = boundedWorkerTimeout(
      options.forceTimeoutMilliseconds ?? 5_000,
    );
    this.#denyAllPermissions = options.denyAllPermissions ?? true;
  }

  async start(input: {
    readonly task: UnattendedTaskDefinition;
    readonly checkpoint?: RotationCheckpointContent;
    readonly idempotencyKey: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly sessionId: string }> {
    throwIfWorkerAborted(input.signal);
    validateTaskRoute(input.task);
    const existing = this.#workers.getByStartKey(input.idempotencyKey);
    if (existing !== undefined) return this.#resolveStartReplay(existing, input.task);
    const attempt = parseWorkerAttempt(input.idempotencyKey, input.task.id);
    const workerSessionId = this.#workerSessionId();
    let worker = this.#workers.prepare({
      workerSessionId,
      taskId: input.task.id,
      projectId: input.task.projectId,
      modelId: input.task.modelId,
      attempt,
      startIdempotencyKey: input.idempotencyKey,
      occurredAt: this.#timestamp(),
    });
    let runtime: Awaited<ReturnType<OpenCodeRuntimeService['start']>> | undefined;
    let launchedRuntime:
      | Pick<Awaited<ReturnType<OpenCodeRuntimeService['start']>>, 'runtimeId' | 'identity'>
      | undefined;
    try {
      const project = await this.#projects.revalidateForOperation(input.task.projectId, true);
      if (!project.enabledAdapters.includes('opencode')) {
        throw new Error('OpenCode is not enabled for the registered project.');
      }
      await this.#nativeSessions.validate(input.task.projectId, input.signal);
      const endpoint = this.#endpoint();
      runtime = await this.#runtime.start({
        targetId: workerSessionId,
        idempotencyKey: `${input.idempotencyKey}_runtime`,
        endpoint,
        signal: input.signal,
        onLaunch: (launched) => {
          launchedRuntime = launched;
          worker = this.#workers.attachRuntime({
            workerSessionId,
            expectedVersion: worker.version,
            runtimeId: launched.runtimeId,
            processIdentity: launched.identity,
            occurredAt: this.#timestamp(),
          });
        },
      });
      const identity = this.#supervisor.identity(runtime.runtimeId);
      if (
        identity === undefined ||
        !hasRuntimeIdentity(worker) ||
        worker.runtimeId !== runtime.runtimeId ||
        !sameProcessIdentity(identity, runtime.identity) ||
        !sameProcessIdentity(worker.processIdentity, runtime.identity) ||
        !this.#supervisor.owns(runtime.runtimeId, worker.processIdentity)
      ) {
        throw new Error('Started unattended runtime ownership could not be verified.');
      }
      const native = await this.#nativeSessions.create({
        sessionId: workerSessionId,
        projectId: input.task.projectId,
        idempotencyKey: `${input.idempotencyKey}_native`,
        endpoint,
        signal: input.signal,
        denyAllPermissions: this.#denyAllPermissions,
      });
      worker = this.#workers.attachNativeSession({
        workerSessionId,
        expectedVersion: worker.version,
        runtimeId: runtime.runtimeId,
        processIdentity: identity,
        nativeSessionId: native.id,
        occurredAt: this.#timestamp(),
      });
      this.#endpoints.set(workerSessionId, endpoint);
      await this.#prompts.send({
        sessionId: workerSessionId,
        projectId: input.task.projectId,
        nativeSessionId: native.id,
        idempotencyKey: `${input.idempotencyKey}_prompt`,
        endpoint,
        text: workerPrompt(input.task, workerSessionId, input.checkpoint),
        signal: input.signal,
        beforeSend: () => {
          const current = this.#workers.get(workerSessionId);
          if (current?.version !== worker.version || current.state !== 'starting') {
            throw new Error('Unattended worker identity changed before prompt delivery.');
          }
        },
      });
      this.#workers.confirmRunning(workerSessionId, worker.version, this.#timestamp());
      return { sessionId: workerSessionId };
    } catch (error) {
      this.#endpoints.delete(workerSessionId);
      await this.#cleanupFailedStart(worker, runtime ?? launchedRuntime);
      throw error;
    }
  }

  async observe(sessionId: string, signal: AbortSignal): Promise<UnattendedWorkerObservation> {
    const worker = this.#requireOwnedWorker(sessionId);
    const receipt = this.#workers.latestReceipt(sessionId);
    if (receipt?.message.type === 'completed') {
      return {
        status: 'completed',
        completionEvidence: 'verified_worker_protocol',
        context: unknownContext(this.#timestamp()),
      };
    }
    if (receipt?.message.type === 'failed') {
      return {
        status: 'failed',
        failureCode: receipt.message.failureCode,
        context: unknownContext(this.#timestamp()),
      };
    }
    const snapshot = await this.#reconcileWorker(worker, signal);
    return workerObservation(snapshot, this.#timestamp());
  }

  ingestProtocolMessage(input: {
    readonly workerSessionId: string;
    readonly nativeSessionId: string;
    readonly sequence: number;
    readonly message: unknown;
    readonly receivedAt?: string;
  }): void {
    const worker = this.#requireOwnedWorker(input.workerSessionId);
    if (worker.nativeSessionId !== input.nativeSessionId) {
      throw new Error('Unattended protocol native session identity does not match.');
    }
    this.#workers.appendReceipt({
      workerSessionId: input.workerSessionId,
      sequence: input.sequence,
      message: input.message,
      receivedAt: input.receivedAt ?? this.#timestamp(),
    });
  }

  requestCheckpoint(
    sessionId: string,
    task: UnattendedTaskDefinition,
    signal: AbortSignal,
  ): Promise<RotationCheckpointContent> {
    throwIfWorkerAborted(signal);
    const worker = this.#requireOwnedWorker(sessionId);
    if (worker.taskId !== task.id || worker.projectId !== task.projectId) {
      throw new Error('Unattended checkpoint worker identity does not match.');
    }
    const receipt = this.#workers.latestReceipt(sessionId);
    if (receipt?.message.type !== 'checkpoint') {
      throw new Error('No verified unattended checkpoint receipt is available.');
    }
    if (
      receipt.message.checkpoint.sourceSessionId !== sessionId ||
      receipt.message.checkpoint.sourceNativeSessionId !== worker.nativeSessionId ||
      receipt.message.checkpoint.projectId !== task.projectId
    ) {
      throw new Error('Unattended checkpoint receipt identity does not match.');
    }
    return Promise.resolve(receipt.message.checkpoint);
  }

  async reconcileStart(
    task: UnattendedTaskDefinition,
    attempt: number,
    signal: AbortSignal,
  ): Promise<
    { readonly status: 'not_started' } | { readonly status: 'started'; readonly sessionId: string }
  > {
    throwIfWorkerAborted(signal);
    const worker = this.#workers.getByTaskAttempt(task.id, attempt);
    if (worker === undefined) return { status: 'not_started' };
    if (worker.projectId !== task.projectId || worker.modelId !== task.modelId) {
      throw new Error('Unattended worker start outcome is unresolved.');
    }
    if (worker.state === 'stopped' && !hasRuntimeIdentity(worker)) {
      return { status: 'not_started' };
    }
    if (worker.state !== 'running')
      throw new Error('Unattended worker start outcome is unresolved.');
    const owned = this.#requireOwnedWorker(worker.workerSessionId);
    await this.#reconcileWorker(owned, signal);
    return { status: 'started', sessionId: worker.workerSessionId };
  }

  async reconcileStop(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ readonly status: 'stopped' } | { readonly status: 'unknown' }> {
    throwIfWorkerAborted(signal);
    const worker = this.#workers.get(sessionId);
    if (worker?.state === 'stopped') return { status: 'stopped' };
    if (worker === undefined || !hasRuntimeIdentity(worker)) {
      return { status: 'unknown' };
    }
    if (this.#supervisor.owns(worker.runtimeId, worker.processIdentity)) {
      return { status: 'unknown' };
    }
    const exit = await this.#supervisor.observeExit(worker.runtimeId, worker.processIdentity);
    throwIfWorkerAborted(signal);
    if (exit.status !== 'exited') return { status: 'unknown' };
    const current = this.#workers.get(sessionId);
    if (current === undefined || current.state === 'stopped') return { status: 'stopped' };
    if (
      !hasRuntimeIdentity(current) ||
      !sameProcessIdentity(current.processIdentity, worker.processIdentity)
    ) {
      return { status: 'unknown' };
    }
    this.#workers.markState(sessionId, current.version, 'stopped', this.#timestamp());
    this.#endpoints.delete(sessionId);
    return { status: 'stopped' };
  }

  async stop(
    sessionId: string,
    reason: 'rotation' | 'completion' | 'owner_cancelled' | 'emergency_stop' | 'host_shutdown',
    signal: AbortSignal,
  ): Promise<{ readonly stopped: boolean }> {
    const worker = this.#workers.get(sessionId);
    if (worker?.state === 'stopped') return { stopped: true };
    if (worker === undefined || !hasCompleteIdentity(worker)) return { stopped: false };
    const endpoint = this.#endpoints.get(sessionId);
    if (endpoint === undefined) return { stopped: false };
    if (!this.#supervisor.owns(worker.runtimeId, worker.processIdentity)) return { stopped: false };
    const owned = { ...worker, endpoint };
    const stopping = this.#workers.markState(
      sessionId,
      worker.version,
      'stopping',
      this.#timestamp(),
    );
    try {
      const stopped = await this.#stops.stop({
        sessionId,
        projectId: owned.projectId,
        nativeSessionId: owned.nativeSessionId,
        runtimeId: owned.runtimeId,
        expectedIdentity: owned.processIdentity,
        idempotencyKey: `unattended-stop-${sessionId}-${reason}`,
        endpoint: owned.endpoint,
        gracefulTimeoutMilliseconds: this.#gracefulTimeoutMilliseconds,
        forceTimeoutMilliseconds: this.#forceTimeoutMilliseconds,
        signal,
      });
      if (stopped.status !== 'stopped') {
        this.#workers.markState(sessionId, stopping.version, 'unknown', this.#timestamp());
        return { stopped: false };
      }
      this.#workers.markState(sessionId, stopping.version, 'stopped', this.#timestamp());
      this.#endpoints.delete(sessionId);
      return { stopped: true };
    } catch {
      const current = this.#workers.get(sessionId);
      if (current?.state === 'stopping') {
        this.#workers.markState(sessionId, current.version, 'unknown', this.#timestamp());
      }
      return { stopped: false };
    }
  }

  #resolveStartReplay(
    worker: UnattendedWorkerRecord,
    task: UnattendedTaskDefinition,
  ): { readonly sessionId: string } {
    if (
      worker.taskId !== task.id ||
      worker.projectId !== task.projectId ||
      worker.modelId !== task.modelId ||
      worker.state !== 'running' ||
      !hasCompleteIdentity(worker) ||
      this.#endpoints.get(worker.workerSessionId) === undefined ||
      !this.#supervisor.owns(worker.runtimeId, worker.processIdentity)
    ) {
      throw new Error('Unattended worker start cannot be replayed safely.');
    }
    return { sessionId: worker.workerSessionId };
  }

  #requireOwnedWorker(sessionId: string): OwnedUnattendedWorker {
    const worker = this.#workers.get(sessionId);
    const endpoint = this.#endpoints.get(sessionId);
    if (
      worker === undefined ||
      worker.state !== 'running' ||
      !hasCompleteIdentity(worker) ||
      endpoint === undefined ||
      !this.#supervisor.owns(worker.runtimeId, worker.processIdentity)
    ) {
      throw new Error('Unattended worker ownership could not be verified.');
    }
    return { ...worker, endpoint };
  }

  async #reconcileWorker(
    worker: UnattendedWorkerRecord &
      Required<Pick<UnattendedWorkerRecord, 'nativeSessionId'>> & {
        readonly endpoint: OpenCodeEndpoint;
      },
    signal: AbortSignal,
  ): Promise<OpenCodeReconciliationSnapshot> {
    const project = await this.#projects.revalidateForOperation(worker.projectId, true);
    return this.#reconcile({
      endpoint: worker.endpoint,
      directory: project.canonicalRoot,
      nativeSessionId: worker.nativeSessionId,
      model: { providerId: 'omniroute', modelId: worker.modelId },
      signal,
    });
  }

  async #cleanupFailedStart(
    worker: UnattendedWorkerRecord,
    runtime:
      | Pick<Awaited<ReturnType<OpenCodeRuntimeService['start']>>, 'runtimeId' | 'identity'>
      | undefined,
  ): Promise<void> {
    let stopped = runtime === undefined;
    if (runtime !== undefined) {
      try {
        if (this.#supervisor.owns(runtime.runtimeId, runtime.identity)) {
          stopped =
            (
              await this.#runtime.stop(
                runtime.runtimeId,
                runtime.identity,
                this.#forceTimeoutMilliseconds,
              )
            ).status === 'stopped';
        } else {
          stopped =
            (await this.#supervisor.observeExit(runtime.runtimeId, runtime.identity)).status ===
            'exited';
        }
      } catch {
        stopped = false;
      }
    }
    const current = this.#workers.get(worker.workerSessionId);
    if (current !== undefined && current.state !== 'stopped') {
      this.#workers.markState(
        current.workerSessionId,
        current.version,
        stopped ? 'stopped' : 'unknown',
        this.#timestamp(),
      );
    }
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}

function sameProcessIdentity(
  left: UnattendedWorkerRecord['processIdentity'],
  right: NonNullable<UnattendedWorkerRecord['processIdentity']>,
): boolean {
  return (
    left !== undefined &&
    left.pid === right.pid &&
    left.startTime === right.startTime &&
    left.executablePath === right.executablePath &&
    left.runtimeNonce === right.runtimeNonce
  );
}
