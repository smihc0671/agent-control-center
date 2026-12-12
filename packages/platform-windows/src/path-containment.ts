import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const reparseAttribute = 0x400;

export interface PathIdentity {
  readonly canonicalPath: string;
  readonly volumeSerial: number;
  readonly fileId: string;
}

export interface AuthorizedPath {
  readonly root: PathIdentity;
  readonly target: PathIdentity;
}

export class PathContainmentError extends Error {
  readonly classification: 'identity_helper_unavailable' | undefined;
  readonly helper: 'powershell' | undefined;
  readonly systemCode: string | undefined;

  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly classification?: 'identity_helper_unavailable';
      readonly helper?: 'powershell';
      readonly systemCode?: string;
    },
  ) {
    super(message, options);
    this.name = 'PathContainmentError';
    this.classification = options?.classification;
    this.helper = options?.helper;
    this.systemCode = options?.systemCode;
  }
}

export async function authorizeExistingPath(root: string, target: string): Promise<AuthorizedPath> {
  const rootPath = validateNamespace(root);
  const targetPath = validateNamespace(target);
  await rejectSubst(rootPath);
  await rejectSubst(targetPath);
  await rejectReparseComponents(rootPath);
  await rejectReparseComponents(targetPath);

  const [rootIdentity, targetIdentity] = await Promise.all([
    inspectPath(rootPath),
    inspectPath(targetPath),
  ]);
  if (!isContained(rootIdentity.canonicalPath, targetIdentity.canonicalPath)) {
    throw new PathContainmentError('Target is outside the registered root.');
  }
  if (rootIdentity.volumeSerial !== targetIdentity.volumeSerial) {
    throw new PathContainmentError('Target is on a different volume.');
  }
  return { root: rootIdentity, target: targetIdentity };
}

export async function revalidatePath(expected: PathIdentity): Promise<PathIdentity> {
  await rejectReparseComponents(expected.canonicalPath);
  const current = await inspectPath(expected.canonicalPath);
  if (current.volumeSerial !== expected.volumeSerial || current.fileId !== expected.fileId) {
    throw new PathContainmentError('Path identity changed since authorization.');
  }
  return current;
}

function validateNamespace(input: string): string {
  if (/^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(input)) {
    throw new PathContainmentError('UNC and device paths are not supported.');
  }
  if (!/^[A-Za-z]:[\\/]/u.test(input)) {
    throw new PathContainmentError('A local drive-letter path is required.');
  }
  return path.win32.resolve(input);
}

async function rejectSubst(input: string): Promise<void> {
  const { stdout } = await execFileAsync('subst.exe', [], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
  });
  const drive = path.win32.parse(input).root.slice(0, 2).toLocaleUpperCase('en-US');
  const substDrives = stdout
    .split(/\r?\n/u)
    .map((line) => /^([A-Z]:)\\:\s*=>/iu.exec(line)?.[1]?.toLocaleUpperCase('en-US'));
  if (substDrives.includes(drive)) {
    throw new PathContainmentError(`SUBST drives are not supported: ${drive}`);
  }
}

async function rejectReparseComponents(input: string): Promise<void> {
  const parsed = path.win32.parse(input);
  let current = parsed.root;
  for (const segment of input.slice(parsed.root.length).split(/[\\/]/u).filter(Boolean)) {
    current = path.win32.join(current, segment);
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) {
      throw new PathContainmentError(`Reparse points are not supported: ${current}`);
    }
    const inspected = await inspectRaw(current);
    if ((inspected.attributes & reparseAttribute) !== 0) {
      throw new PathContainmentError(`Reparse points are not supported: ${current}`);
    }
  }
}

async function inspectPath(input: string): Promise<PathIdentity> {
  const inspected = await inspectRaw(input);
  if ((inspected.attributes & reparseAttribute) !== 0) {
    throw new PathContainmentError(`Reparse points are not supported: ${input}`);
  }
  return {
    canonicalPath: inspected.canonicalPath,
    volumeSerial: inspected.volumeSerial,
    fileId: `${String(inspected.fileIndexHigh)}:${String(inspected.fileIndexLow)}`,
  };
}

async function inspectRaw(input: string) {
  const script = path.resolve(import.meta.dirname, '../scripts/path-identity.ps1');
  let executable: string;
  try {
    executable = await trustedPowerShellExecutable();
  } catch (error) {
    throw identityHelperError(error);
  }
  try {
    const helperEnvironment = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'),
    );
    // Windows environment names are case-insensitive. Remove every spelling
    // before setting one value so an inherited variant cannot take precedence.
    helperEnvironment['PSModulePath'] = path.win32.join(path.win32.dirname(executable), 'Modules');
    const { stdout } = await execFileAsync(
      executable,
      ['-NoProfile', '-NonInteractive', '-File', script, '-LiteralPath', input],
      {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
        // Only built-in Windows PowerShell modules are needed. Keep the trusted
        // executable and deadline independent of third-party module discovery.
        env: helperEnvironment,
      },
    );
    const parts = stdout.trim().split('|');
    if (parts.length !== 5) throw new Error('Unexpected identity response.');
    const [rawPath, volume, high, low, attributes] = parts;
    if (
      rawPath === undefined ||
      volume === undefined ||
      high === undefined ||
      low === undefined ||
      attributes === undefined
    ) {
      throw new Error('Incomplete identity response.');
    }
    return {
      canonicalPath: rawPath.replace(/^\\\\\?\\/u, '').replace(/[\\/]+$/u, ''),
      volumeSerial: Number(volume),
      fileIndexHigh: Number(high),
      fileIndexLow: Number(low),
      attributes: Number(attributes),
    };
  } catch (error) {
    if (error instanceof PathContainmentError) throw error;
    throw identityHelperError(error);
  }
}

async function trustedPowerShellExecutable(): Promise<string> {
  const systemRoot = process.env['SystemRoot'];
  if (
    systemRoot === undefined ||
    systemRoot.includes('\0') ||
    !/^[A-Za-z]:[\\/]/u.test(systemRoot) ||
    /^(?:\\|\\\?\\|\\\.\\)/u.test(systemRoot)
  ) {
    throw systemError('ENOENT');
  }
  const executable = path.win32.join(
    path.win32.resolve(systemRoot),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const metadata = await lstat(executable);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw systemError('EINVAL');
  const canonical = path.win32.normalize(await realpath(executable));
  if (canonical.toLocaleLowerCase('en-US') !== executable.toLocaleLowerCase('en-US')) {
    throw systemError('EINVAL');
  }
  return executable;
}

function identityHelperError(error: unknown): PathContainmentError {
  const systemCode = safeSystemCode(error);
  return new PathContainmentError('Unable to establish path identity.', {
    cause: error,
    classification: 'identity_helper_unavailable',
    helper: 'powershell',
    ...(systemCode === undefined ? {} : { systemCode }),
  });
}

function safeSystemCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : undefined;
}

function systemError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error('Trusted helper is unavailable.'), { code });
}

function isContained(root: string, target: string): boolean {
  const relative = path.win32.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.win32.isAbsolute(relative));
}
