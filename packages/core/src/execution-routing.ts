import type {
  ExecutionClassification,
  ReasoningRequirement,
  TaskClassification,
  TaskWaitingState,
} from './task-execution.js';

export const providerQuotaStates = [
  'available',
  'limited',
  'waiting_for_provider_quota',
  'unavailable',
] as const;
export type ProviderQuotaState = (typeof providerQuotaStates)[number];
export type ProviderLocality = 'cloud' | 'local';

export interface RouteIdentity {
  readonly providerId: string;
  readonly modelId: string;
}

export interface ProviderCapability {
  readonly configured: RouteIdentity;
  readonly observed: RouteIdentity;
  readonly locality: ProviderLocality;
  readonly identityValidated: boolean;
  readonly supportedReasoning: readonly ReasoningRequirement[];
  readonly quotaState: ProviderQuotaState;
  readonly retryAt?: string;
  readonly status: ProviderCapabilityStatus;
  readonly discoveredAt: string;
  readonly expiresAt: string;
}

export const providerCapabilityStatuses = ['available', 'stale', 'unavailable'] as const;
export type ProviderCapabilityStatus = (typeof providerCapabilityStatuses)[number];

export type DiscoveredProviderCapability = ProviderCapability;

export interface ProviderCapabilityDiscovery {
  readonly sourceId: string;
  discover(signal: AbortSignal): Promise<unknown>;
}

export interface ProviderCapabilityDiscoveryRequest {
  readonly sourceId: string;
  readonly configured: RouteIdentity;
  readonly locality: ProviderLocality;
}

export interface ExecutionRoutingPolicy {
  readonly cloudRoutes: Readonly<Record<ReasoningRequirement, readonly RouteIdentity[]>>;
  readonly localRoutes: readonly RouteIdentity[];
  readonly localFallbackEnabled: boolean;
  readonly localFallbackAvailable: boolean;
}

export type RoutingDecision =
  | {
      readonly status: 'routed';
      readonly route: ProviderCapability;
      readonly reason: string;
    }
  | {
      readonly status: TaskWaitingState;
      readonly retryAt?: string;
      readonly reason: string;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: string;
    };

// Production remains disabled until a real installed model passes the separate compatibility gate.
export const localFallbackAvailable = false;

export function routeExecution(
  classification: Pick<TaskClassification, 'reasoning' | 'execution'>,
  policy: ExecutionRoutingPolicy,
  capabilities: readonly ProviderCapability[],
  now: string = new Date().toISOString(),
): RoutingDecision {
  if (!validTimestamp(now)) {
    return {
      status: 'unavailable',
      reason: 'Provider capability freshness could not be verified.',
    };
  }
  const cloud = candidates(
    policy.cloudRoutes[classification.reasoning],
    'cloud',
    classification.reasoning,
    capabilities,
    now,
  );
  const availableCloud = cloud.find(isAvailable);
  if (availableCloud !== undefined) {
    return {
      status: 'routed',
      route: availableCloud,
      reason: `Policy selected the validated cloud ${classification.reasoning.toUpperCase()} route.`,
    };
  }

  if (mayUseLocal(classification, policy)) {
    const local = candidates(policy.localRoutes, 'local', 'low', capabilities, now);
    const availableLocal = local.find(isAvailable);
    if (availableLocal !== undefined) {
      return {
        status: 'routed',
        route: availableLocal,
        reason: 'Validated local fallback selected for an explicitly local-safe LOW task.',
      };
    }
  }

  const quotaWait = cloud.find(
    (candidate) => candidate.quotaState === 'waiting_for_provider_quota',
  );
  if (quotaWait !== undefined) {
    return {
      status: 'waiting_for_provider_quota',
      ...(validTimestamp(quotaWait.retryAt) ? { retryAt: quotaWait.retryAt } : {}),
      reason: 'Required validated cloud capacity is waiting for provider quota.',
    };
  }

  return {
    status: 'unavailable',
    reason:
      classification.execution === 'cloud_required'
        ? 'No validated policy-approved cloud route satisfies the task requirement.'
        : 'No validated policy-approved route is currently available.',
  };
}

export function validateDiscoveredProviderCapability(
  value: unknown,
  request: ProviderCapabilityDiscoveryRequest,
  discoveredAt: string,
  maximumAgeMs: number,
): DiscoveredProviderCapability {
  const record = asRecord(value);
  if (record === undefined) throw new Error('Provider capability response is invalid.');
  validateIdentity(request.configured);
  if (request.sourceId.length < 1 || request.sourceId.length > 128) {
    throw new Error('Provider capability source is invalid.');
  }
  const discoveredAtMs = Date.parse(discoveredAt);
  if (!Number.isFinite(discoveredAtMs) || maximumAgeMs < 1 || maximumAgeMs > 86_400_000) {
    throw new Error('Provider capability freshness policy is invalid.');
  }

  const observed = parseIdentity(record['identity']);
  if (!sameIdentity(observed, request.configured)) {
    throw new Error('Observed provider/model identity does not match configuration.');
  }
  const supportedReasoning = parseReasoning(record['supportedReasoning']);
  if (supportedReasoning.length === 0) {
    throw new Error('Provider capability response has no supported reasoning classes.');
  }
  const quotaState = parseQuotaState(record['quotaState']);
  const retryAt = record['retryAt'];
  if (retryAt !== undefined && !validTimestampValue(retryAt)) {
    throw new Error('Provider capability retry timestamp is invalid.');
  }

  return {
    configured: request.configured,
    observed,
    locality: request.locality,
    identityValidated: true,
    supportedReasoning,
    quotaState,
    ...(typeof retryAt === 'string' ? { retryAt } : {}),
    status: 'available',
    discoveredAt: new Date(discoveredAtMs).toISOString(),
    expiresAt: new Date(discoveredAtMs + maximumAgeMs).toISOString(),
  };
}

