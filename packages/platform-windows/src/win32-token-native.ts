import koffi from 'koffi';

import { closeHandle, type NativeHandle } from './win32-process-native.js';

const advapi32 = koffi.load('advapi32.dll');
const kernel32 = koffi.load('kernel32.dll');
koffi.pointer('ACC_TOKEN_HANDLE', koffi.opaque());
const SID_AND_ATTRIBUTES = koffi.struct('ACC_SID_AND_ATTRIBUTES', {
  Sid: 'void *',
  Attributes: 'uint32_t',
});
koffi.struct('ACC_TOKEN_USER', { User: SID_AND_ATTRIBUTES });
koffi.struct('ACC_TOKEN_MANDATORY_LABEL', { Label: SID_AND_ATTRIBUTES });

const OpenProcessToken = advapi32.func(
  'int32_t __stdcall OpenProcessToken(ACC_TOKEN_HANDLE process, uint32_t desiredAccess, _Out_ ACC_TOKEN_HANDLE *token)',
);
const GetTokenInformation = advapi32.func(
  'int32_t __stdcall GetTokenInformation(ACC_TOKEN_HANDLE token, int32_t informationClass, _Out_ void *information, uint32_t informationLength, _Out_ uint32_t *returnLength)',
);
const ConvertStringSidToSidW = advapi32.func(
  'int32_t __stdcall ConvertStringSidToSidW(const char16_t *stringSid, _Out_ void **sid)',
);
const EqualSid = advapi32.func('int32_t __stdcall EqualSid(void *left, void *right)');
const CreateWellKnownSid = advapi32.func(
  'int32_t __stdcall CreateWellKnownSid(int32_t sidType, void *domainSid, _Out_ void *sid, _Inout_ uint32_t *sidSize)',
);
const GetSidSubAuthorityCount = advapi32.func(
  'uint8_t * __stdcall GetSidSubAuthorityCount(void *sid)',
);
const GetSidSubAuthority = advapi32.func(
  'uint32_t * __stdcall GetSidSubAuthority(void *sid, uint32_t subAuthority)',
);
const LookupPrivilegeValueW = advapi32.func(
  'int32_t __stdcall LookupPrivilegeValueW(const char16_t *systemName, const char16_t *name, _Out_ void *luid)',
);
const LocalFree = kernel32.func('void * __stdcall LocalFree(void *memory)');
const GetLastError = kernel32.func('uint32_t __stdcall GetLastError(void)');

const tokenQuery = 0x0000_0008;
const tokenUser = 1;
const tokenGroups = 2;
const tokenPrivileges = 3;
const tokenIntegrityLevel = 25;
const winBuiltinAdministratorsSid = 26;
const securityMandatoryMediumRid = 0x0000_2000;
const dangerousPrivileges = [
  'SeDebugPrivilege',
  'SeBackupPrivilege',
  'SeRestorePrivilege',
  'SeTakeOwnershipPrivilege',
  'SeImpersonatePrivilege',
  'SeAssignPrimaryTokenPrivilege',
  'SeTcbPrivilege',
  'SeLoadDriverPrivilege',
] as const;

export function verifyRestrictedProcessToken(process: NativeHandle, expectedSid: string): void {
  const tokenOutput: (NativeHandle | null)[] = [null];
  if (!OpenProcessToken(process, tokenQuery, tokenOutput)) throw lastError('OpenProcessToken');
  const token = tokenOutput[0];
  if (token === null || token === undefined) {
    throw new Error('OpenProcessToken returned no token.');
  }
  try {
    verifyUserSid(token, expectedSid);
    verifyIntegrity(token);
    verifyAdministratorsDisabled(token);
    verifyDangerousPrivilegesAbsent(token);
  } finally {
    closeHandle(token);
  }
}

function verifyUserSid(token: NativeHandle, expectedSid: string): void {
  const user = tokenInformation(token, tokenUser);
  const tokenUserValue = koffi.decode(user, 'ACC_TOKEN_USER') as { User?: { Sid?: unknown } };
  const userSid = tokenUserValue.User?.Sid;
  if (userSid === undefined) throw new Error('Worker token user SID is unavailable.');
  withStringSid(expectedSid, (configuredSid) => {
    if (!EqualSid(userSid, configuredSid)) {
      throw new Error('Worker token SID does not match the configured SID.');
    }
  });
}

