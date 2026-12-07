import type { AdmissionDecision, ResourceSample } from '@agent-control-center/core';
import type {
  HostResourceSample,
  OwnedProcessResourceSample,
  WindowsResourceSampler,
} from '@agent-control-center/platform-windows';

export interface MetricsSnapshot {
  readonly sampledAt?: string;
  readonly stale: boolean;
  readonly host: {
    readonly cpuPercent?: number;
    readonly ramPercent?: number;
    readonly diskFreeBytes?: number;
  };
  readonly ownedProcesses: {
    readonly cpuPercent?: number;
    readonly memoryBytes?: number;
    readonly processCount?: number;
  };
  readonly pressure: AdmissionDecision;
}

export class MetricsService {
  readonly #sampler: Pick<WindowsResourceSampler, 'sample'>;
  readonly #admission: {
    addSample(sample: ResourceSample): void;
    evaluate(now: number): AdmissionDecision;
  };
  readonly #owned: { sampleOwnedResources(now?: number): OwnedProcessResourceSample | undefined };
  readonly #activeIntervalMs: number;
  readonly #idleIntervalMs: number;
  readonly #staleAfterMs: number;
  readonly #now: () => number;
  #active = false;
  #timer: NodeJS.Timeout | undefined;
  #latest: HostResourceSample | undefined;
  #latestOwned: OwnedProcessResourceSample | undefined;

  constructor(options: {
    readonly sampler: Pick<WindowsResourceSampler, 'sample'>;
    readonly admission: {
      addSample(sample: ResourceSample): void;
      evaluate(now: number): AdmissionDecision;
    };
    readonly owned: { sampleOwnedResources(now?: number): OwnedProcessResourceSample | undefined };
    readonly activeIntervalMs: number;
    readonly idleIntervalMs: number;
    readonly staleAfterMs: number;
    readonly now?: () => number;
  }) {
    if (
      !validInterval(options.activeIntervalMs) ||
      !validInterval(options.idleIntervalMs) ||
      options.idleIntervalMs < options.activeIntervalMs ||
      !validInterval(options.staleAfterMs)
    ) {
      throw new Error('Metric scheduling intervals are invalid.');
    }
    this.#sampler = options.sampler;
    this.#admission = options.admission;
    this.#owned = options.owned;
    this.#activeIntervalMs = options.activeIntervalMs;
    this.#idleIntervalMs = options.idleIntervalMs;
    this.#staleAfterMs = options.staleAfterMs;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    if (this.#timer !== undefined) return;
    void this.sampleNow();
    this.#schedule();
  }

  stop(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  setActive(active: boolean): void {
    if (this.#active === active) return;
    this.#active = active;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#schedule();
    }
  }

  async sampleNow(): Promise<void> {
    try {
      const sample = await this.#sampler.sample();
      this.#latest = sample;
      this.#admission.addSample(sample);
    } catch {
      // A failed probe leaves the previous sample to become explicitly stale.
    }
    try {
      this.#latestOwned = this.#owned.sampleOwnedResources(this.#now());
    } catch {
      this.#latestOwned = undefined;
    }
  }

  snapshot(): MetricsSnapshot {
    const now = this.#now();
    const latest = this.#latest;
    const stale = latest === undefined || now - latest.sampledAt > this.#staleAfterMs;
    const pressure = this.#admission.evaluate(now);
    return {
      ...(latest === undefined ? {} : { sampledAt: new Date(latest.sampledAt).toISOString() }),
      stale,
      host: stale
        ? {}
        : {
            ...(latest.cpuPercent === undefined ? {} : { cpuPercent: latest.cpuPercent }),
            ...(latest.ramPercent === undefined ? {} : { ramPercent: latest.ramPercent }),
            ...(latest.diskFreeBytes === undefined ? {} : { diskFreeBytes: latest.diskFreeBytes }),
          },
      ownedProcesses:
        this.#latestOwned === undefined || now - this.#latestOwned.sampledAt > this.#staleAfterMs
          ? {}
          : {
              ...(this.#latestOwned.cpuPercent === undefined
                ? {}
                : { cpuPercent: this.#latestOwned.cpuPercent }),
              ...(this.#latestOwned.memoryBytes === undefined
                ? {}
                : { memoryBytes: this.#latestOwned.memoryBytes }),
              processCount: this.#latestOwned.processCount,
            },
      pressure,
    };
  }

  #schedule(): void {
    const interval = this.#active ? this.#activeIntervalMs : this.#idleIntervalMs;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.sampleNow().finally(() => {
        this.#schedule();
      });
    }, interval);
    this.#timer.unref();
  }
}

function validInterval(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1000 && value <= 300_000;
}
