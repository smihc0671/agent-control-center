export interface ResourceSample {
  readonly sampledAt: number;
  readonly cpuPercent?: number;
  readonly ramPercent?: number;
  readonly diskFreeBytes?: number;
}

export interface ResourceThresholds {
  readonly ramWarningPercent: number;
  readonly ramCriticalPercent: number;
  readonly cpuWarningPercent: number;
  readonly cpuCriticalPercent: number;
  readonly cpuWindowMs: number;
  readonly hysteresisPoints: number;
  readonly diskReserveBytes: number;
  readonly staleAfterMs: number;
}

export interface AdmissionDecision {
  readonly allowed: boolean;
  readonly level: 'normal' | 'warning' | 'critical' | 'unavailable' | 'cold_start';
  readonly reasons: readonly string[];
}

export class ResourceAdmission {
  readonly #thresholds: ResourceThresholds;
  readonly #samples: ResourceSample[] = [];
  readonly #startedAt: number;
  #cpuCritical = false;

  constructor(thresholds: ResourceThresholds, startedAt: number) {
    this.#thresholds = thresholds;
    this.#startedAt = startedAt;
  }

  addSample(sample: ResourceSample): void {
    this.#samples.push(sample);
    const cutoff = sample.sampledAt - this.#thresholds.cpuWindowMs;
    while ((this.#samples[0]?.sampledAt ?? sample.sampledAt) < cutoff) this.#samples.shift();
  }

  evaluate(now: number): AdmissionDecision {
    const latest = this.#samples.at(-1);
    if (latest === undefined || now - latest.sampledAt > this.#thresholds.staleAfterMs) {
      return {
        allowed: false,
        level: 'unavailable',
        reasons: ['Resource sample is unavailable or stale.'],
      };
    }
    if (now - this.#startedAt < this.#thresholds.cpuWindowMs) {
      return {
        allowed: false,
        level: 'cold_start',
        reasons: ['CPU admission window is still warming.'],
      };
    }
    const reasons = [];
    if (latest.ramPercent === undefined) reasons.push('RAM usage is unavailable.');
    else if (latest.ramPercent >= this.#thresholds.ramCriticalPercent)
      reasons.push('RAM usage is critical.');
    if (latest.diskFreeBytes === undefined) reasons.push('Disk free space is unavailable.');
    else if (latest.diskFreeBytes < this.#thresholds.diskReserveBytes)
      reasons.push('Disk reserve is critical.');

    const cpuValues = this.#samples
      .map((sample) => sample.cpuPercent)
      .filter((value): value is number => value !== undefined);
    if (cpuValues.length === 0) reasons.push('CPU usage is unavailable.');
    else {
      const average = cpuValues.reduce((sum, value) => sum + value, 0) / cpuValues.length;
      if (average >= this.#thresholds.cpuCriticalPercent) this.#cpuCritical = true;
      else if (average < this.#thresholds.cpuCriticalPercent - this.#thresholds.hysteresisPoints) {
        this.#cpuCritical = false;
      }
      if (this.#cpuCritical) reasons.push('Sustained CPU usage is critical.');
    }

    if (reasons.length > 0) return { allowed: false, level: 'critical', reasons };
    const warning =
      (latest.ramPercent ?? 0) >= this.#thresholds.ramWarningPercent ||
      cpuValues.reduce((sum, value) => sum + value, 0) / cpuValues.length >=
        this.#thresholds.cpuWarningPercent;
    return { allowed: true, level: warning ? 'warning' : 'normal', reasons: [] };
  }
}

export const defaultResourceThresholds: ResourceThresholds = {
  ramWarningPercent: 75,
  ramCriticalPercent: 85,
  cpuWarningPercent: 80,
  cpuCriticalPercent: 90,
  cpuWindowMs: 60_000,
  hysteresisPoints: 5,
  diskReserveBytes: 5 * 1024 * 1024 * 1024,
  staleAfterMs: 15_000,
};
