import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNativeModelRoute } from '@agent-control-center/core';
import type { openDatabase } from '../persistence/database.js';
import type { SessionRepository } from '../sessions/session-repository.js';
import type { createHttpApp } from '../http/app.js';
import { StartupDiagnosticError } from '../startup-diagnostics.js';

/** An explicit fixture mode, never a production path/profile/provider fallback. */
export async function validateIsolatedManual(environment: NodeJS.ProcessEnv): Promise<boolean> {
  const value = environment['ACC_ISOLATED_TEST_ROOT'];
  if (value === undefined) return false;
  const testRoot = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)), '.tmp');
  for (const filename of [
    testRoot,
    value,
    requiredLocalPath(environment, 'ACC_MANUAL_PROJECT_PATH'),
    requiredLocalPath(environment, 'ACC_OWNER_PASSWORD_FILE'),
  ]) {
    const actual = await realpath(filename);
    const relative = path.relative(testRoot, actual);
    if (
      actual.toLowerCase() !== path.resolve(filename).toLowerCase() ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new StartupDiagnosticError(
        'Isolated manual paths must remain inside repository test storage.',
      );
    }
  }
  if (
    path.resolve(value).toLowerCase() !==
      path.resolve(environment['ACC_DATA_DIR'] ?? '').toLowerCase() ||
    path.resolve(environment['ACC_OPENCODE_EXECUTABLE'] ?? '').toLowerCase() !==
      process.execPath.toLowerCase() ||
    Number(environment['ACC_PORT'] ?? '43127') === 43127
  )
    throw new StartupDiagnosticError('Invalid isolated manual binding.');
  return true;
}

export function manualOpenCodeEnvironment(
  environment: NodeJS.ProcessEnv,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const key of [
    'SystemRoot',
    'PATH',
    'TEMP',
    'TMP',
    'APPDATA',
    'LOCALAPPDATA',
    'USERPROFILE',
  ]) {
    const value = environment[key] ?? process.env[key];
    if (value !== undefined) result[key] = value;
  }
  result['OPENCODE_DISABLE_AUTOUPDATE'] = 'true';
  result['OPENCODE_DISABLE_MODELS_FETCH'] = 'true';
  return result;
}

export function registerStaticWeb(app: ReturnType<typeof createHttpApp>, root: string): void {
  app.get('/', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(await readFile(path.join(root, 'index.html'))),
  );
  app.get('/assets/:asset', async (request, reply) => {
    const asset = (request.params as { asset: string }).asset;
    if (!/^[A-Za-z0-9._-]+$/u.test(asset)) return reply.code(404).send();
    const extension = path.extname(asset);
    const type =
      extension === '.js'
        ? 'text/javascript'
        : extension === '.css'
          ? 'text/css'
          : 'application/octet-stream';
    return reply.type(type).send(await readFile(path.join(root, 'assets', asset)));
  });
  for (const asset of ['manifest.webmanifest', 'service-worker.js']) {
    app.get(`/${asset}`, async (_request, reply) =>
      reply.send(await readFile(path.join(root, asset))),
    );
  }
  app.get('/icons/:asset', async (request, reply) => {
    const asset = (request.params as { asset: string }).asset;
    if (!/^[A-Za-z0-9._-]+\.svg$/u.test(asset)) return reply.code(404).send();
    return reply.type('image/svg+xml').send(await readFile(path.join(root, 'icons', asset)));
  });
}

export function publicSession(session: ReturnType<SessionRepository['list']>[number]) {
  const nativeModel = resolveNativeModelRoute(session.modelId);
  return {
    id: session.id,
    projectId: session.projectId,
    adapterType: session.adapterType,
    ...(session.modelId === undefined ? {} : { modelId: session.modelId }),
    ...(nativeModel === undefined
      ? {}
      : { configuredNativeModel: `${nativeModel.providerId}/${nativeModel.modelId}` }),
    state: session.state,
    controlStatus: session.controlStatus,
    retryCount: session.retryCount,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    version: session.version,
  };
}

export function currentCredentialVersion(database: ReturnType<typeof openDatabase>): number {
  const row = database.get(
    'SELECT credential_version FROM owner_credentials WHERE singleton = 1',
  ) as { credential_version: number } | undefined;
  if (row === undefined) throw new Error('Owner credential enrollment failed.');
  return row.credential_version;
}

export function liveUnattendedWorkExists(database: ReturnType<typeof openDatabase>): boolean {
  return (
    database.get(
      `SELECT 1 FROM unattended_tasks
       WHERE state IN (
         'starting_worker','running','waiting_for_approval','checkpoint_requested',
         'checkpointing','stopping_worker','attention_required'
       ) LIMIT 1`,
    ) !== undefined
  );
}

