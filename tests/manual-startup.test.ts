import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { runEntrypoint } from '../apps/server/src/index.js';
import { resolveManualWebRoot } from '../apps/server/src/manual/run-manual-control-center.js';
import {
  formatStartupFailure,
  StartupDiagnosticError,
} from '../apps/server/src/startup-diagnostics.js';

describe('manual startup', () => {
  it('resolves the default web build independently of the workspace working directory', () => {
    const workspaceWorkingDirectory = path.resolve('apps', 'server');
    const formerBadDefault = path.resolve(workspaceWorkingDirectory, 'apps', 'web', 'dist');
    const expected = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

    expect(resolveManualWebRoot(undefined)).toBe(expected);
    expect(resolveManualWebRoot(undefined)).not.toBe(formerBadDefault);
  });

  it('preserves an explicit absolute local web root', () => {
    expect(resolveManualWebRoot(String.raw`F:\ACC Web\dist`)).toBe(String.raw`F:\ACC Web\dist`);
  });

  it('returns failure and writes a useful curated startup diagnostic', async () => {
    const write = vi.fn<(message: string) => void>();
    const exitCode = await runEntrypoint(
      () => Promise.reject(new StartupDiagnosticError('ACC_WEB_ROOT must identify a directory.')),
      write,
    );

    expect(exitCode).toBe(1);
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(
      'Agent Control Center startup failed: ACC_WEB_ROOT must identify a directory.\n',
    );
  });

  it('does not expose arbitrary rejection text in startup diagnostics', () => {
    const seededSecret = 'seeded-startup-secret-value';
    const diagnostic = formatStartupFailure(new Error(`transport failed: ${seededSecret}`));
    const nonErrorDiagnostic = formatStartupFailure(seededSecret);

    expect(diagnostic).toContain('unexpected initialization error');
    expect(diagnostic).not.toContain(seededSecret);
    expect(nonErrorDiagnostic).not.toContain(seededSecret);
  });
});
