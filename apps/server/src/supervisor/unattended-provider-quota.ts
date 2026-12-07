import type {
  ProviderQuotaAvailability,
  UnattendedQuotaPort,
  UnattendedTaskDefinition,
} from '@agent-control-center/core';

import type { ProviderCapabilityRepository } from '../execution/provider-capability-repository.js';

export class DurableUnattendedQuotaPort implements UnattendedQuotaPort {
  readonly #capabilities: Pick<ProviderCapabilityRepository, 'get'>;
  readonly #sourceId: string;
  readonly #now: () => Date;

  constructor(
    capabilities: Pick<ProviderCapabilityRepository, 'get'>,
    options: { readonly sourceId: string; readonly now?: () => Date },
  ) {
    if (!/^[A-Za-z0-9._-]{1,128}$/u.test(options.sourceId)) {
      throw new Error('Unattended quota source identity is invalid.');
    }
    this.#capabilities = capabilities;
    this.#sourceId = options.sourceId;
    this.#now = options.now ?? (() => new Date());
  }

  check(task: UnattendedTaskDefinition, signal: AbortSignal): Promise<ProviderQuotaAvailability> {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Quota check was cancelled.'),
      );
    }
    const now = this.#now();
    const observedAt = now.toISOString();
    const capability = this.#capabilities.get(this.#sourceId, {
      providerId: task.providerId,
      modelId: task.modelId,
    });
    if (
      capability === undefined ||
      capability.status !== 'available' ||
      !capability.identityValidated ||
      capability.locality !== 'cloud' ||
      capability.observed?.providerId !== task.providerId ||
      capability.observed.modelId !== task.modelId ||
      capability.discoveredAt === undefined ||
      capability.expiresAt === undefined ||
      Date.parse(capability.discoveredAt) > now.getTime() ||
      Date.parse(capability.expiresAt) <= now.getTime()
    ) {
      return Promise.resolve({
        status: 'unknown',
        observedAt,
        reason: 'Validated fresh provider quota evidence is unavailable.',
      });
    }
    if (capability.quotaState === 'available' || capability.quotaState === 'limited') {
      return Promise.resolve({ status: 'available', observedAt });
    }
    if (capability.quotaState === 'waiting_for_provider_quota') {
      return Promise.resolve({
        status: 'quota_restricted',
        observedAt,
        ...(capability.retryAt === undefined ? {} : { retryAt: capability.retryAt }),
      });
    }
    return Promise.resolve({
      status: 'unknown',
      observedAt,
      reason: 'Provider quota evidence is unavailable.',
    });
  }
}
