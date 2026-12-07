import {
  type DiscoveredProviderCapability,
  type ProviderCapabilityDiscoveryRequest,
  type ProviderCapabilityStatus,
  type ProviderLocality,
  type ProviderQuotaState,
  type ReasoningRequirement,
} from '@agent-control-center/core';

import type { DatabaseConnection } from '../persistence/database.js';

export interface ProviderCapabilityState {
  readonly sourceId: string;
  readonly configured: DiscoveredProviderCapability['configured'];
  readonly observed?: DiscoveredProviderCapability['observed'];
  readonly locality: ProviderLocality;
  readonly identityValidated: boolean;
  readonly supportedReasoning: readonly ReasoningRequirement[];
  readonly quotaState: ProviderQuotaState;
  readonly retryAt?: string;
  readonly status: ProviderCapabilityStatus;
  readonly discoveredAt?: string;
  readonly expiresAt?: string;
  readonly checkedAt: string;
  readonly failureReason?: string;
  readonly version: number;
}

export class ProviderCapabilityRepository {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  replaceAvailable(
    sourceId: string,
    capability: DiscoveredProviderCapability,
    checkedAt: string,
  ): ProviderCapabilityState {
    validateSourceId(sourceId);
    validateTimestamp(checkedAt);
    validateAvailableCapability(capability);
    this.#database.run(
      `INSERT INTO provider_capability_state (
         source_id, configured_provider_id, configured_model_id, observed_provider_id,
         observed_model_id, locality, identity_validated, supported_reasoning_json,
         quota_state, retry_at, compatibility_status, discovered_at, expires_at,
         checked_at, failure_reason
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'available', ?, ?, ?, NULL)
       ON CONFLICT (source_id, configured_provider_id, configured_model_id) DO UPDATE SET
         observed_provider_id = excluded.observed_provider_id,
         observed_model_id = excluded.observed_model_id,
         locality = excluded.locality,
         identity_validated = 1,
         supported_reasoning_json = excluded.supported_reasoning_json,
         quota_state = excluded.quota_state,
         retry_at = excluded.retry_at,
         compatibility_status = 'available',
         discovered_at = excluded.discovered_at,
         expires_at = excluded.expires_at,
         checked_at = excluded.checked_at,
         failure_reason = NULL,
         version = provider_capability_state.version + 1`,
      sourceId,
      capability.configured.providerId,
      capability.configured.modelId,
      capability.observed.providerId,
      capability.observed.modelId,
      capability.locality,
      JSON.stringify(capability.supportedReasoning),
      capability.quotaState,
      capability.retryAt ?? null,
      capability.discoveredAt,
      capability.expiresAt,
      checkedAt,
    );
    return this.getRequired(sourceId, capability.configured);
  }

  markDiscoveryFailure(
    request: ProviderCapabilityDiscoveryRequest,
    checkedAt: string,
    reason: string,
  ): ProviderCapabilityState {
    validateSourceId(request.sourceId);
    validateRequest(request);
    validateTimestamp(checkedAt);
    validateReason(reason);
    const existing = this.get(request.sourceId, request.configured);
    if (existing === undefined) {
      this.#database.run(
        `INSERT INTO provider_capability_state (
           source_id, configured_provider_id, configured_model_id, locality,
           identity_validated, supported_reasoning_json, quota_state,
           compatibility_status, checked_at, failure_reason
         ) VALUES (?, ?, ?, ?, 0, '[]', 'unavailable', 'unavailable', ?, ?)`,
        request.sourceId,
        request.configured.providerId,
        request.configured.modelId,
        request.locality,
        checkedAt,
        reason,
      );
    } else {
      this.#database.run(
        `UPDATE provider_capability_state
         SET compatibility_status = 'stale', checked_at = ?, failure_reason = ?,
             version = version + 1
         WHERE source_id = ? AND configured_provider_id = ? AND configured_model_id = ?`,
        checkedAt,
        reason,
        request.sourceId,
        request.configured.providerId,
        request.configured.modelId,
      );
    }
    return this.getRequired(request.sourceId, request.configured);
  }

  get(
    sourceId: string,
    identity: ProviderCapabilityDiscoveryRequest['configured'],
  ): ProviderCapabilityState | undefined {
    const row = this.#database.get(
      `SELECT * FROM provider_capability_state
       WHERE source_id = ? AND configured_provider_id = ? AND configured_model_id = ?`,
      sourceId,
      identity.providerId,
      identity.modelId,
    );
    return row === undefined ? undefined : mapState(row as ProviderCapabilityRow);
  }

  listForRouting(now: string): DiscoveredProviderCapability[] {
    validateTimestamp(now);
    const rows = this.#database.all(
      `SELECT * FROM provider_capability_state
       WHERE compatibility_status = 'available' AND identity_validated = 1
         AND discovered_at <= ? AND expires_at > ?
       ORDER BY source_id, configured_provider_id, configured_model_id`,
      now,
      now,
    ) as ProviderCapabilityRow[];
    return rows.map((row) => {
      const state = mapState(row);
      if (
        state.observed === undefined ||
        state.discoveredAt === undefined ||
        state.expiresAt === undefined ||
        !state.identityValidated
      ) {
        throw new Error('Stored routable provider capability is incomplete.');
      }
      return {
        configured: state.configured,
        observed: state.observed,
        locality: state.locality,
        identityValidated: true,
        supportedReasoning: state.supportedReasoning,
        quotaState: state.quotaState,
        ...(state.retryAt === undefined ? {} : { retryAt: state.retryAt }),
        status: state.status,
        discoveredAt: state.discoveredAt,
        expiresAt: state.expiresAt,
      };
    });
  }

  refreshStale(now: string): number {
    validateTimestamp(now);
    const count = (
      this.#database.get(
        `SELECT count(*) AS count FROM provider_capability_state
         WHERE compatibility_status = 'available' AND expires_at <= ?`,
        now,
      ) as { count: number }
    ).count;
    this.#database.run(
      `UPDATE provider_capability_state
       SET compatibility_status = 'stale', checked_at = ?,
           failure_reason = 'Capability discovery expired.', version = version + 1
       WHERE compatibility_status = 'available' AND expires_at <= ?`,
      now,
      now,
    );
    return count;
  }

  private getRequired(
    sourceId: string,
    identity: ProviderCapabilityDiscoveryRequest['configured'],
  ): ProviderCapabilityState {
    const state = this.get(sourceId, identity);
    if (state === undefined) throw new Error('Provider capability state was not persisted.');
    return state;
  }
}

