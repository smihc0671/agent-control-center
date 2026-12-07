import { Type, type Static } from '@sinclair/typebox';

const PolicyTokenSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9._:-]+$',
});

export const PolicyEffectSchema = Type.Union([
  Type.Literal('allow'),
  Type.Literal('ask'),
  Type.Literal('deny'),
]);
export type PolicyEffect = Static<typeof PolicyEffectSchema>;

export const PolicyRiskSchema = Type.Union([
  Type.Literal('low'),
  Type.Literal('elevated'),
  Type.Literal('high'),
]);
export type PolicyRisk = Static<typeof PolicyRiskSchema>;

export const PolicyMatcherSchema = Type.Union([
  Type.Object({ kind: Type.Literal('all') }, { additionalProperties: false }),
  Type.Object(
    { kind: Type.Literal('exact'), value: PolicyTokenSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal('prefix'), value: PolicyTokenSchema },
    { additionalProperties: false },
  ),
]);
export type PolicyMatcher = Static<typeof PolicyMatcherSchema>;

export const PolicyRuleSchema = Type.Object(
  {
    id: PolicyTokenSchema,
    action: PolicyMatcherSchema,
    resource: PolicyMatcherSchema,
    effect: PolicyEffectSchema,
    risk: PolicyRiskSchema,
    reason: Type.String({ minLength: 1, maxLength: 512 }),
  },
  { additionalProperties: false },
);
export type PolicyRule = Static<typeof PolicyRuleSchema>;

export const PolicyDocumentSchema = Type.Object(
  {
    version: Type.Literal(1),
    rules: Type.Array(PolicyRuleSchema, { minItems: 1, maxItems: 1_000 }),
  },
  { additionalProperties: false },
);
export type PolicyDocument = Static<typeof PolicyDocumentSchema>;

export const policyDecisionPrecedence = [
  'central_deny',
  'workspace_failure',
  'configured_deny',
  'ask',
  'low_risk_allow',
  'deny_unknown',
] as const;
export type PolicyDecisionClass = (typeof policyDecisionPrecedence)[number];
