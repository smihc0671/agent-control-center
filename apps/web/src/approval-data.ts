import type { PendingApproval } from './types.js';

export function approvalList(value: unknown, sessionId: string): { approvals: PendingApproval[] } {
  const envelope = record(value);
  if (!Array.isArray(envelope?.['approvals']) || envelope['approvals'].length > 1_000) {
    throw new Error('Approval state is invalid. Refresh before deciding.');
  }
  const ids = new Set<string>();
  const approvals = envelope['approvals'].map((value: unknown): PendingApproval => {
    const a = record(value);
    if (
      a === undefined ||
      !text(a['id'], 128) ||
      !/^[A-Za-z0-9_-]+$/u.test(a['id']) ||
      ids.has(a['id']) ||
      a['sessionId'] !== sessionId ||
      !text(a['action'], 256) ||
      !Array.isArray(a['resources']) ||
      a['resources'].length < 1 ||
      a['resources'].length > 100 ||
      !a['resources'].every((r: unknown) => text(r, 512)) ||
      !oneOf(a['risk'], ['low', 'elevated', 'high']) ||
      !oneOf(a['policyEffect'], ['allow', 'ask', 'deny']) ||
      !oneOf(a['state'], ['pending', 'approved', 'denied', 'expired']) ||
      !oneOf(a['nativeDelivery'], ['pending', 'confirmed', 'unknown', 'reconciled']) ||
      !timestamp(a['createdAt']) ||
      !timestamp(a['expiresAt']) ||
      typeof a['version'] !== 'number' ||
      !Number.isSafeInteger(a['version']) ||
      a['version'] < 1
    ) {
      throw new Error('Approval state is invalid. Refresh before deciding.');
    }
    ids.add(a['id']);
    return {
      id: a['id'],
      sessionId,
      action: a['action'],
      resources: a['resources'],
      risk: a['risk'],
      policyEffect: a['policyEffect'],
      state: a['state'],
      nativeDelivery: a['nativeDelivery'],
      createdAt: a['createdAt'],
      expiresAt: a['expiresAt'],
      version: a['version'],
    };
  });
  return { approvals };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function text(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
  );
}
function timestamp(value: unknown): value is string {
  return text(value, 64) && Number.isFinite(Date.parse(value));
}
function oneOf<const T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === 'string' && (options as readonly string[]).includes(value);
}
