import koffi from 'koffi';

import {
  processExited,
  processId,
  processImagePath,
  processStartTime,
} from './win32-process-native.js';
import { descriptorFingerprint } from './process-security-policy.js';
import type { DescriptorSnapshot, ProcessSecurityNative } from './process-security-types.js';

const maximumAclBytes = 64 * 1024;
const maximumAceCount = 1024;
const accessDeniedAceType = 0x01;
const accessAllowedAceType = 0x00;
const inheritedAce = 0x10;
const aclRevision = 2;
const aclRevisionDs = 4;
const securityDescriptorRevision = 1;
const seKernelObject = 6;
const ownerSecurityInformation = 0x0000_0001;
const groupSecurityInformation = 0x0000_0002;
const daclSecurityInformation = 0x0000_0004;
const seOwnerDefaulted = 0x0001;
const seGroupDefaulted = 0x0002;
const seDaclPresent = 0x0004;
const seDaclDefaulted = 0x0008;
const seDaclAutoInheritReq = 0x0100;
const seDaclAutoInherited = 0x0400;
const seDaclProtected = 0x1000;
const seRmControlValid = 0x4000;
const seSelfRelative = 0x8000;
const supportedDaclControlMask =
  seOwnerDefaulted |
  seGroupDefaulted |
  seDaclPresent |
  seDaclDefaulted |
  seDaclAutoInheritReq |
  seDaclAutoInherited |
  seDaclProtected |
  seRmControlValid |
  seSelfRelative;
const errorInsufficientBuffer = 122;
const sidTypeUser = 1;

const advapi32 = koffi.load('advapi32.dll');
const kernel32 = koffi.load('kernel32.dll');
const ACL_SIZE_INFORMATION = koffi.struct('ACC_ACL_SIZE_INFORMATION', {
  AceCount: 'uint32_t',
  AclBytesInUse: 'uint32_t',
  AclBytesFree: 'uint32_t',
});

const LookupAccountNameW = advapi32.func(
  'int32_t __stdcall LookupAccountNameW(const char16_t *systemName, const char16_t *accountName, _Out_ void *sid, _Inout_ uint32_t *sidSize, _Out_ char16_t *domainName, _Inout_ uint32_t *domainNameSize, _Out_ int32_t *sidUse)',
);
const ConvertStringSidToSidW = advapi32.func(
  'int32_t __stdcall ConvertStringSidToSidW(const char16_t *stringSid, _Out_ void **sid)',
);
const ConvertSidToStringSidW = advapi32.func(
  'int32_t __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **stringSid)',
);
const IsValidSid = advapi32.func('int32_t __stdcall IsValidSid(void *sid)');
const EqualSid = advapi32.func('int32_t __stdcall EqualSid(void *left, void *right)');
const GetLengthSid = advapi32.func('uint32_t __stdcall GetLengthSid(void *sid)');
const IsValidSecurityDescriptor = advapi32.func(
  'int32_t __stdcall IsValidSecurityDescriptor(void *securityDescriptor)',
);
const GetSecurityDescriptorLength = advapi32.func(
  'uint32_t __stdcall GetSecurityDescriptorLength(void *securityDescriptor)',
);
const GetSecurityDescriptorControl = advapi32.func(
  'int32_t __stdcall GetSecurityDescriptorControl(void *securityDescriptor, _Out_ uint16_t *control, _Out_ uint32_t *revision)',
);
const GetSecurityInfo = advapi32.func(
  'uint32_t __stdcall GetSecurityInfo(void *handle, int32_t objectType, uint32_t securityInfo, _Out_ void **owner, _Out_ void **group, _Out_ void **dacl, void *sacl, _Out_ void **securityDescriptor)',
);
const SetSecurityInfo = advapi32.func(
  'uint32_t __stdcall SetSecurityInfo(void *handle, int32_t objectType, uint32_t securityInfo, void *owner, void *group, void *dacl, void *sacl)',
);
const GetAclInformation = advapi32.func(
  'int32_t __stdcall GetAclInformation(void *acl, _Out_ ACC_ACL_SIZE_INFORMATION *information, uint32_t informationLength, int32_t informationClass)',
);
const GetAce = advapi32.func(
  'int32_t __stdcall GetAce(void *acl, uint32_t aceIndex, _Out_ void **ace)',
);
const LocalFree = kernel32.func('void * __stdcall LocalFree(void *memory)');
const GetLastError = kernel32.func('uint32_t __stdcall GetLastError(void)');
const GetComputerNameW = kernel32.func(
  'int32_t __stdcall GetComputerNameW(_Out_ char16_t *buffer, _Inout_ uint32_t *size)',
);

