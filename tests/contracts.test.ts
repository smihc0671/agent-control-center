import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';

import {
  CapabilitySupportSchema,
  ContractValidationError,
  ErrorEnvelopeSchema,
  createErrorEnvelope,
  parseContract,
} from '../packages/contracts/src/index.js';

describe('runtime contracts', () => {
  it('accepts an explicit supported capability', () => {
    expect(parseContract(CapabilitySupportSchema, { level: 'supported' })).toEqual({
      level: 'supported',
    });
  });

  it.each([{}, { level: 'unknown' }, { level: 'unsupported' }, { level: true }])(
    'rejects unknown or incomplete capability values',
    (value) => {
      expect(() => parseContract(CapabilitySupportSchema, value)).toThrow(ContractValidationError);
    },
  );

  it('rejects extra fields at network boundaries', () => {
    const schema = Type.Object(
      { name: Type.String({ maxLength: 20 }) },
      { additionalProperties: false },
    );
    expect(() => parseContract(schema, { name: 'safe', command: 'untrusted' })).toThrow(
      ContractValidationError,
    );
  });

  it('creates a stable validated error envelope', () => {
    const envelope = createErrorEnvelope(
      'invalid_request',
      'Request validation failed.',
      'correlation_1234',
      { field: 'name' },
    );
    expect(parseContract(ErrorEnvelopeSchema, envelope)).toEqual(envelope);
  });

  it('limits validation issue disclosure', () => {
    const schema = Type.Array(Type.Number(), { minItems: 20 });
    try {
      parseContract(schema, ['not-a-number']);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ContractValidationError);
      expect((error as ContractValidationError).issues.length).toBeLessThanOrEqual(10);
    }
  });
});
