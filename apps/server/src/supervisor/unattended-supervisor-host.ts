import type { UnattendedSupervisor, UnattendedSupervisorTick } from './unattended-supervisor.js';

export interface UnattendedSupervisorHostOptions {
  readonly idlePollMilliseconds?: number;
  readonly activePollMilliseconds?: number;
  readonly maximumSleepMilliseconds?: number;
  readonly shutdownTimeoutMilliseconds?: number;
  readonly now?: () => Date;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly onError?: (error: unknown) => void;
  readonly emergencyLocked?: () => boolean;
}

export class UnattendedSupervisorHost {
  readonly #supervisor: Pick<
    UnattendedSupervisor,
    'recover' | 'tick' | 'nextRetryAt' | 'shutdown' | 'emergencyStop'
  >;
  readonly #idlePollMilliseconds: number;
  readonly #activePollMilliseconds: number;
  readonly #maximumSleepMilliseconds: number;
  readonly #shutdownTimeoutMilliseconds: number;
  readonly #now: () => Date;
  readonly #sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly #onError: (error: unknown) => void;
  readonly #emergencyLocked: () => boolean;
  readonly #controller = new AbortController();
  #run: Promise<void> | undefined;
  #shutdown: Promise<void> | undefined;

  constructor(
    supervisor: Pick<
      UnattendedSupervisor,
      'recover' | 'tick' | 'nextRetryAt' | 'shutdown' | 'emergencyStop'
    >,
    options: UnattendedSupervisorHostOptions = {},
  ) {
    this.#supervisor = supervisor;
    this.#idlePollMilliseconds = boundedDelay(options.idlePollMilliseconds ?? 30_000);
    this.#activePollMilliseconds = boundedDelay(options.activePollMilliseconds ?? 1_000);
    this.#maximumSleepMilliseconds = boundedDelay(options.maximumSleepMilliseconds ?? 300_000);
    this.#shutdownTimeoutMilliseconds = boundedDelay(options.shutdownTimeoutMilliseconds ?? 30_000);
    this.#now = options.now ?? (() => new Date());
    this.#sleep = options.sleep ?? wait;
    this.#onError = options.onError ?? (() => undefined);
    this.#emergencyLocked = options.emergencyLocked ?? (() => false);
  }

  start(): Promise<void> {
    if (this.#run !== undefined) return this.#run;
    if (this.#controller.signal.aborted) {
      throw new Error('Unattended supervisor host cannot be restarted after shutdown.');
    }
    this.#run = this.#runLoop();
    return this.#run;
  }

  shutdown(): Promise<void> {
    if (this.#shutdown !== undefined) return this.#shutdown;
    this.#shutdown = this.#runShutdown();
    return this.#shutdown;
  }

  async emergencyStop(signal: AbortSignal): Promise<UnattendedSupervisorTick> {
    this.#controller.abort(new Error('Emergency stop closed unattended host admission.'));
    try {
      await this.#run;
    } catch {
      // The explicit emergency operation remains authoritative after loop cancellation.
    }
    return this.#supervisor.emergencyStop(signal);
  }

  async #runLoop(): Promise<void> {
    await this.#supervisor.recover(this.#controller.signal);
    while (!this.#controller.signal.aborted) {
      let tick: UnattendedSupervisorTick;
      try {
        tick = this.#emergencyLocked()
          ? await this.#supervisor.emergencyStop(this.#controller.signal)
          : await this.#supervisor.tick(this.#controller.signal);
      } catch (error) {
        this.#onError(error);
        await this.#sleep(this.#idlePollMilliseconds, this.#controller.signal);
        continue;
      }
      await this.#sleep(this.#delayAfter(tick), this.#controller.signal);
    }
  }

  async #runShutdown(): Promise<void> {
    this.#controller.abort(new Error('Unattended supervisor host is shutting down.'));
    try {
      await this.#run;
    } catch {
      // Cancellation and an interrupted tick are reconciled by the explicit shutdown operation.
    }
    const shutdownController = new AbortController();
    const timeout = setTimeout(() => {
      shutdownController.abort(new Error('Unattended supervisor shutdown timed out.'));
    }, this.#shutdownTimeoutMilliseconds);
    timeout.unref();
    try {
      await this.#supervisor.shutdown(shutdownController.signal);
    } finally {
      clearTimeout(timeout);
    }
  }

  #delayAfter(tick: UnattendedSupervisorTick): number {
    if (tick.status === 'advanced') return 0;
    const nextRetryAt = this.#supervisor.nextRetryAt();
    if (nextRetryAt !== undefined) {
      const dueIn = Date.parse(nextRetryAt) - this.#now().getTime();
      if (Number.isFinite(dueIn) && dueIn > 0) {
        return Math.min(dueIn, this.#maximumSleepMilliseconds);
      }
    }
    return tick.status === 'waiting' ? this.#activePollMilliseconds : this.#idlePollMilliseconds;
  }
}

function boundedDelay(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 3_600_000) {
    throw new Error('Unattended supervisor host delay is invalid.');
  }
  return value;
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