interface ProviderCapabilityRow {
  source_id: string;
  configured_provider_id: string;
  configured_model_id: string;
  observed_provider_id: string | null;
  observed_model_id: string | null;
  locality: ProviderLocality;
  identity_validated: number;
  supported_reasoning_json: string;
  quota_state: ProviderQuotaState;
  retry_at: string | null;
  compatibility_status: ProviderCapabilityStatus;
  discovered_at: string | null;
  expires_at: string | null;
  checked_at: string;
  failure_reason: string | null;
  version: number;
}

function mapState(row: ProviderCapabilityRow): ProviderCapabilityState {
  const supportedReasoning = parseReasoning(row.supported_reasoning_json);
  const observed =
    row.observed_provider_id === null || row.observed_model_id === null
      ? undefined
      : { providerId: row.observed_provider_id, modelId: row.observed_model_id };
  return {
    sourceId: row.source_id,
    configured: {
      providerId: row.configured_provider_id,
      modelId: row.configured_model_id,
    },
    ...(observed === undefined ? {} : { observed }),
    locality: row.locality,
    identityValidated: row.identity_validated === 1,
    supportedReasoning,
    quotaState: row.quota_state,
    ...(row.retry_at === null ? {} : { retryAt: row.retry_at }),
    status: row.compatibility_status,
    ...(row.discovered_at === null ? {} : { discoveredAt: row.discovered_at }),
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
    checkedAt: row.checked_at,
    ...(row.failure_reason === null ? {} : { failureReason: row.failure_reason }),
    version: row.version,
  };
}

function parseReasoning(value: string): ReasoningRequirement[] {
  const parsed = JSON.parse(value) as unknown;
  if (
    !Array.isArray(parsed) ||
    parsed.length > 3 ||
    parsed.some((item) => item !== 'high' && item !== 'medium' && item !== 'low') ||
    new Set(parsed).size !== parsed.length
  ) {
    throw new Error('Stored provider capabilities are invalid.');
  }
  return parsed as ReasoningRequirement[];
}

function validateSourceId(sourceId: string): void {
  if (sourceId.length < 1 || sourceId.length > 128 || !/^[A-Za-z0-9._-]+$/u.test(sourceId)) {
    throw new Error('Provider capability source is invalid.');
  }
}

function validateRequest(request: ProviderCapabilityDiscoveryRequest): void {
  if (
    !validIdentityPart(request.configured.providerId) ||
    !validIdentityPart(request.configured.modelId)
  ) {
    throw new Error('Provider capability request is invalid.');
  }
}

function validIdentityPart(value: string): boolean {
  return value.length >= 1 && value.length <= 200 && /^[A-Za-z0-9._:/-]+$/u.test(value);
}

function validateTimestamp(value: string): void {
  if (value.length > 35 || !Number.isFinite(Date.parse(value))) {
    throw new Error('Provider capability timestamp is invalid.');
  }
}

function validateReason(reason: string): void {
  if (reason.length < 1 || reason.length > 256 || reason.includes('\0')) {
    throw new Error('Provider capability failure reason is invalid.');
  }
}

function validateAvailableCapability(capability: DiscoveredProviderCapability): void {
  if (
    capability.status !== 'available' ||
    !capability.identityValidated ||
    capability.configured.providerId !== capability.observed.providerId ||
    capability.configured.modelId !== capability.observed.modelId ||
    !validIdentityPart(capability.configured.providerId) ||
    !validIdentityPart(capability.configured.modelId) ||
    capability.supportedReasoning.length < 1 ||
    capability.supportedReasoning.length > 3 ||
    new Set(capability.supportedReasoning).size !== capability.supportedReasoning.length ||
    (capability.retryAt !== undefined && !validTimestampValue(capability.retryAt)) ||
    !validTimestampValue(capability.discoveredAt) ||
    !validTimestampValue(capability.expiresAt) ||
    Date.parse(capability.expiresAt) <= Date.parse(capability.discoveredAt)
  ) {
    throw new Error('Provider capability state is invalid.');
  }
}

function validTimestampValue(value: string): boolean {
  return value.length <= 35 && Number.isFinite(Date.parse(value));
}
