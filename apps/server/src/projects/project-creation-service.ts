import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { PathIdentity } from '@agent-control-center/platform-windows';
import { authorizeExistingPath, revalidatePath } from '@agent-control-center/platform-windows';

import type { ProjectRecord, ProjectService } from './project-service.js';

export const trustedProjectRoot = String.raw`F:\Projects`;

export type ProjectCreationErrorCode = 'invalid_name' | 'conflict' | 'unavailable';

export class ProjectCreationError extends Error {
  readonly code: ProjectCreationErrorCode;

  constructor(code: ProjectCreationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProjectCreationError';
    this.code = code;
  }
}

interface ProjectCreationPaths {
  authorize(
    root: string,
    target: string,
  ): Promise<{ readonly root: PathIdentity; readonly target: PathIdentity }>;
  revalidate(identity: PathIdentity): Promise<PathIdentity>;
}

const defaultPaths: ProjectCreationPaths = {
  authorize: authorizeExistingPath,
  revalidate: revalidatePath,
};

export class ProjectCreationService {
  readonly #projects: Pick<ProjectService, 'create' | 'revalidateForOperation'>;
  readonly #root: string;
  readonly #paths: ProjectCreationPaths;
  readonly #mkdir: typeof mkdir;
  readonly #diagnose: (
    classification: string,
    fields: Readonly<Record<string, string>>,
  ) => Promise<void>;

  constructor(
    projects: Pick<ProjectService, 'create' | 'revalidateForOperation'>,
    options: {
      readonly root?: string;
      readonly paths?: ProjectCreationPaths;
      readonly mkdir?: typeof mkdir;
      readonly diagnose?: (
        classification: string,
        fields: Readonly<Record<string, string>>,
      ) => Promise<void>;
    } = {},
  ) {
    this.#projects = projects;
    this.#root = path.win32.resolve(options.root ?? trustedProjectRoot);
    this.#paths = options.paths ?? defaultPaths;
    this.#mkdir = options.mkdir ?? mkdir;
    this.#diagnose = options.diagnose ?? (() => Promise.resolve());
  }

  root(): string {
    return this.#root;
  }

  async create(input: {
    readonly authorized: boolean;
    readonly name: unknown;
    readonly occurredAt: string;
  }): Promise<ProjectRecord> {
    if (!input.authorized) {
      throw new ProjectCreationError('unavailable', 'Project creation is not authorized.');
    }
    const name = validateProjectName(input.name);
    const candidate = path.win32.join(this.#root, name);
    if (!isDirectChild(this.#root, candidate)) {
      throw new ProjectCreationError('invalid_name', 'Enter a valid project name.');
    }

    let rootIdentity: PathIdentity;
    try {
      rootIdentity = (await this.#paths.authorize(this.#root, this.#root)).root;
    } catch (error) {
      const helperFailure = identityHelperFailure(error);
      if (helperFailure !== undefined) {
        await this.#diagnose('trusted_project_root_identity_helper_unavailable', {
          helper: helperFailure.helper,
          ...(helperFailure.systemCode === undefined
            ? {}
            : { systemCode: helperFailure.systemCode }),
        }).catch(() => undefined);
      }
      throw new ProjectCreationError('unavailable', 'The trusted project root is unavailable.', {
        cause: error,
      });
    }

    try {
      await this.#mkdir(candidate, { recursive: false });
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new ProjectCreationError('conflict', 'Project already exists.', { cause: error });
      }
      throw new ProjectCreationError('unavailable', 'The project directory could not be created.', {
        cause: error,
      });
    }

    try {
      const authorized = await this.#paths.authorize(this.#root, candidate);
      if (
        !sameIdentity(rootIdentity, authorized.root) ||
        !isCanonicalDirectChild(authorized.root.canonicalPath, authorized.target.canonicalPath)
      ) {
        throw new Error('Created project is not a direct child of the trusted root.');
      }
      const project = await this.#projects.create({
        authorized: true,
        displayName: name,
        path: authorized.target.canonicalPath,
        enabledAdapters: ['opencode'],
        occurredAt: input.occurredAt,
        expectedRootIdentity: authorized.target,
      });
      const currentRoot = await this.#paths.revalidate(rootIdentity);
      if (!sameIdentity(rootIdentity, currentRoot)) {
        throw new Error('Trusted project root changed during registration.');
      }
      await this.#projects.revalidateForOperation(project.id, true);
      return project;
    } catch (error) {
      throw new ProjectCreationError(
        isProjectConflict(error) ? 'conflict' : 'unavailable',
        isProjectConflict(error)
          ? 'Project already exists.'
          : 'The created directory could not be registered safely.',
        { cause: error },
      );
    }
  }
}

function identityHelperFailure(
  error: unknown,
): { readonly helper: 'powershell'; readonly systemCode?: string } | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('classification' in error) ||
    error.classification !== 'identity_helper_unavailable' ||
    !('helper' in error) ||
    error.helper !== 'powershell'
  ) {
    return undefined;
  }
  const systemCode = 'systemCode' in error ? error.systemCode : undefined;
  return {
    helper: 'powershell',
    ...(typeof systemCode === 'string' && /^[A-Z0-9_]{1,32}$/u.test(systemCode)
      ? { systemCode }
      : {}),
  };
}

export function validateProjectName(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) invalidName();
  if (value !== value.trim()) invalidName();
  const name = value.trim();
  let hasControlCharacter = false;
  for (let index = 0; index < name.length; index += 1) {
    if (name.charCodeAt(index) <= 0x1f) hasControlCharacter = true;
  }
  if (
    name.length < 1 ||
    name.length > 100 ||
    name === '.' ||
    name === '..' ||
    /[<>:"/\\|?*]/u.test(name) ||
    hasControlCharacter ||
    /[. ]$/u.test(name) ||
    path.win32.isAbsolute(name) ||
    path.win32.basename(name) !== name ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu.test(name)
  ) {
    invalidName();
  }
  return name;
}

function invalidName(): never {
  throw new ProjectCreationError(
    'invalid_name',
    'Use one Windows folder name without paths, reserved characters, or a trailing dot or space.',
  );
}

function isDirectChild(root: string, candidate: string): boolean {
  const relative = path.win32.relative(root, candidate);
  return (
    relative.length > 0 &&
    !relative.startsWith('..') &&
    !path.win32.isAbsolute(relative) &&
    !relative.includes('\\') &&
    !relative.includes('/')
  );
}

function isCanonicalDirectChild(root: string, candidate: string): boolean {
  return samePath(path.win32.dirname(candidate), root) && isDirectChild(root, candidate);
}

function samePath(left: string, right: string): boolean {
  return (
    path.win32.normalize(left).toLocaleLowerCase('en-US') ===
    path.win32.normalize(right).toLocaleLowerCase('en-US')
  );
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
  return (
    left.volumeSerial === right.volumeSerial &&
    left.fileId === right.fileId &&
    samePath(left.canonicalPath, right.canonicalPath)
  );
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'EEXIST'
  );
}

function isProjectConflict(error: unknown): boolean {
  return error instanceof Error && /unique|constraint|already exists/iu.test(error.message);
}
