import { sanitizeLogFields } from '../logging/redaction.js';
import type { NormalizedEventInput } from './event-repository.js';

export function createSidecarOutputEvent(input: {
  readonly sessionId: string;
  readonly stream: 'stdout' | 'stderr';
  readonly text: string;
  readonly ingestedAt: string;
}): NormalizedEventInput {
  return {
    sessionId: input.sessionId,
    type: `sidecar.${input.stream}`,
    level: input.stream === 'stderr' ? 'warn' : 'debug',
    sensitivity: 'sensitive',
    retentionClass: 'verbose_output',
    ingestedAt: input.ingestedAt,
    sourceTimeProvenance: 'absent',
    payload: sanitizeLogFields(
      { output: input.text },
      { maxDepth: 2, maxFields: 5, maxFieldBytes: 8192 },
    ),
  };
}

export function createGapEvent(
  sessionId: string,
  droppedCount: number,
  ingestedAt: string,
): NormalizedEventInput {
  return {
    sessionId,
    type: 'activity.gap',
    level: 'warn',
    sensitivity: 'operational',
    retentionClass: 'lifecycle',
    ingestedAt,
    sourceTimeProvenance: 'absent',
    payload: { droppedCount, reason: 'bounded_queue_pressure' },
  };
}
