import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { StartupDiagnosticError } from '../startup-diagnostics.js';

/** Recheck the protected deployment before password/SQLite access, not merely in the launcher. */
export async function assertProductionLaunch(
  environment: NodeJS.ProcessEnv,
  isolated: boolean,
): Promise<boolean> {
  if (isolated) return false;
  const file = environment['ACC_DEPLOYMENT_FILE'];
  const digest = environment['ACC_DEPLOYMENT_SHA256'];
  if (
    process.platform !== 'win32' ||
    file === undefined ||
    !/^[a-f0-9]{64}$/u.test(digest ?? '') ||
    environment['ACC_LIFECYCLE_PIPE'] === undefined ||
    environment['ACC_LIFECYCLE_TOKEN'] === undefined
  ) {
    throw new StartupDiagnosticError(
      'Production manual startup requires a pinned owned deployment.',
    );
  }
  const root = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/[\\/]$/u, '');
  const systemRoot = environment['SystemRoot'];
  if (systemRoot === undefined || !/^[A-Za-z]:\\Windows$/iu.test(systemRoot))
    throw new StartupDiagnosticError('Trusted PowerShell is unavailable.');
  const shell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  if ((await realpath(shell)).toLowerCase() !== shell.toLowerCase())
    throw new StartupDiagnosticError('Trusted PowerShell is unavailable.');
  const keys = [
    'ACC_HOST',
    'ACC_PORT',
    'ACC_DATA_DIR',
    'ACC_OWNER_PASSWORD_FILE',
    'ACC_OPENCODE_EXECUTABLE',
    'ACC_OPENCODE_MODEL',
    'ACC_MANUAL_PROJECT_PATH',
    'ACC_MANUAL_PROJECT_NAME',
    'ACC_PUBLIC_ORIGIN',
    'ACC_WEB_ROOT',
  ].sort();
  const binding = createHash('sha256')
    .update(keys.map((key) => `${key}=${environment[key] ?? ''}`).join('\0'))
    .digest('hex');
  try {
    const result = await promisify(execFile)(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        path.join(root, 'tools/windows-autostart/Test-AccDeployment.ps1'),
        '-DeploymentFile',
        file,
        '-DeploymentSha256',
        digest ?? '',
        '-ExpectedNode',
        process.execPath,
        '-ExpectedSourceRoot',
        root,
        '-EnvironmentBinding',
        binding,
      ],
      {
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 16 * 1024,
        env: {
          SystemRoot: systemRoot,
          TEMP: environment['TEMP'],
          TMP: environment['TMP'],
          PATH: `${systemRoot}\\System32;${systemRoot}`,
        },
      },
    );
    if (result.stdout.trim() === 'acc_preflight_verified held') return true;
    if (result.stdout.trim() !== 'acc_preflight_verified open')
      throw new Error('Preflight refused.');
    return false;
  } catch {
    // Never propagate PowerShell diagnostics/configuration into backend logs.
    throw new StartupDiagnosticError(
      'Production deployment preflight failed. No database was opened.',
    );
  }
}