export function routingCapabilities(
  capabilities: readonly DiscoveredProviderCapability[],
  now: string,
): ProviderCapability[] {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error('Routing capability time is invalid.');
  return capabilities.filter(
    (capability) =>
      capability.status === 'available' &&
      capability.identityValidated &&
      sameIdentity(capability.configured, capability.observed) &&
      validTimestamp(capability.discoveredAt) &&
      validTimestamp(capability.expiresAt) &&
      Date.parse(capability.discoveredAt) <= nowMs &&
      Date.parse(capability.expiresAt) > nowMs,
  );
}

function candidates(
  approved: readonly RouteIdentity[],
  locality: ProviderLocality,
  reasoning: ReasoningRequirement,
  capabilities: readonly ProviderCapability[],
  now: string,
): ProviderCapability[] {
  const nowMs = Date.parse(now);
  return approved.flatMap((identity) => {
    const capability = capabilities.find(
      (candidate) =>
        sameIdentity(candidate.configured, identity) &&
        sameIdentity(candidate.observed, identity) &&
        candidate.identityValidated &&
        candidate.locality === locality &&
        candidate.supportedReasoning.includes(reasoning) &&
        candidate.status === 'available' &&
        validTimestamp(candidate.discoveredAt) &&
        validTimestamp(candidate.expiresAt) &&
        Date.parse(candidate.discoveredAt) <= nowMs &&
        Date.parse(candidate.expiresAt) > nowMs,
    );
    return capability === undefined ? [] : [capability];
  });
}

function mayUseLocal(
  classification: Pick<TaskClassification, 'reasoning' | 'execution'>,
  policy: ExecutionRoutingPolicy,
): boolean {
  return (
    classification.execution === 'local_safe' &&
    classification.reasoning === 'low' &&
    policy.localFallbackEnabled &&
    policy.localFallbackAvailable
  );
}

function isAvailable(capability: ProviderCapability): boolean {
  return capability.quotaState === 'available' || capability.quotaState === 'limited';
}

function sameIdentity(left: RouteIdentity, right: RouteIdentity): boolean {
  return (
    validIdentityPart(left.providerId) &&
    validIdentityPart(left.modelId) &&
    left.providerId === right.providerId &&
    left.modelId === right.modelId
  );
}

function validIdentityPart(value: string): boolean {
  return value.length >= 1 && value.length <= 200 && /^[a-zA-Z0-9._:/-]+$/u.test(value);
}

function validateIdentity(identity: RouteIdentity): void {
  if (!validIdentityPart(identity.providerId) || !validIdentityPart(identity.modelId)) {
    throw new Error('Configured provider/model identity is invalid.');
  }
}

function parseIdentity(value: unknown): RouteIdentity {
  const identity = asRecord(value);
  const providerId = identity?.['providerId'];
  const modelId = identity?.['modelId'];
  if (typeof providerId !== 'string' || typeof modelId !== 'string') {
    throw new Error('Observed provider/model identity is missing.');
  }
  const parsed = { providerId, modelId };
  validateIdentity(parsed);
  return parsed;
}

function parseReasoning(value: unknown): ReasoningRequirement[] {
  if (!Array.isArray(value) || value.length > 3) {
    throw new Error('Provider reasoning capabilities are invalid.');
  }
  const parsed: ReasoningRequirement[] = [];
  for (const itemValue of value as unknown[]) {
    if (itemValue !== 'high' && itemValue !== 'medium' && itemValue !== 'low') {
      throw new Error('Provider reasoning capability is unknown.');
    }
    const item: ReasoningRequirement = itemValue;
    if (parsed.includes(item)) throw new Error('Provider reasoning capability is duplicated.');
    parsed.push(item);
  }
  return parsed;
}

function parseQuotaState(value: unknown): ProviderQuotaState {
  if (typeof value !== 'string' || !(providerQuotaStates as readonly string[]).includes(value)) {
    throw new Error('Provider quota state is invalid.');
  }
  return value as ProviderQuotaState;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function validTimestamp(value: string | undefined): value is string {
  return value !== undefined && value.length <= 35 && Number.isFinite(Date.parse(value));
}

function validTimestampValue(value: unknown): value is string {
  return typeof value === 'string' && validTimestamp(value);
}

export function classificationRequiresCloud(execution: ExecutionClassification): boolean {
  return execution === 'cloud_required';
}
