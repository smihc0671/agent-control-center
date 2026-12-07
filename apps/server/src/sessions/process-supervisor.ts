import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import {
  type OwnedProcessResourceSample,
  WindowsJobProcess,
  type WindowsProcessLaunch,
  type WindowsAlternateIdentity,
  type ControllerProcessProtection,
} from '@agent-control-center/platform-windows';
import type { ProcessIdentity } from '@agent-control-center/core';

export interface ManagedProcess {
  readonly identity: ProcessIdentity;
  waitForExit(timeoutMilliseconds: number, signal?: AbortSignal): Promise<boolean>;
  terminate(timeoutMilliseconds: number, signal?: AbortSignal): Promise<boolean>;
  releaseAfterExit(): void;
  sampleResources?(now?: number): OwnedProcessResourceSample;
}

export interface ProcessFactory {
  launch(input: WindowsProcessLaunch): ManagedProcess;
}

export interface RuntimeDefinition {
  readonly executablePath: string;
  readonly arguments: readonly string[];
  readonly workingDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly alternateIdentity?: WindowsAlternateIdentity;
  readonly controllerProtection?: ControllerProcessProtection;
}

export interface StopProcessResult {
  readonly status: 'stopped' | 'stop_failed' | 'not_owned';
  readonly forced: boolean;
}

export interface ProcessExitResult {
  readonly status: 'exited' | 'not_owned';
  readonly expected: boolean;
}

interface OwnedRuntime {
  readonly process: ManagedProcess;
  stop: Promise<StopProcessResult> | undefined;
  emergencyStop: Promise<StopProcessResult> | undefined;
  forceStop: Promise<StopProcessResult> | undefined;
  exitObservation: Promise<ProcessExitResult> | undefined;
  exitResult: ProcessExitResult | undefined;
  expectedExit: boolean;
}

interface RetainedExitObservation {
  readonly identity: ProcessIdentity;
  readonly exit: Promise<ProcessExitResult>;
}

export interface EmergencyStopTarget {
  readonly runtimeId: string;
  readonly identity: ProcessIdentity;
}

const exitObservationIntervalMilliseconds = 300_000;
const exitObservationRetryMilliseconds = 100;

const defaultFactory: ProcessFactory = {
  launch: (input) => WindowsJobProcess.launch(input),
};

export class ProcessSupervisor {
  readonly #definitions: ReadonlyMap<string, RuntimeDefinition>;
  readonly #factory: ProcessFactory;
  readonly #runtimeId: () => string;
  readonly #owned = new Map<string, OwnedRuntime>();
  readonly #exitObservations = new Map<string, RetainedExitObservation>();
  #executionLocked: boolean;
  #executionGeneration = 1;

  constructor(
    definitions: ReadonlyMap<string, RuntimeDefinition>,
    factory: ProcessFactory = defaultFactory,
    runtimeId: () => string = randomUUID,
    options: { readonly initiallyLocked?: boolean } = {},
  ) {
    this.#definitions = definitions;
    this.#factory = factory;
    this.#runtimeId = runtimeId;
    this.#executionLocked = options.initiallyLocked ?? true;
  }

