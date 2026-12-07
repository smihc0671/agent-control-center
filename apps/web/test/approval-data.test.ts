import { describe, expect, it } from 'vitest';
import { approvalList } from '../src/approval-data.js';
const approval = {
  id: 'approval_1',
  sessionId: 'session_1',
  action: 'read',
  resources: ['file.ts'],
  risk: 'elevated',
  policyEffect: 'ask',
  state: 'pending',
  nativeDelivery: 'pending',
  createdAt: '2026-11-05T00:00:00Z',
  expiresAt: '2026-11-05T00:05:00Z',
  version: 1,
};
describe('untrusted approval response validation', () => {
  it('keeps only bounded product fields', () => {
    expect(
      approvalList({ approvals: [{ ...approval, nativeId: 'private_handle' }] }, 'session_1'),
    ).toEqual({ approvals: [approval] });
  });
  it.each([
    {},
    { sessionId: 'wrong' },
    { resources: [] },
    { resources: ['x'.repeat(513)] },
    { policyEffect: 'unknown' },
    { nativeDelivery: 'bad' },
    { expiresAt: 'bad' },
    { version: 0 },
    { action: '\0' },
  ])('fails closed for malformed metadata %j', (change) => {
    const value = Object.keys(change).length === 0 ? {} : { ...approval, ...change };
    expect(() => approvalList({ approvals: [value] }, 'session_1')).toThrow(
      'Approval state is invalid',
    );
  });
  it('rejects duplicates, oversized lists and non-envelope payloads', () => {
    for (const value of [
      null,
      [],
      { approvals: [approval, approval] },
      { approvals: Array.from({ length: 1_001 }, () => approval) },
    ])
      expect(() => approvalList(value, 'session_1')).toThrow();
  });
});