export const windowsProcessSecurityNative: ProcessSecurityNative = {
  resolveLocalUser(accountName, expectedSid) {
    const configured = convertStringSid(expectedSid);
    try {
      const computerName = localComputerName();
      const qualifiedName = `${computerName}\\${accountName}`;
      const sidSize = [0];
      const domainCharacters = [0];
      const sidUse = [0];
      LookupAccountNameW(
        computerName,
        qualifiedName,
        null,
        sidSize,
        null,
        domainCharacters,
        sidUse,
      );
      if (
        (GetLastError() as number) !== errorInsufficientBuffer ||
        (sidSize[0] ?? 0) <= 0 ||
        (sidSize[0] ?? 0) > 68 ||
        (domainCharacters[0] ?? 0) <= 1 ||
        (domainCharacters[0] ?? 0) > 256
      ) {
        throw new Error('Local worker account could not be resolved safely.');
      }
      const sid = Buffer.alloc(sidSize[0] ?? 0);
      const domain = Buffer.alloc((domainCharacters[0] ?? 0) * 2);
      if (
        !LookupAccountNameW(
          computerName,
          qualifiedName,
          sid,
          sidSize,
          domain,
          domainCharacters,
          sidUse,
        )
      ) {
        throw lastError('LookupAccountNameW');
      }
      const referencedDomain = domain
        .toString('utf16le', 0, (domainCharacters[0] ?? 0) * 2)
        .replace(/\0+$/u, '');
      if (
        !IsValidSid(sid) ||
        sidUse[0] !== sidTypeUser ||
        !EqualSid(sid, configured.pointer) ||
        referencedDomain.toLocaleLowerCase('en-US') !== computerName.toLocaleLowerCase('en-US')
      ) {
        sid.fill(0);
        throw new Error('Local worker account identity does not match the configured user SID.');
      }
      const canonical = sidToString(sid);
      if (canonical !== expectedSid) {
        sid.fill(0);
        throw new Error('Configured worker SID is not canonical.');
      }
      return { bytes: sid, canonical };
    } finally {
      configured.free();
    }
  },
  inspect(processHandle) {
    const ownerOutput: unknown[] = [null];
    const groupOutput: unknown[] = [null];
    const daclOutput: unknown[] = [null];
    const descriptorOutput: unknown[] = [null];
    const result = GetSecurityInfo(
      processHandle,
      seKernelObject,
      ownerSecurityInformation | groupSecurityInformation | daclSecurityInformation,
      ownerOutput,
      groupOutput,
      daclOutput,
      null,
      descriptorOutput,
    ) as number;
    if (result !== 0) throw win32Status('GetSecurityInfo', result);
    const descriptor = descriptorOutput[0];
    try {
      const owner = ownerOutput[0];
      const group = groupOutput[0];
      const dacl = daclOutput[0];
      if (
        descriptor === null ||
        descriptor === undefined ||
        !IsValidSecurityDescriptor(descriptor)
      ) {
        throw new Error('Controller security descriptor is invalid.');
      }
      const descriptorLength = GetSecurityDescriptorLength(descriptor) as number;
      if (descriptorLength <= 0 || descriptorLength > maximumAclBytes * 2) {
        throw new Error('Controller security descriptor exceeds the supported size.');
      }
      if (owner === null || owner === undefined || group === null || group === undefined) {
        throw new Error('Controller security descriptor owner or group is missing.');
      }
      if (!IsValidSid(owner) || !IsValidSid(group)) {
        throw new Error('Controller security descriptor owner or group SID is invalid.');
      }
      const controlOutput = [0];
      const revisionOutput = [0];
      if (!GetSecurityDescriptorControl(descriptor, controlOutput, revisionOutput)) {
        throw lastError('GetSecurityDescriptorControl');
      }
      const control = controlOutput[0] ?? 0;
      const revision = revisionOutput[0] ?? 0;
      if (
        revision !== securityDescriptorRevision ||
        (control & seDaclPresent) === 0 ||
        (control & ~supportedDaclControlMask) !== 0
      ) {
        throw new Error('Controller security descriptor control state is unsupported.');
      }
      if (dacl === null || dacl === undefined) throw new Error('Controller DACL is null.');
      const information = {} as {
        AceCount: number;
        AclBytesInUse: number;
        AclBytesFree: number;
      };
      if (!GetAclInformation(dacl, information, koffi.sizeof(ACL_SIZE_INFORMATION), 2)) {
        throw lastError('GetAclInformation');
      }
      const aclBytes = information.AclBytesInUse;
      if (
        information.AceCount > maximumAceCount ||
        aclBytes < 8 ||
        aclBytes > maximumAclBytes ||
        aclBytes % 4 !== 0
      ) {
        throw new Error('Controller DACL exceeds validated bounds.');
      }
      const aclHeader = Buffer.from(koffi.view(dacl, 8));
      const currentAclRevision = aclHeader.readUInt8(0);
      if (
        (currentAclRevision !== aclRevision && currentAclRevision !== aclRevisionDs) ||
        aclHeader.readUInt16LE(2) < aclBytes ||
        aclHeader.readUInt16LE(4) !== information.AceCount
      ) {
        throw new Error('Controller DACL header is invalid or unsupported.');
      }
      const aces = [];
      let explicitAllowSeen = false;
      let inheritedSeen = false;
      for (let index = 0; index < information.AceCount; index += 1) {
        const aceOutput: unknown[] = [null];
        if (!GetAce(dacl, index, aceOutput)) throw lastError('GetAce');
        const acePointer = aceOutput[0];
        if (acePointer === null || acePointer === undefined) {
          throw new Error('Controller DACL returned a missing ACE.');
        }
        const header = Buffer.from(koffi.view(acePointer, 4));
        const type = header.readUInt8(0);
        const flags = header.readUInt8(1);
        const size = header.readUInt16LE(2);
        if (size < 4 || size % 4 !== 0 || size > aclBytes) {
          throw new Error('Controller DACL contains a malformed ACE.');
        }
        if (type !== accessAllowedAceType && type !== accessDeniedAceType) {
          throw new Error('Controller DACL contains an unsupported ACE type.');
        }
        if ((flags & inheritedAce) !== 0) inheritedSeen = true;
        else if (inheritedSeen) throw new Error('Controller DACL is noncanonical.');
        if ((flags & inheritedAce) === 0 && type === accessAllowedAceType) explicitAllowSeen = true;
        if ((flags & inheritedAce) === 0 && type === accessDeniedAceType && explicitAllowSeen) {
          throw new Error('Controller DACL is noncanonical.');
        }
        const bytes = Buffer.from(koffi.view(acePointer, size));
        if (size < 12) throw new Error('Controller DACL contains a truncated access ACE.');
        const sidBytes = bytes.subarray(8);
        if (!IsValidSid(sidBytes)) throw new Error('Controller DACL contains an invalid SID.');
        const sidLength = GetLengthSid(sidBytes) as number;
        if (sidLength <= 0 || align4(8 + sidLength) !== size) {
          throw new Error('Controller DACL contains an ambiguous access ACE.');
        }
        aces.push({
          bytes,
          type,
          flags,
          mask: bytes.readUInt32LE(4),
          sid: Buffer.from(sidBytes.subarray(0, sidLength)),
        });
      }
      const snapshot: Omit<DescriptorSnapshot, 'descriptorFingerprint'> = {
        owner: copySid(owner),
        group: copySid(group),
        control,
        revision,
        aclRevision: currentAclRevision,
        aces,
      };
      return { ...snapshot, descriptorFingerprint: descriptorFingerprint(snapshot) };
    } finally {
      if (descriptor !== null && descriptor !== undefined) LocalFree(descriptor);
    }
  },
  installDacl(processHandle, dacl) {
    const result = SetSecurityInfo(
      processHandle,
      seKernelObject,
      daclSecurityInformation,
      null,
      null,
      dacl,
      null,
    ) as number;
    if (result !== 0) throw win32Status('SetSecurityInfo', result);
  },
  isExited: processExited,
  identity(processHandle, runtimeNonce) {
    return {
      pid: processId(processHandle),
      startTime: processStartTime(processHandle),
      executablePath: processImagePath(processHandle),
      runtimeNonce,
    };
  },
};

