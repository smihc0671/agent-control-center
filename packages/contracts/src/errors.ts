import { Type, type Static } from '@sinclair/typebox';

export const ErrorCodeSchema = Type.Union([
  Type.Literal('invalid_request'),
  Type.Literal('unauthenticated'),
  Type.Literal('forbidden'),
  Type.Literal('not_found'),
  Type.Literal('conflict'),
  Type.Literal('rate_limited'),
  Type.Literal('unsupported_capability'),
  Type.Literal('unsafe_path'),
  Type.Literal('service_unavailable'),
  Type.Literal('internal_error'),
]);

export type ErrorCode = Static<typeof ErrorCodeSchema>;

export const ErrorEnvelopeSchema = Type.Object(
  {
    error: Type.Object(
      {
        code: ErrorCodeSchema,
        message: Type.String({ minLength: 1, maxLength: 512 }),
        correlationId: Type.String({ minLength: 16, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }),
        details: Type.Optional(
          Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Unknown(), {
            maxProperties: 20,
          }),
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type ErrorEnvelope = Static<typeof ErrorEnvelopeSchema>;

export function createErrorEnvelope(
  code: ErrorCode,
  message: string,
  correlationId: string,
  details?: Readonly<Record<string, unknown>>,
): ErrorEnvelope {
  return details === undefined
    ? { error: { code, message, correlationId } }
    : { error: { code, message, correlationId, details: { ...details } } };
}
