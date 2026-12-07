import { createHash } from 'node:crypto';

import type { DescriptorSnapshot } from './process-security-types.js';

export const controllerProcessDenyMask = 0x000c_0ffb;
export const controllerProcessPolicyVersion = 1;

const maximumAclBytes = 64 * 1024;
const accessDeniedAceType = 0x01;
const accessAllowedAceType = 0x00;
const inheritedAce = 0x10;

export function classifyWorkerPolicy(
  descriptor: DescriptorSnapshot,
  workerSid: Buffer,
): 'absent' | 'exact' {
  let matches = 0;
  for (const ace of descriptor.aces) {
    if (ace.sid === undefined || !ace.sid.equals(workerSid)) continue;
    matches += 1;
    if (
      ace.type !== accessDeniedAceType ||
      ace.flags !== 0 ||
      ace.mask !== controllerProcessDenyMask
    ) {
      throw new Error('Controller DACL contains a conflicting worker-specific ACE.');
    }
  }
  if (matches > 1) throw new Error('Controller DACL contains duplicate worker-specific ACEs.');
  return matches === 1 ? 'exact' : 'absent';
}

export function buildProtectedDacl(descriptor: DescriptorSnapshot, workerSid: Buffer): Buffer {
  const insertion = descriptor.aces.findIndex(
    (ace) => (ace.flags & inheritedAce) !== 0 || ace.type === accessAllowedAceType,
  );
  const index = insertion === -1 ? descriptor.aces.length : insertion;
  const denyAce = buildAccessDeniedAce(workerSid);
  const aceBytes = descriptor.aces.reduce((total, ace) => total + ace.bytes.length, 0);
  const size = align4(8 + aceBytes + denyAce.length);
  if (size > maximumAclBytes) throw new Error('Controller DACL exceeds the supported size.');
  const acl = Buffer.alloc(size);
  acl.writeUInt8(descriptor.aclRevision, 0);
  acl.writeUInt16LE(size, 2);
  acl.writeUInt16LE(descriptor.aces.length + 1, 4);
  let offset = 8;
  for (let aceIndex = 0; aceIndex <= descriptor.aces.length; aceIndex += 1) {
    if (aceIndex === index) {
      denyAce.copy(acl, offset);
      offset += denyAce.length;
    }
    if (aceIndex < descriptor.aces.length) {
      const ace = descriptor.aces[aceIndex];
      if (ace === undefined) throw new Error('Controller DACL ACE ordering is inconsistent.');
      ace.bytes.copy(acl, offset);
      offset += ace.bytes.length;
    }
  }
  return acl;
}

export function verifyInstalledDescriptor(
  original: DescriptorSnapshot,
  verified: DescriptorSnapshot,
  workerSid: Buffer,
  wasAlreadyInstalled: boolean,
): void {
  if (!original.owner.equals(verified.owner) || !original.group.equals(verified.group)) {
    throw new Error('Controller security descriptor owner or group changed.');
  }
  if (original.control !== verified.control || original.revision !== verified.revision) {
    throw new Error('Controller security descriptor control state changed.');
  }
  if (classifyWorkerPolicy(verified, workerSid) !== 'exact') {
    throw new Error('Controller DACL policy verification failed.');
  }
  const originalUnrelated = original.aces.filter(
    (ace) => ace.sid === undefined || !ace.sid.equals(workerSid),
  );
  const verifiedUnrelated = verified.aces.filter(
    (ace) => ace.sid === undefined || !ace.sid.equals(workerSid),
  );
  if (
    originalUnrelated.length !== verifiedUnrelated.length ||
    originalUnrelated.some((ace, index) => {
      const verifiedAce = verifiedUnrelated[index];
      return verifiedAce === undefined || !ace.bytes.equals(verifiedAce.bytes);
    })
  ) {
    throw new Error('Controller DACL unrelated ACEs changed.');
  }
  if (wasAlreadyInstalled && original.descriptorFingerprint !== verified.descriptorFingerprint) {
    throw new Error('Existing controller DACL policy was not idempotent.');
  }
}

export function descriptorFingerprint(
  input: Omit<DescriptorSnapshot, 'descriptorFingerprint'>,
): string {
  const hash = createHash('sha256');
  hash.update(input.owner);
  hash.update(input.group);
  const metadata = Buffer.alloc(12);
  metadata.writeUInt32LE(input.control, 0);
  metadata.writeUInt32LE(input.revision, 4);
  metadata.writeUInt32LE(input.aclRevision, 8);
  hash.update(metadata);
  for (const ace of input.aces) hash.update(ace.bytes);
  return hash.digest('hex');
}

function buildAccessDeniedAce(workerSid: Buffer): Buffer {
  const size = align4(8 + workerSid.length);
  const ace = Buffer.alloc(size);
  ace.writeUInt8(accessDeniedAceType, 0);
  ace.writeUInt8(0, 1);
  ace.writeUInt16LE(size, 2);
  ace.writeUInt32LE(controllerProcessDenyMask, 4);
  workerSid.copy(ace, 8);
  return ace;
}

function align4(value: number): number {
  return (value + 3) & ~3;
}
