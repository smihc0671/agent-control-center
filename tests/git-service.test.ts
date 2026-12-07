import { describe, expect, it, vi } from 'vitest';

import { GitReadService } from '../apps/server/src/git/git-service.js';

const project = {
  id: 'project_1',
  displayName: 'Fixture',
  userPath: String.raw`F:\Projects\Fixture`,
  canonicalRoot: String.raw`F:\Projects\Fixture`,
  allowedRoot: String.raw`F:\Projects\Fixture`,
  rootIdentity: { canonicalPath: String.raw`F:\Projects\Fixture`, volumeSerial: 1, fileId: '1:2' },
  enabledAdapters: ['opencode'],
  version: 1,
};

describe('GitReadService', () => {
  it('uses only fixed read-only argument arrays with bounded noninteractive execution', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: 'main\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '?? hostile\nname\0 M normal.ts\0', stderr: '' })
      .mockResolvedValueOnce({
        stdout: `${'a'.repeat(40)}\0Latest safe subject\0` + '2026-09-22T00:00:00.000Z\n',
        stderr: '',
      });
    const service = new GitReadService(
      String.raw`C:\Program Files\Git\cmd\git.exe`,
      { revalidateForOperation: vi.fn(() => Promise.resolve(project)) },
      run,
    );
    await expect(service.summary(project.id)).resolves.toMatchObject({
      state: 'available',
      branch: 'main',
      changedCount: 2,
      latestCommit: { subject: 'Latest safe subject' },
    });
    expect(run.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
      ['log', '-1', '--format=%H%x00%s%x00%cI'],
    ]);
    expect(run.mock.calls[0]?.[2]).toMatchObject({
      cwd: project.canonicalRoot,
      timeout: 5_000,
      maxBuffer: 65_536,
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    });
  });

  it('returns unavailable or error without leaking failures', async () => {
    const unavailable = new GitReadService(
      String.raw`C:\Git\git.exe`,
      { revalidateForOperation: vi.fn(() => Promise.reject(new Error('sensitive path'))) },
      vi.fn(),
    );
    await expect(unavailable.summary(project.id)).resolves.toEqual({
      state: 'unavailable',
      message: 'Project path could not be revalidated.',
    });
    const failed = new GitReadService(
      String.raw`C:\Git\git.exe`,
      { revalidateForOperation: vi.fn(() => Promise.resolve(project)) },
      vi.fn(() => Promise.reject(new Error('sensitive git output'))),
    );
    await expect(failed.summary(project.id)).resolves.toEqual({
      state: 'error',
      message: 'Git status is unavailable.',
    });
  });

  it('rejects relative and network executable paths', () => {
    const projects = { revalidateForOperation: vi.fn(() => Promise.resolve(project)) };
    expect(() => new GitReadService('git.exe', projects)).toThrow(/fixed absolute/u);
    expect(() => new GitReadService(String.raw`\\server\git.exe`, projects)).toThrow(
      /fixed absolute/u,
    );
  });
});
