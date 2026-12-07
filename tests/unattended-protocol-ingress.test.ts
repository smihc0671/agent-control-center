import { describe, expect, it, vi } from 'vitest';

import { UnattendedProtocolIngress } from '../apps/server/src/supervisor/unattended-protocol-ingress.js';
import type { UnattendedProtocolIngressError } from '../apps/server/src/supervisor/unattended-protocol-ingress.js';

const credential = 'protocol_credential_12345678901234567890';
const request = {
  authorization: `Bearer ${credential}`,
  workerSessionId: 'worker_session_123456',
  nativeSessionId: 'native_session_123456',
  sequence: 1,
  message: {
    protocol: 1,
    type: 'completed',
    taskId: 'task_1234',
    summary: 'Completed.',
    verifiedTests: ['focused test'],
  },
} as const;

describe('unattended structured protocol ingress', () => {
  it('accepts one authenticated bounded structured request without retaining the credential', () => {
    const ingest = vi.fn();
    const ingress = new UnattendedProtocolIngress(credential, ingest);

    ingress.receive(request);

    expect(ingest).toHaveBeenCalledWith({
      workerSessionId: request.workerSessionId,
      nativeSessionId: request.nativeSessionId,
      sequence: 1,
      message: request.message,
    });
    expect(JSON.stringify(ingress)).not.toContain(credential);
  });

  it('rejects missing, malformed, and wrong credentials before ingestion', () => {
    const ingest = vi.fn();
    const ingress = new UnattendedProtocolIngress(credential, ingest);
    for (const authorization of [
      undefined,
      'Basic invalid',
      'Bearer wrong_credential_123456789012345678',
    ]) {
      const candidate =
        authorization === undefined
          ? {
              workerSessionId: request.workerSessionId,
              nativeSessionId: request.nativeSessionId,
              sequence: request.sequence,
              message: request.message,
            }
          : { ...request, authorization };
      expect(() => {
        ingress.receive(candidate);
      }).toThrow(
        expect.objectContaining<Partial<UnattendedProtocolIngressError>>({ code: 'unauthorized' }),
      );
    }
    expect(ingest).not.toHaveBeenCalled();
  });

  it('rejects invalid identities, sequences, and oversized payloads', () => {
    const ingest = vi.fn();
    const ingress = new UnattendedProtocolIngress(credential, ingest);
    for (const candidate of [
      { ...request, nativeSessionId: '../other' },
      { ...request, sequence: 0 },
      { ...request, message: { value: 'x'.repeat(262_144) } },
    ]) {
      expect(() => {
        ingress.receive(candidate);
      }).toThrow(
        expect.objectContaining<Partial<UnattendedProtocolIngressError>>({
          code: 'invalid_request',
        }),
      );
    }
    expect(ingest).not.toHaveBeenCalled();
  });
});