function localComputerName(): string {
  const buffer = Buffer.alloc(256 * 2);
  const size = [256];
  if (!GetComputerNameW(buffer, size)) throw lastError('GetComputerNameW');
  const characters = size[0] ?? 0;
  const value = buffer.toString('utf16le', 0, characters * 2);
  if (value.length === 0 || value.length > 255 || value.includes('\\') || value.includes('\0')) {
    throw new Error('Local computer name is invalid.');
  }
  return value;
}

function copySid(sid: unknown): Buffer {
  const length = GetLengthSid(sid) as number;
  if (length <= 0 || length > 68) throw new Error('Security descriptor SID exceeds bounds.');
  return Buffer.from(koffi.view(sid, length));
}

function convertStringSid(value: string): { readonly pointer: unknown; free(): void } {
  const output: unknown[] = [null];
  if (!ConvertStringSidToSidW(value, output)) throw lastError('ConvertStringSidToSidW');
  const pointer = output[0];
  if (pointer === null || pointer === undefined || !IsValidSid(pointer)) {
    if (pointer !== null && pointer !== undefined) LocalFree(pointer);
    throw new Error('Configured worker SID is structurally invalid.');
  }
  return { pointer, free: () => void LocalFree(pointer) };
}

function sidToString(sid: unknown): string {
  const output: unknown[] = [null];
  if (!ConvertSidToStringSidW(sid, output)) throw lastError('ConvertSidToStringSidW');
  const value = output[0];
  if (value === null || value === undefined) throw new Error('SID conversion returned no value.');
  try {
    return koffi.decode.string16(value);
  } finally {
    LocalFree(value);
  }
}

function align4(value: number): number {
  return (value + 3) & ~3;
}

function lastError(operation: string): Error {
  return win32Status(operation, GetLastError() as number);
}

function win32Status(operation: string, status: number): Error {
  return new Error(`${operation} failed with Win32 status ${String(status >>> 0)}.`);
}