  launch(
    definitionId: string,
    runtimeConfiguration?: {
      readonly arguments: readonly string[];
      readonly environment: Readonly<Record<string, string>>;
    },
  ): {
    runtimeId: string;
    identity: ProcessIdentity;
    exit: Promise<ProcessExitResult>;
  } {
    if (this.#executionLocked) throw new Error('Emergency execution lock is active.');
    const definition = this.#definitions.get(definitionId);
    if (definition === undefined) throw new Error('Unknown runtime definition.');
    const runtimeId = this.#runtimeId();
    if (
      runtimeId.length < 16 ||
      runtimeId.length > 128 ||
      this.#owned.has(runtimeId) ||
      this.#exitObservations.has(runtimeId)
    ) {
      throw new Error('Runtime identity generation failed.');
    }
    const process = this.#factory.launch({
      ...definition,
      ...(runtimeConfiguration === undefined
        ? {}
        : {
            arguments: runtimeConfiguration.arguments,
            environment: { ...definition.environment, ...runtimeConfiguration.environment },
          }),
      runtimeNonce: runtimeId,
    });
    const owned: OwnedRuntime = {
      process,
      stop: undefined,
      emergencyStop: undefined,
      forceStop: undefined,
      exitObservation: undefined,
      exitResult: undefined,
      expectedExit: false,
    };
    this.#owned.set(runtimeId, owned);
    const exit = this.#observeOwnedExit(runtimeId, owned);
    owned.exitObservation = exit;
    this.#exitObservations.set(runtimeId, { identity: process.identity, exit });
    return { runtimeId, identity: process.identity, exit };
  }

  lockExecutionAndSnapshot(): readonly EmergencyStopTarget[] {
    this.lockExecution();
    return [...this.#owned.entries()].map(([runtimeId, owned]) => ({
      runtimeId,
      identity: owned.process.identity,
    }));
  }

  lockExecution(): void {
    this.#executionLocked = true;
  }

  unlockExecution(): void {
    if (this.#owned.size > 0) {
      throw new Error('Cannot unlock execution while process ownership is retained.');
    }
    this.#executionLocked = false;
    this.#executionGeneration += 1;
  }

  canUnlockExecution(): boolean {
    return this.#owned.size === 0;
  }

  executionLocked(): boolean {
    return this.#executionLocked;
  }

  executionGeneration(): number {
    return this.#executionGeneration;
  }

  owns(runtimeId: string, identity: ProcessIdentity): boolean {
    const current = this.#owned.get(runtimeId)?.process.identity;
    return current !== undefined && sameIdentity(current, identity);
  }

  identity(runtimeId: string): ProcessIdentity | undefined {
    return this.#owned.get(runtimeId)?.process.identity;
  }

  sampleOwnedResources(now: number = Date.now()): OwnedProcessResourceSample | undefined {
    let cpuPercent = 0;
    let memoryBytes = 0;
    let hasMemory = false;
    let processCount = 0;
    let hasCpu = false;
    for (const owned of this.#owned.values()) {
      if (owned.process.sampleResources === undefined) continue;
      const sample = owned.process.sampleResources(now);
      if (sample.cpuPercent !== undefined) {
        cpuPercent += sample.cpuPercent;
        hasCpu = true;
      }
      if (sample.memoryBytes !== undefined) {
        memoryBytes += sample.memoryBytes;
        hasMemory = true;
      }
      processCount += sample.processCount;
    }
    if (processCount === 0 && !hasCpu && !hasMemory) return undefined;
    return {
      sampledAt: now,
      ...(hasCpu ? { cpuPercent: Math.min(100, cpuPercent) } : {}),
      ...(hasMemory ? { memoryBytes } : {}),
      processCount,
    };
  }

  async stop(input: {
    readonly runtimeId: string;
    readonly expectedIdentity: ProcessIdentity;
    readonly mode: 'graceful' | 'force';
    readonly gracefulAbort?: (signal: AbortSignal) => Promise<void>;
    readonly gracefulTimeoutMilliseconds: number;
    readonly forceTimeoutMilliseconds: number;
    readonly signal?: AbortSignal;
  }): Promise<StopProcessResult> {
    const owned = this.#owned.get(input.runtimeId);
    if (owned === undefined || !sameIdentity(owned.process.identity, input.expectedIdentity)) {
      return { status: 'not_owned', forced: false };
    }
    if (owned.stop !== undefined) return owned.stop;
    owned.expectedExit = true;
    const stop = this.#stopOwned(input.runtimeId, owned, input);
    owned.stop = stop;
    try {
      return await stop;
    } finally {
      if (this.#owned.get(input.runtimeId) === owned) owned.stop = undefined;
    }
  }

  async emergencyStop(input: {
    readonly target: EmergencyStopTarget;
    readonly gracefulAbort?: (signal: AbortSignal) => Promise<void>;
    readonly gracefulTimeoutMilliseconds: number;
    readonly forceTimeoutMilliseconds: number;
  }): Promise<StopProcessResult> {
    const owned = this.#owned.get(input.target.runtimeId);
    if (owned === undefined || !sameIdentity(owned.process.identity, input.target.identity)) {
      return { status: 'not_owned', forced: false };
    }
    if (owned.emergencyStop !== undefined) return owned.emergencyStop;
    owned.expectedExit = true;
    const stopping = this.#emergencyStopOwned(owned, input);
    owned.emergencyStop = stopping;
    return stopping;
  }

  async #emergencyStopOwned(
    owned: OwnedRuntime,
    input: Parameters<ProcessSupervisor['emergencyStop']>[0],
  ): Promise<StopProcessResult> {
    const deadline = Date.now() + input.gracefulTimeoutMilliseconds;
    try {
      await boundedAbort(
        input.gracefulAbort ?? (() => Promise.resolve()),
        input.gracefulTimeoutMilliseconds,
      );
    } catch {
      // Every graceful-path failure must still reach authoritative Job termination.
    }
    try {
      if (await owned.process.waitForExit(Math.max(0, deadline - Date.now()))) {
        this.#recordExit(input.target.runtimeId, owned);
        return { status: 'stopped', forced: false };
      }
    } catch {
      // The retained Job handle remains the authority when graceful observation is ambiguous.
    }
    try {
      return await this.#forceOwned(input.target.runtimeId, owned, input.forceTimeoutMilliseconds);
    } catch {
      return { status: 'stop_failed', forced: true };
    }
  }

  observeExit(runtimeId: string, expectedIdentity?: ProcessIdentity): Promise<ProcessExitResult> {
    const observation = this.#exitObservations.get(runtimeId);
    if (
      observation === undefined ||
      (expectedIdentity !== undefined && !sameIdentity(observation.identity, expectedIdentity))
    ) {
      return Promise.resolve({ status: 'not_owned', expected: false });
    }
    return observation.exit;
  }

  forgetExit(runtimeId: string): void {
    if (!this.#owned.has(runtimeId)) this.#exitObservations.delete(runtimeId);
  }

  async #stopOwned(
    runtimeId: string,
    owned: OwnedRuntime,
    input: Parameters<ProcessSupervisor['stop']>[0],
  ): Promise<StopProcessResult> {
    const { process } = owned;
    let forced = input.mode === 'force';
    if (input.mode === 'graceful') {
      const deadline = Date.now() + input.gracefulTimeoutMilliseconds;
      if (input.gracefulAbort !== undefined) {
        await boundedAbort(input.gracefulAbort, input.gracefulTimeoutMilliseconds, input.signal);
      }
      const remaining = Math.max(0, deadline - Date.now());
      try {
        if (await process.waitForExit(remaining, input.signal)) {
          this.#recordExit(runtimeId, owned);
          return { status: 'stopped', forced: false };
        }
      } catch {
        // An unverifiable graceful outcome must still escalate through the retained Job handle.
      }
      forced = true;
    }
    try {
      // Caller cancellation must not interrupt owned-tree termination or exit observation.
      const result = await this.#forceOwned(runtimeId, owned, input.forceTimeoutMilliseconds);
      return { ...result, forced };
    } catch {
      return { status: 'stop_failed', forced };
    }
  }

  async #forceOwned(
    runtimeId: string,
    owned: OwnedRuntime,
    timeoutMilliseconds: number,
  ): Promise<StopProcessResult> {
    if (owned.exitResult !== undefined) return { status: 'stopped', forced: true };
    if (owned.forceStop !== undefined) return owned.forceStop;
    const forceStop = (async (): Promise<StopProcessResult> => {
      try {
        if (!(await owned.process.terminate(timeoutMilliseconds))) {
          return { status: 'stop_failed', forced: true };
        }
        this.#recordExit(runtimeId, owned);
        return { status: 'stopped', forced: true };
      } catch {
        return { status: 'stop_failed', forced: true };
      }
    })();
    owned.forceStop = forceStop;
    try {
      return await forceStop;
    } finally {
      if (
        this.#owned.get(runtimeId) === owned &&
        owned.forceStop === forceStop &&
        (await forceStop).status !== 'stopped'
      ) {
        owned.forceStop = undefined;
      }
    }
  }

  async #observeOwnedExit(runtimeId: string, owned: OwnedRuntime): Promise<ProcessExitResult> {
    for (;;) {
      try {
        if (await owned.process.waitForExit(exitObservationIntervalMilliseconds)) {
          return this.#recordExit(runtimeId, owned);
        }
        await delay(exitObservationRetryMilliseconds, undefined, { ref: false });
      } catch {
        // A transient observation failure cannot release ownership or manufacture an exit.
        await delay(exitObservationRetryMilliseconds, undefined, { ref: false });
      }
    }
  }

  #recordExit(runtimeId: string, owned: OwnedRuntime): ProcessExitResult {
    if (owned.exitResult !== undefined) return owned.exitResult;
    owned.process.releaseAfterExit();
    const result: ProcessExitResult = { status: 'exited', expected: owned.expectedExit };
    owned.exitResult = result;
    if (this.#owned.get(runtimeId) === owned) this.#owned.delete(runtimeId);
    return result;
  }
}

function sameIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return (
    left.pid === right.pid &&
    left.startTime === right.startTime &&
    left.executablePath === right.executablePath &&
    left.runtimeNonce === right.runtimeNonce
  );
}

async function boundedAbort(
  abort: (signal: AbortSignal) => Promise<void>,
  timeoutMilliseconds: number,
  outerSignal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMilliseconds);
  const onOuterAbort = (): void => {
    controller.abort();
  };
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    await Promise.race([
      Promise.resolve()
        .then(() => abort(controller.signal))
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        controller.signal.addEventListener(
          'abort',
          () => {
            resolve();
          },
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}
