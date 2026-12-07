import path from 'node:path';

/** Pure Win32 diagnostic/encoding helpers; no DLL or handle lifetime changes. */
export function normalizedExecutable(value: string): string {
  return path.win32.normalize(value).toLocaleLowerCase('en-US');
}

export function processCreationError(
  operation: string,
  errorCode: number,
  configuration: Readonly<Record<string, boolean | number | string>>,
): Error {
  return new Error(
    `${operation} failed with immediate GetLastError DWORD ${describeWin32LastError(errorCode)}; sanitized launch configuration ${JSON.stringify(configuration)}.`,
  );
}

export function describeWin32LastError(errorCode: number): string {
  const unsigned = errorCode >>> 0;
  const hexadecimal = `0x${unsigned.toString(16).padStart(8, '0')}`;
  if ((unsigned & 0xffff_0000) >>> 0 === 0x8007_0000) {
    const win32Code = unsigned & 0x0000_ffff;
    return `${String(unsigned)} (${hexadecimal}; HRESULT FACILITY_WIN32 code ${String(win32Code)} / 0x${win32Code.toString(16).padStart(4, '0')})`;
  }
  return `${String(unsigned)} (${hexadecimal})`;
}

export function utf16Characters(buffer: Buffer): number {
  return buffer.length % 2 === 0 ? buffer.length / 2 : -1;
}

export function hasUtf16DoubleNullTerminator(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.subarray(buffer.length - 4).equals(Buffer.alloc(4));
}

export type NativeHandle = bigint;
export interface ProcessInformation {
  hProcess: NativeHandle | null;
  hThread: NativeHandle | null;
  dwProcessId: number;
  dwThreadId: number;
}
export interface FileTime {
  dwLowDateTime: number;
  dwHighDateTime: number;
}
export interface JobResourceAccounting {
  readonly cpuTimeMs: number;
  readonly processCount: number;
  readonly memoryBytes?: number;
}
export interface NativeProcessLayout {
  readonly pointerBytes: number;
  readonly startupInfoBytes: number;
  readonly processInformationBytes: number;
}
export type PersistedProcessInspection =
  | { readonly status: 'active' }
  | { readonly status: 'exited' }
  | { readonly status: 'unverifiable'; readonly reason: string };