export function cookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined || header.length > 8192) return undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return undefined;
}

export function requiredLocalPath(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (
    value === undefined ||
    value.includes('\0') ||
    !/^[A-Za-z]:[\\/]/u.test(value) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(value)
  ) {
    throw new StartupDiagnosticError(`${name} must be an explicit absolute local-drive path.`);
  }
  return path.win32.normalize(value);
}

export function requiredModel(value: string | undefined): string {
  if (value === undefined || !/^[A-Za-z0-9._:/-]{1,200}$/u.test(value)) {
    throw new StartupDiagnosticError(
      'ACC_OPENCODE_MODEL must be an explicit approved OmniRoute model.',
    );
  }
  return value;
}

export function requiredHttpsOrigin(value: string | undefined): string {
  if (value === undefined || value.length > 512 || value.includes('\0')) {
    throw new StartupDiagnosticError(
      'ACC_PUBLIC_ORIGIN must be the private Tailscale HTTPS origin.',
    );
  }
  let origin: URL;
  try {
    origin = new URL(value);
  } catch (cause) {
    throw new StartupDiagnosticError('ACC_PUBLIC_ORIGIN must be an exact HTTPS origin.', {
      cause,
    });
  }
  if (
    origin.protocol !== 'https:' ||
    origin.origin !== value ||
    origin.username ||
    origin.password
  ) {
    throw new StartupDiagnosticError('ACC_PUBLIC_ORIGIN must be an exact HTTPS origin.');
  }
  return origin.origin;
}

export function requiredDisplayName(value: string): string {
  const result = value.trim();
  if (result.length < 1 || result.length > 100 || result.includes('\0')) {
    throw new StartupDiagnosticError('ACC_MANUAL_PROJECT_NAME is invalid.');
  }
  return result;
}

export async function loadOwnerPassword(environment: NodeJS.ProcessEnv): Promise<string> {
  const passwordFile = requiredLocalPath(environment, 'ACC_OWNER_PASSWORD_FILE');
  if (!path.win32.isAbsolute(passwordFile)) {
    throw new StartupDiagnosticError(
      'ACC_OWNER_PASSWORD_FILE must be an absolute local-drive path.',
    );
  }
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(passwordFile);
  } catch (cause) {
    throw new StartupDiagnosticError('ACC_OWNER_PASSWORD_FILE could not be opened.', { cause });
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new StartupDiagnosticError('ACC_OWNER_PASSWORD_FILE must be a regular local file.');
  }
  let finalPath: string;
  try {
    finalPath = path.win32.normalize(await realpath(passwordFile));
  } catch (cause) {
    throw new StartupDiagnosticError('ACC_OWNER_PASSWORD_FILE identity could not be verified.', {
      cause,
    });
  }
  if (finalPath.toLocaleLowerCase('en-US') !== passwordFile.toLocaleLowerCase('en-US')) {
    throw new StartupDiagnosticError(
      'ACC_OWNER_PASSWORD_FILE must not resolve through an alias or reparse point.',
    );
  }
  let value: string;
  try {
    value = (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/u, '');
  } catch (cause) {
    throw new StartupDiagnosticError('ACC_OWNER_PASSWORD_FILE could not be read.', { cause });
  }
  if (Buffer.byteLength(value, 'utf8') < 16 || value.includes('\0')) {
    throw new StartupDiagnosticError(
      'ACC_OWNER_PASSWORD_FILE must contain at least 16 UTF-8 bytes.',
    );
  }
  return value;
}

export function resolveManualWebRoot(value: string | undefined): string {
  if (value === undefined) return fileURLToPath(new URL('../../../web/dist', import.meta.url));
  return requiredLocalPath({ ACC_WEB_ROOT: value }, 'ACC_WEB_ROOT');
}

export async function requireRegularFile(filename: string, name: string): Promise<void> {
  let metadata: Awaited<ReturnType<typeof stat>>;
  try {
    metadata = await stat(filename);
  } catch (cause) {
    throw new StartupDiagnosticError(`${name} must identify an existing regular file.`, { cause });
  }
  if (!metadata.isFile()) {
    throw new StartupDiagnosticError(`${name} must identify an existing regular file.`);
  }
}

export async function requireDirectory(directory: string, name: string): Promise<void> {
  let metadata: Awaited<ReturnType<typeof stat>>;
  try {
    metadata = await stat(directory);
  } catch (cause) {
    throw new StartupDiagnosticError(`${name} must identify an existing directory.`, { cause });
  }
  if (!metadata.isDirectory()) {
    throw new StartupDiagnosticError(`${name} must identify an existing directory.`);
  }
}
