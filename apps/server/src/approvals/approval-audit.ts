import type { PolicyDecision } from '@agent-control-center/core';

import type { AuditRepository } from '../audit/audit-repository.js';
import type { ApprovalDecisionRequest, ValidDecisionInput } from './approval-decision-model.js';

export function appendApprovalAudit(
  audit: AuditRepository,
  occurredAt: string,
  request: ApprovalDecisionRequest,
  outcome: string,
  input?: ValidDecisionInput,
  policy?: PolicyDecision,
): void {
  audit.append({
    occurredAt,
    actorId: request.actorId ?? 'owner',
    authSessionId: request.authSessionId,
    operation: 'approval.decision',
    targetType: 'approval',
    ...(input === undefined ? {} : { targetId: input.approvalId }),
    outcome,
    correlationId: request.correlationId,
    details: {
      ...(input === undefined
        ? {}
        : {
            projectId: input.projectId,
            sessionId: input.sessionId,
            decision: input.decision,
          }),
      ...(policy === undefined
        ? {}
        : { policyClass: policy.class, policyRuleId: policy.ruleId ?? null }),
    },
  });
}
