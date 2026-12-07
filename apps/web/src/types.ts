export type SessionState =
  | 'starting'
  | 'running'
  | 'waiting'
  | 'waiting_for_approval'
  | 'paused'
  | 'stopped'
  | 'failed'
  | 'completed';

export interface Project {
  readonly id: string;
  readonly displayName: string;
  readonly path: string;
  readonly enabledAdapters: readonly string[];
  readonly version: number;
}

export interface CurrentUser {
  readonly id: string;
  readonly username: string;
  readonly role: 'OWNER' | 'COLLABORATOR';
}

export interface ManagedUser extends CurrentUser {
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly allowedProjectIds: readonly string[];
}

export interface Session {
  readonly id: string;
  readonly projectId: string;
  readonly adapterType: string;
  readonly modelId?: string;
  readonly configuredNativeModel?: string;
  readonly startedBy?: string;
  readonly state: SessionState;
  readonly controlStatus: string;
  readonly retryCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export type ManualModelChoice = 'auto' | 'simple' | 'balanced' | 'strong';

export interface ActivityEvent {
  readonly globalSequence: number;
  readonly sessionId: string;
  readonly type: string;
  readonly level: string;
  readonly ingestedAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface PromptReceipt {
  readonly id: string;
  readonly state: 'sending' | 'accepted' | 'unknown';
  readonly sentAt?: string;
  readonly acceptedAt?: string;
  readonly message?: string;
  readonly text?: string;
  readonly idempotencyKey?: string;
}

export interface PromptOutcome {
  readonly id: string;
  readonly state: 'prepared' | 'accepted' | 'running' | 'completed' | 'failed' | 'unknown';
  readonly errorCode?: 'native_session_error' | 'prompt_delivery_failed';
  readonly createdAt: string;
  readonly acceptedAt?: string;
  readonly completedAt?: string;
  readonly failedAt?: string;
}

export interface SessionMessage {
  readonly id: string;
  readonly role: string;
  readonly text?: string;
  readonly sourceAt?: string;
  readonly errorType?: string;
}

export interface PendingApproval {
  readonly id: string;
  readonly sessionId: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly risk: string;
  readonly policyEffect: 'allow' | 'ask' | 'deny';
  readonly state: string;
  readonly nativeDelivery: 'pending' | 'confirmed' | 'unknown' | 'reconciled';
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly version: number;
}

export interface ManualSessionView {
  readonly session: Session;
  readonly messages: readonly SessionMessage[];
  readonly latestPrompt?: PromptOutcome;
}

export interface ExecutionGateState {
  readonly emergencyStopAvailable?: boolean;
  readonly status: 'locked' | 'unlocked';
  readonly generation: number;
  readonly reason?: string;
}

export interface MetricsSnapshot {
  readonly sampledAt?: string;
  readonly stale: boolean;
  readonly host: {
    readonly cpuPercent?: number;
    readonly ramPercent?: number;
    readonly diskFreeBytes?: number;
  };
  readonly ownedProcesses: {
    readonly cpuPercent?: number;
    readonly memoryBytes?: number;
    readonly processCount?: number;
  };
  readonly pressure: {
    readonly allowed: boolean;
    readonly level: 'normal' | 'warning' | 'critical' | 'unavailable' | 'cold_start';
    readonly reasons: readonly string[];
  };
}

export interface GitSummary {
  readonly state: 'available' | 'unavailable' | 'error';
  readonly branch?: string;
  readonly changedCount?: number;
  readonly latestCommit?: {
    readonly hash: string;
    readonly subject: string;
    readonly committedAt: string;
  };
  readonly message?: string;
}

export interface OmniRouteSummary {
  readonly availability: 'available' | 'stale' | 'unavailable';
  readonly unavailableReason?: 'management_credential_unavailable' | 'telemetry_request_failed';
  readonly healthy: boolean;
  readonly scope: 'host_day_aggregate';
  readonly configuredRoute?: {
    readonly provider: 'omniroute';
    readonly model: string;
  };
  readonly sampledAt: string;
  readonly sourceAt?: string;
  readonly observedProvider?: string;
  readonly observedModel?: string;
  readonly requestCount?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
  readonly latencyMs?: number;
  readonly status?: string;
  readonly errorCount?: number;
  readonly estimatedCost?: number;
  readonly costLabel?: 'upstream_estimate';
  readonly activeRuntime: ActiveAiRuntime;
}

export interface ActiveAiRuntime {
  readonly scope: 'most_recent_host_request';
  readonly status: 'available' | 'stale' | 'waiting' | 'unknown' | 'unavailable';
  readonly provider?: string;
  readonly providerLabel?: string;
  readonly model?: string;
  readonly modelLabel?: string;
  readonly kind?: 'cloud' | 'local';
  readonly updatedAt: string;
}

export interface ApiErrorBody {
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly fields?: Readonly<Record<string, string>>;
  };
}
