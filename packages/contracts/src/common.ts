import { Type, type Static } from '@sinclair/typebox';

export const EntityIdSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9_-]+$',
});
export type EntityId = Static<typeof EntityIdSchema>;

export const CorrelationIdSchema = Type.String({
  minLength: 16,
  maxLength: 128,
  pattern: '^[A-Za-z0-9_-]+$',
});
export type CorrelationId = Static<typeof CorrelationIdSchema>;

export const IsoTimestampSchema = Type.String({
  minLength: 20,
  maxLength: 35,
  format: 'date-time',
});
export type IsoTimestamp = Static<typeof IsoTimestampSchema>;

export const CapabilitySupportSchema = Type.Union([
  Type.Object({ level: Type.Literal('supported') }, { additionalProperties: false }),
  Type.Object(
    {
      level: Type.Literal('experimental'),
      reason: Type.String({ minLength: 1, maxLength: 512 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      level: Type.Literal('unsupported'),
      reason: Type.String({ minLength: 1, maxLength: 512 }),
    },
    { additionalProperties: false },
  ),
]);
export type CapabilitySupport = Static<typeof CapabilitySupportSchema>;
