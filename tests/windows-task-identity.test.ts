import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'win32')(
  'verifies SID/SAM/XML bindings and rejects identity, registration and lookup races in isolated Windows fixtures',
  async () => {
    const { stdout, stderr } = await promisify(execFile)(
      path.join(
        process.env['SystemRoot'] ?? 'C:\\Windows',
        'System32/WindowsPowerShell/v1.0/powershell.exe',
      ),
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        path.resolve('tests/fixtures/task-identity-regressions.ps1'),
        '-Repository',
        process.cwd(),
      ],
      { timeout: 30000, windowsHide: true, maxBuffer: 64 * 1024 },
    );
    expect(stderr).toBe('');
    const results = JSON.parse(stdout) as { name: string; passed: boolean }[];
    expect(results.length).toBeGreaterThanOrEqual(50);
    expect(new Set(results.map((r) => r.name)).size).toBe(results.length);
    expect(results.filter((r) => !r.passed)).toEqual([]);
  },
  35000,
);
