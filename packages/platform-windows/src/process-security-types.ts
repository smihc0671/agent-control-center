import type { ProcessIdentity } from '@agent-control-center/core';

import type { NativeHandle } from './win32-process-native.js';

export interface ProcessSecurityNative {
  readonly resolveLocalUser: (accountName: string, expectedSid: string) => ResolvedWorkerSid;
  readonly inspect: (processHandle: NativeHandle, workerSid: Buffer) => DescriptorSnapshot;
  readonly installDacl: (processHandle: NativeHandle, dacl: Buffer) => void;
  readonly isExited: (processHandle: NativeHandle) => boolean;
  readonly identity: (processHandle: NativeHandle, runtimeNonce: string) => ProcessIdentity;
}

export interface ResolvedWorkerSid {
  readonly bytes: Buffer;
  readonly canonical: string;
}

export interface AceSnapshot {
  readonly bytes: Buffer;
  readonly type: number;
  readonly flags: number;
  readonly mask: number;
  readonly sid?: Buffer;
}

export interface DescriptorSnapshot {
  readonly owner: Buffer;
  readonly group: Buffer;
  readonly control: number;
  readonly revision: number;
  readonly aclRevision: number;
  readonly aces: readonly AceSnapshot[];
  readonly descriptorFingerprint: string;
}
