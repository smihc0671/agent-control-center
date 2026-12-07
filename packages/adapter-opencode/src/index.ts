import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import type { AgentCapabilities, AgentDetection } from '@agent-control-center/core';

export { abortOpenCodeSession } from './abort.js';
export {
  listOpenCodePendingPermissions,
  OpenCodeApprovalReplyError,
  replyToOpenCodePermission,
} from './approval.js';
export { type OpenCodeEndpoint, waitForOpenCodeHealth } from './health.js';
export { connectOpenCodeEventStream, type OpenCodeEventConnection } from './event-connection.js';
export {
  mapOpenCodeEvent,
  type OpenCodeMappedEvent,
  type OpenCodeMappedState,
  type OpenCodeTestBuildOperation,
  type OpenCodeTestBuildState,
  type OpenCodeToolStatus,
  parseOpenCodeEventStream,
} from './events.js';
export { OpenCodePromptError, type OpenCodePromptReceipt, sendOpenCodePrompt } from './prompt.js';
export { type OpenCodePendingPermission, translateOpenCodePermission } from './permissions.js';
export {
  reconcileOpenCodeSession,
  type OpenCodeReconciledApproval,
  type OpenCodeReconciledMessage,
  type OpenCodeReconciliationSnapshot,
} from './reconciliation.js';
export {
  createOpenCodeSession,
  type OpenCodeModelIdentity,
  type OpenCodeNativeSession,
  type OpenCodePermissionRule,
  OpenCodeSessionCreateError,
} from './session.js';

const executeFile = promisify(execFile);
export const supportedOpenCodeVersion = '1.18.31';
export const supportedManualOpenCodeVersion = '1.18.35';

export interface OpenCodeCompatibilityReport extends AgentDetection {
  readonly compatible: boolean;
  readonly executablePath: string;
  readonly capabilities: AgentCapabilities;
}

export type OpenCodeVersionProbe = (executablePath: string, signal: AbortSignal) => Promise<string>;
export type OpenCodeVersionEvidence = OpenCodeCompatibilityReport;

const unavailableCapabilities: AgentCapabilities = capabilities('unsupported');
const supportedCapabilities: AgentCapabilities = {
  prompt: { level: 'supported' },
  liveEvents: { level: 'supported' },
  approvals: { level: 'supported' },
  approveAlways: { level: 'unsupported', reason: 'Excluded by MVP approval policy.' },
  pause: { level: 'unsupported', reason: 'No validated native pause semantic.' },
  resume: { level: 'unsupported', reason: 'No validated native resume semantic.' },
  modelInfo: { level: 'supported' },
  tokenUsage: {
    level: 'unsupported',
    reason: 'Pinned OpenCode telemetry does not expose validated context occupancy.',
  },
  gracefulAbort: { level: 'supported' },
};

export async function detectOpenCode(
  executablePath: string,
  signal: AbortSignal,
  probe: OpenCodeVersionProbe = probeVersion,
): Promise<OpenCodeCompatibilityReport> {
  return detectOpenCodeVersion(executablePath, supportedOpenCodeVersion, signal, probe);
}

export async function detectManualOpenCode(
  executablePath: string,
  signal: AbortSignal,
  probe: OpenCodeVersionProbe = probeVersion,
): Promise<OpenCodeCompatibilityReport> {
  return detectOpenCodeVersion(executablePath, supportedManualOpenCodeVersion, signal, probe);
}

async function detectOpenCodeVersion(
  executablePath: string,
  expectedVersion: string,
  signal: AbortSignal,
  probe: OpenCodeVersionProbe,
): Promise<OpenCodeCompatibilityReport> {
  validateExecutablePath(executablePath);
  if (signal.aborted) return unavailable(executablePath, 'Detection was cancelled.');

  let stdout: string;
  try {
    stdout = await probe(executablePath, signal);
  } catch (error) {
    return unavailable(
      executablePath,
      isAbortError(error)
        ? 'Detection was cancelled.'
        : 'Configured OpenCode executable could not be verified.',
    );
  }

  const version = parseVersion(stdout);
  if (version === undefined) {
    return unavailable(executablePath, 'OpenCode returned an invalid version response.');
  }
  if (version !== expectedVersion) {
    return {
      available: true,
      compatible: false,
      executablePath,
      version,
      reason: `OpenCode ${version} is unsupported; expected ${expectedVersion}.`,
      capabilities: unavailableCapabilities,
    };
  }
  return {
    available: true,
    compatible: true,
    executablePath,
    version,
    capabilities: supportedCapabilities,
  };
}

export function verifyOpenCodeVersionEvidence(
  evidence: OpenCodeVersionEvidence,
  executablePath: string,
  expectedVersion: string = supportedOpenCodeVersion,
): OpenCodeCompatibilityReport {
  validateExecutablePath(executablePath);
  if (
    !evidence.available ||
    !evidence.compatible ||
    evidence.version !== expectedVersion ||
    evidence.executablePath.toLocaleLowerCase('en-US') !== executablePath.toLocaleLowerCase('en-US')
  ) {
    throw new Error('Pinned OpenCode version evidence is invalid.');
  }
  return evidence;
}

async function probeVersion(executablePath: string, signal: AbortSignal): Promise<string> {
  const result = await executeFile(executablePath, ['--version'], {
    windowsHide: true,
    timeout: 5_000,
    maxBuffer: 16 * 1024,
    encoding: 'utf8',
    signal,
  });
  return result.stdout;
}

function unavailable(executablePath: string, reason: string): OpenCodeCompatibilityReport {
  return {
    available: false,
    compatible: false,
    executablePath,
    reason,
    capabilities: unavailableCapabilities,
  };
}

function capabilities(status: 'unsupported'): AgentCapabilities {
  const unsupported = {
    level: status,
    reason: 'OpenCode compatibility has not been established.',
  } as const;
  return {
    prompt: unsupported,
    liveEvents: unsupported,
    approvals: unsupported,
    approveAlways: unsupported,
    pause: unsupported,
    resume: unsupported,
    modelInfo: unsupported,
    tokenUsage: unsupported,
    gracefulAbort: unsupported,
  };
}

function parseVersion(stdout: string): string | undefined {
  if (Buffer.byteLength(stdout, 'utf8') > 16 * 1024) return undefined;
  const normalized = stdout.trim();
  const match = /^(?:opencode\s+)?v?(\d+\.\d+\.\d+)$/iu.exec(normalized);
  return match?.[1];
}

function validateExecutablePath(executablePath: string): void {
  if (
    executablePath.includes('\0') ||
    !path.win32.isAbsolute(executablePath) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(executablePath)
  ) {
    throw new Error('OpenCode executable must be a fixed absolute local-drive path.');
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}
