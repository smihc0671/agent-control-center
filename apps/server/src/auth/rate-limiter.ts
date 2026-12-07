import { createHash } from 'node:crypto';

import type { AuditRepository } from '../audit/audit-repository.js';

export type RateLimitClass = 'login' | 'mutation' | 'emergency';

export interface RateLimitPolicy {
  readonly maximumAttempts: number;
  readonly windowMs: number;
}

export interface RateLimitInput {
  readonly classification: RateLimitClass;
  readonly key: string;
  readonly correlationId: string;
  readonly targetType: string;
  readonly targetId?: string;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
  readonly remaining: number;
}

export class AuditedRateLimiter {
  readonly #audit: AuditRepository;
  readonly #policies: Readonly<Record<RateLimitClass, RateLimitPolicy>>;
  readonly #attempts = new Map<string, number[]>();
  readonly #now: () => number;

  constructor(
    audit: AuditRepository,
    policies: Readonly<Record<RateLimitClass, RateLimitPolicy>>,
    now: () => number = Date.now,
  ) {
    this.#audit = audit;
    this.#policies = policies;
    this.#now = now;
  }

  check(input: RateLimitInput): RateLimitDecision {
    const policy = this.#policies[input.classification];
    const now = this.#now();
    const bucketKey = `${input.classification}:${hashKey(input.key)}`;
    const attempts = (this.#attempts.get(bucketKey) ?? []).filter(
      (timestamp) => timestamp > now - policy.windowMs,
    );

    if (attempts.length >= policy.maximumAttempts) {
      const oldestAttempt = attempts[0];
      if (oldestAttempt === undefined) throw new Error('Rate-limit bucket is unexpectedly empty.');
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldestAttempt + policy.windowMs - now) / 1000),
      );
      this.#attempts.set(bucketKey, attempts);
      this.#audit.append({
        occurredAt: new Date(now).toISOString(),
        operation: `${input.classification}.rate_limited`,
        targetType: input.targetType,
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        outcome: 'denied',
        correlationId: input.correlationId,
        details: { keyHash: hashKey(input.key), retryAfterSeconds },
      });
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }

    attempts.push(now);
    this.#attempts.set(bucketKey, attempts);
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: policy.maximumAttempts - attempts.length,
    };
  }
}

export const defaultRateLimitPolicies: Readonly<Record<RateLimitClass, RateLimitPolicy>> = {
  login: { maximumAttempts: 5, windowMs: 15 * 60_000 },
  mutation: { maximumAttempts: 60, windowMs: 60_000 },
  emergency: { maximumAttempts: 120, windowMs: 60_000 },
};

function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
}
