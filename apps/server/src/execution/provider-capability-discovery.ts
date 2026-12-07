import {
  type ProviderCapabilityDiscovery,
  type ProviderCapabilityDiscoveryRequest,
  validateDiscoveredProviderCapability,
} from '@agent-control-center/core';

import type {
  ProviderCapabilityRepository,
  ProviderCapabilityState,
} from './provider-capability-repository.js';

export class ProviderCapabilityDiscoveryService {
  readonly #repository: ProviderCapabilityRepository;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #maximumAgeMs: number;

  constructor(options: {
    readonly repository: ProviderCapabilityRepository;
    readonly now?: () => Date;
    readonly timeoutMs?: number;
    readonly maximumAgeMs?: number;
  }) {
    this.#repository = options.repository;
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = boundedDuration(options.timeoutMs ?? 3_000, 'timeout');
    this.#maximumAgeMs = boundedDuration(options.maximumAgeMs ?? 300_000, 'maximum age');
  }

  async discover(
    request: ProviderCapabilityDiscoveryRequest,
    provider: ProviderCapabilityDiscovery,
    signal?: AbortSignal,
  ): Promise<ProviderCapabilityState> {
    const checkedAt = this.#now().toISOString();
    if (provider.sourceId !== request.sourceId) {
      return this.#repository.markDiscoveryFailure(
        request,
        checkedAt,
        'Capability discovery source identity mismatch.',
      );
    }
    try {
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      const value = await provider.discover(combined);
      const capability = validateDiscoveredProviderCapability(
        value,
        request,
        checkedAt,
        this.#maximumAgeMs,
      );
      return this.#repository.replaceAvailable(request.sourceId, capability, checkedAt);
    } catch {
      return this.#repository.markDiscoveryFailure(
        request,
        checkedAt,
        'Provider capability discovery failed validation or availability checks.',
      );
    }
  }
}

function boundedDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 86_400_000) {
    throw new Error(`Provider capability ${label} is invalid.`);
  }
  return value;
}
