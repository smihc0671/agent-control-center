import type { CapabilitySupport } from '@agent-control-center/contracts';

export interface AgentCapabilities {
  readonly prompt: CapabilitySupport;
  readonly liveEvents: CapabilitySupport;
  readonly approvals: CapabilitySupport;
  readonly approveAlways: CapabilitySupport;
  readonly pause: CapabilitySupport;
  readonly resume: CapabilitySupport;
  readonly modelInfo: CapabilitySupport;
  readonly tokenUsage: CapabilitySupport;
  readonly gracefulAbort: CapabilitySupport;
}

export interface UnsupportedCapability {
  readonly status: 'unsupported';
  readonly capability: keyof AgentCapabilities;
  readonly reason: string;
}

export interface AgentDetection {
  readonly available: boolean;
  readonly version?: string;
  readonly reason?: string;
}

export interface OperationContext {
  readonly operationId: string;
  readonly idempotencyKey: string;
}

export interface AgentRuntimeHandle {
  readonly runtimeId: string;
}

export interface AgentHandle {
  readonly sessionId: string;
  readonly runtimeId: string;
}

export interface AgentAdapter {
  readonly type: string;
  detect(signal: AbortSignal): Promise<AgentDetection>;
  getCapabilities(): Promise<AgentCapabilities>;
  startRuntime(
    input: Readonly<Record<string, unknown>>,
    operation: OperationContext,
    signal: AbortSignal,
  ): Promise<AgentRuntimeHandle>;
  createSession(
    runtime: AgentRuntimeHandle,
    input: Readonly<Record<string, unknown>>,
    operation: OperationContext,
    signal: AbortSignal,
  ): Promise<AgentHandle>;
  sendPrompt(
    handle: AgentHandle,
    prompt: string,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>> | UnsupportedCapability>;
  getStatus(handle: AgentHandle, signal: AbortSignal): Promise<Readonly<Record<string, unknown>>>;
  subscribeEvents(
    handle: AgentHandle,
    cursor: string | undefined,
    signal: AbortSignal,
  ): AsyncIterable<Readonly<Record<string, unknown>>>;
  listApprovals(
    handle: AgentHandle,
    signal: AbortSignal,
  ): Promise<readonly Readonly<Record<string, unknown>>[] | UnsupportedCapability>;
  respondToApproval(
    handle: AgentHandle,
    approvalId: string,
    decision: 'once' | 'reject',
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>> | UnsupportedCapability>;
  stopSession(
    handle: AgentHandle,
    mode: 'graceful' | 'force',
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>>;
  dispose(): Promise<void>;
}

export function unsupportedCapability(
  capability: keyof AgentCapabilities,
  reason: string,
): UnsupportedCapability {
  return { status: 'unsupported', capability, reason };
}