function verifyIntegrity(token: NativeHandle): void {
  const integrity = tokenInformation(token, tokenIntegrityLevel);
  const mandatoryLabel = koffi.decode(integrity, 'ACC_TOKEN_MANDATORY_LABEL') as {
    Label?: { Sid?: unknown };
  };
  const integritySid = mandatoryLabel.Label?.Sid;
  if (integritySid === undefined) throw new Error('Worker token integrity SID is unavailable.');
  const countPointer = GetSidSubAuthorityCount(integritySid) as unknown;
  if (countPointer === null) throw lastError('GetSidSubAuthorityCount');
  const count = koffi.decode.uint8(countPointer);
  if (count === 0) throw new Error('Worker token integrity SID is malformed.');
  const ridPointer = GetSidSubAuthority(integritySid, count - 1) as unknown;
  if (ridPointer === null) throw lastError('GetSidSubAuthority');
  if (koffi.decode.uint32(ridPointer) > securityMandatoryMediumRid) {
    throw new Error('Worker token integrity is higher than medium.');
  }
}

function verifyAdministratorsDisabled(token: NativeHandle): void {
  const administratorsSid = Buffer.alloc(68);
  const administratorsSidSize = [administratorsSid.length];
  if (
    !CreateWellKnownSid(winBuiltinAdministratorsSid, null, administratorsSid, administratorsSidSize)
  ) {
    throw lastError('CreateWellKnownSid');
  }
  const groups = tokenInformation(token, tokenGroups);
  const pointerBytes = process.arch === 'x64' || process.arch === 'arm64' ? 8 : 4;
  const firstGroupOffset = pointerBytes;
  const groupSize = pointerBytes === 8 ? 16 : 8;
  if (groups.length < firstGroupOffset) throw new Error('Worker token groups are malformed.');
  const count = groups.readUInt32LE(0);
  if (count > 4096 || firstGroupOffset + count * groupSize > groups.length) {
    throw new Error('Worker token groups exceed their validated bounds.');
  }
  for (let index = 0; index < count; index += 1) {
    const offset = firstGroupOffset + index * groupSize;
    const group = koffi.decode(groups, offset, SID_AND_ATTRIBUTES) as {
      Sid?: unknown;
      Attributes?: number;
    };
    if (
      group.Sid !== undefined &&
      EqualSid(group.Sid, administratorsSid) &&
      ((group.Attributes ?? 0) & 0x0000_0004) !== 0
    ) {
      throw new Error('Worker token has enabled Administrators membership.');
    }
  }
}

function verifyDangerousPrivilegesAbsent(token: NativeHandle): void {
  const presentPrivileges = tokenPrivilegeLuids(tokenInformation(token, tokenPrivileges));
  for (const privilege of dangerousPrivileges) {
    const luid = Buffer.alloc(8);
    if (!LookupPrivilegeValueW(null, privilege, luid)) throw lastError('LookupPrivilegeValueW');
    const key = `${String(luid.readInt32LE(4))}:${String(luid.readUInt32LE(0))}`;
    if (presentPrivileges.has(key)) {
      throw new Error(`Worker token contains prohibited privilege ${privilege}.`);
    }
  }
}

function tokenInformation(token: NativeHandle, informationClass: number): Buffer {
  const required = [0];
  GetTokenInformation(token, informationClass, null, 0, required);
  const length = required[0] ?? 0;
  if (length <= 0 || length > 1_048_576) throw lastError('GetTokenInformation');
  const buffer = Buffer.alloc(length);
  if (!GetTokenInformation(token, informationClass, buffer, buffer.length, required)) {
    throw lastError('GetTokenInformation');
  }
  return buffer;
}

function withStringSid(value: string, use: (sid: unknown) => void): void {
  const output: unknown[] = [null];
  if (!ConvertStringSidToSidW(value, output)) throw lastError('ConvertStringSidToSidW');
  const sid = output[0];
  if (sid === null || sid === undefined)
    throw new Error('Configured SID conversion returned no SID.');
  try {
    use(sid);
  } finally {
    LocalFree(sid);
  }
}

function tokenPrivilegeLuids(buffer: Buffer): ReadonlySet<string> {
  if (buffer.length < 4) throw new Error('Worker token privileges are malformed.');
  const count = buffer.readUInt32LE(0);
  if (count > 4096 || 4 + count * 12 > buffer.length) {
    throw new Error('Worker token privileges exceed their validated bounds.');
  }
  const result = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const offset = 4 + index * 12;
    result.add(`${String(buffer.readInt32LE(offset + 4))}:${String(buffer.readUInt32LE(offset))}`);
  }
  return result;
}

function lastError(operation: string): Error {
  return new Error(`${operation} failed with Win32 error ${String(GetLastError() as number)}.`);
}
