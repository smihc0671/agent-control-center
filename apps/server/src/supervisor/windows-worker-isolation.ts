import path from 'node:path';

import type { WindowsAlternateIdentity } from '@agent-control-center/platform-windows';

const workerAccountName = 'ACCWorker';

export interface WindowsWorkerIsolation {
  readonly alternateIdentity: WindowsAlternateIdentity;
  readonly sandboxRoot: string;
  readonly fixtureRoot: string;
  readonly scratchRoot: string;
  readonly profileRoot: string;
  readonly runtimeRoot: string;
  readonly controlRoot: string;
}

export function resolveWindowsWorkerIsolation(
  environment: NodeJS.ProcessEnv,
  input: {
    readonly required: boolean;
    readonly executablePath: string;
    readonly dataRoot: string;
  },
): WindowsWorkerIsolation | undefined {
  const sid = environment['ACC_WORKER_ACCOUNT_SID'];
  const credentialFilePath = environment['ACC_WORKER_CREDENTIAL_FILE'];
  const configuredRoot = environment['ACC_WORKER_SANDBOX_ROOT'];
  const supplied = [sid, credentialFilePath, configuredRoot].filter(
    (value) => value !== undefined,
  ).length;
  if (supplied === 0 && !input.required) return undefined;
  if (supplied !== 3)
    throw new Error('The complete Windows worker isolation configuration is required.');
  if (sid === undefined || credentialFilePath === undefined || configuredRoot === undefined) {
    throw new Error('The Windows worker isolation configuration is incomplete.');
  }

  const sandboxRoot = localPath(configuredRoot, 'ACC_WORKER_SANDBOX_ROOT');
  const controlRoot = path.win32.join(sandboxRoot, 'Control');
  const fixtureRoot = path.win32.join(sandboxRoot, 'Fixture');
  const scratchRoot = path.win32.join(sandboxRoot, 'Scratch');
  const profileRoot = path.win32.join(sandboxRoot, 'Profile');
  const runtimeRoot = path.win32.join(sandboxRoot, 'Runtime');
  const credential = localPath(credentialFilePath, 'ACC_WORKER_CREDENTIAL_FILE');
  if (!insideWindowsPath(controlRoot, input.dataRoot)) {
    throw new Error(
      'Isolated unattended controller data must be below the protected Control root.',
    );
  }
  if (!insideWindowsPath(controlRoot, credential)) {
    throw new Error('The protected worker credential must be below the protected Control root.');
  }
  if (!insideWindowsPath(runtimeRoot, input.executablePath)) {
    throw new Error('The isolated worker executable must be staged below the Runtime root.');
  }
  if (!/^S-1-(?:\d+-){1,14}\d+$/u.test(sid)) {
    throw new Error('ACC_WORKER_ACCOUNT_SID is invalid.');
  }
  return {
    alternateIdentity: {
      accountName: workerAccountName,
      accountSid: sid,
      credentialFilePath: credential,
    },
    sandboxRoot,
    fixtureRoot,
    scratchRoot,
    profileRoot,
    runtimeRoot,
    controlRoot,
  };
}

export function isolatedWorkerEnvironment(
  environment: NodeJS.ProcessEnv,
  executablePath: string,
  isolation: WindowsWorkerIsolation | undefined,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const systemRoot = environment['SystemRoot'] ?? process.env['SystemRoot'];
  if (systemRoot === undefined) throw new Error('SystemRoot is required for worker launch.');
  result['SystemRoot'] = systemRoot;
  if (isolation === undefined) {
    for (const key of ['PATH', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE']) {
      const value = environment[key];
      if (value !== undefined) result[key] = value;
    }
  } else {
    result['PATH'] =
      `${path.win32.dirname(executablePath)};${path.win32.join(systemRoot, 'System32')}`;
    result['TEMP'] = isolation.scratchRoot;
    result['TMP'] = isolation.scratchRoot;
    result['USERPROFILE'] = isolation.profileRoot;
    result['APPDATA'] = path.win32.join(isolation.profileRoot, 'AppData', 'Roaming');
    result['LOCALAPPDATA'] = path.win32.join(isolation.profileRoot, 'AppData', 'Local');
  }
  result['OPENCODE_DISABLE_PROJECT_CONFIG'] = 'true';
  result['OPENCODE_DISABLE_AUTOUPDATE'] = 'true';
  result['OPENCODE_DISABLE_MODELS_FETCH'] = 'true';
  result['OPENCODE_DISABLE_DEFAULT_PLUGINS'] = 'true';
  result['OPENCODE_DISABLE_CLAUDE_CODE'] = 'true';
  result['OPENCODE_CONFIG_CONTENT'] = JSON.stringify({
    share: 'disabled',
    autoupdate: false,
    enabled_providers: ['omniroute'],
    mcp: {},
    lsp: false,
    formatter: false,
  });
  return result;
}

function localPath(value: string, name: string): string {
  if (
    value.includes('\0') ||
    !/^[A-Za-z]:[\\/]/u.test(value) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(value)
  ) {
    throw new Error(`${name} must be an explicit absolute local-drive path.`);
  }
  return path.win32.normalize(value);
}

function insideWindowsPath(root: string, candidate: string): boolean {
  const relative = path.win32.relative(path.win32.normalize(root), path.win32.normalize(candidate));
  return relative.length > 0 && !relative.startsWith('..') && !path.win32.isAbsolute(relative);
}
