export const sessionStates = [
  'starting',
  'running',
  'waiting',
  'waiting_for_approval',
  'paused',
  'stopped',
  'failed',
  'completed',
] as const;
export type SessionState = (typeof sessionStates)[number];

export type SessionControlStatus = 'normal' | 'reconciling' | 'stop_failed' | 'attention_required';

const transitions: Readonly<Record<SessionState, ReadonlySet<SessionState>>> = {
  starting: new Set(['running', 'stopped', 'failed']),
  running: new Set(['waiting', 'waiting_for_approval', 'paused', 'stopped', 'failed', 'completed']),
  waiting: new Set(['running', 'waiting_for_approval', 'paused', 'stopped', 'failed', 'completed']),
  waiting_for_approval: new Set(['running', 'waiting', 'stopped', 'failed']),
  paused: new Set(['running', 'waiting', 'stopped', 'failed']),
  stopped: new Set(),
  failed: new Set(),
  completed: new Set(),
};

export function canTransitionSession(from: SessionState, to: SessionState): boolean {
  return transitions[from].has(to);
}

export interface ProcessIdentity {
  readonly pid: number;
  readonly startTime: string;
  readonly executablePath: string;
  readonly runtimeNonce: string;
}

export type PromptState = 'queued' | 'sent' | 'accepted' | 'completed' | 'failed' | 'unknown';
export type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired';

export interface PromptLifecycle {
  readonly state: PromptState;
  readonly queuedAt: string;
  readonly sentAt?: string;
  readonly acceptedAt?: string;
  readonly completedAt?: string;
}

export interface Approval {
  readonly id: string;
  readonly sessionId: string;
  readonly state: ApprovalState;
  readonly expiresAt?: string;
  readonly action: string;
  readonly resources: readonly string[];
}
