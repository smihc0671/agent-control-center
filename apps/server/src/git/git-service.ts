import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import type { ProjectRecord } from '../projects/project-service.js';

const execFileAsync = promisify(execFile);
const outputLimit = 64 * 1024;

export interface GitSummary {
  readonly state: 'available' | 'unavailable' | 'error';
  readonly branch?: string;
  readonly changedCount?: number;
  readonly latestCommit?: {
    readonly hash: string;
    readonly subject: string;
    readonly committedAt: string;
  };
  readonly message?: string;
}

export class GitReadService {
  readonly #gitExecutable: string;
  readonly #projects: {
    revalidateForOperation(id: string, authorized: boolean): Promise<ProjectRecord>;
  };
  readonly #run: GitRunner;

  constructor(
    gitExecutable: string,
    projects: {
      revalidateForOperation(id: string, authorized: boolean): Promise<ProjectRecord>;
    },
    run: GitRunner = execFileAsync,
  ) {
    validateExecutable(gitExecutable);
    this.#gitExecutable = gitExecutable;
    this.#projects = projects;
    this.#run = run;
  }

  async summary(projectId: string): Promise<GitSummary> {
    let project: ProjectRecord;
    try {
      project = await this.#projects.revalidateForOperation(projectId, true);
    } catch {
      return { state: 'unavailable', message: 'Project path could not be revalidated.' };
    }
    const cwd = project.gitRoot ?? project.canonicalRoot;
    try {
      const [branch, status, commit] = await Promise.all([
        this.#execute(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
        this.#execute(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
        this.#execute(cwd, ['log', '-1', '--format=%H%x00%s%x00%cI']),
      ]);
      return {
        state: 'available',
        branch: boundedText(branch.stdout.trim(), 255),
        changedCount: countStatusEntries(status.stdout),
        latestCommit: parseCommit(commit.stdout),
      };
    } catch {
      return { state: 'error', message: 'Git status is unavailable.' };
    }
  }

  #execute(cwd: string, arguments_: readonly string[]) {
    return this.#run(this.#gitExecutable, [...arguments_], {
      cwd,
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: outputLimit,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        SYSTEMROOT: process.env['SYSTEMROOT'] ?? String.raw`C:\Windows`,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'Never',
      },
    });
  }
}

type GitRunner = (
  file: string,
  arguments_: readonly string[],
  options: {
    readonly cwd: string;
    readonly windowsHide: true;
    readonly timeout: number;
    readonly maxBuffer: number;
    readonly encoding: 'utf8';
    readonly env: Readonly<Record<string, string>>;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

function countStatusEntries(value: string): number {
  if (Buffer.byteLength(value, 'utf8') > outputLimit)
    throw new Error('Git status output is too large.');
  if (value.length === 0) return 0;
  const entries = value.split('\0');
  if (entries.at(-1) === '') entries.pop();
  if (entries.length > 10_000) throw new Error('Git status entry count is too large.');
  return entries.length;
}

function parseCommit(value: string): NonNullable<GitSummary['latestCommit']> {
  const fields = value.trimEnd().split('\0');
  const [hash, subject, committedAt] = fields;
  if (
    fields.length !== 3 ||
    hash === undefined ||
    !/^[0-9a-f]{40,64}$/u.test(hash) ||
    subject === undefined ||
    committedAt === undefined ||
    !Number.isFinite(Date.parse(committedAt))
  ) {
    throw new Error('Git returned an invalid commit record.');
  }
  return { hash, subject: boundedText(subject, 512), committedAt };
}

function boundedText(value: string, maximum: number): string {
  if (value.length < 1 || value.length > maximum || value.includes('\0')) {
    throw new Error('Git returned invalid text.');
  }
  return value;
}

function validateExecutable(value: string): void {
  if (
    value.includes('\0') ||
    !path.win32.isAbsolute(value) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(value)
  ) {
    throw new Error('Git executable must be a fixed absolute local-drive path.');
  }
}
