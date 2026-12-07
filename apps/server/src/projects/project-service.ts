import { randomUUID } from 'node:crypto';

import type { PathIdentity } from '@agent-control-center/platform-windows';
import { authorizeExistingPath, revalidatePath } from '@agent-control-center/platform-windows';

import type { DatabaseConnection } from '../persistence/database.js';

export interface ProjectRecord {
  readonly id: string;
  readonly displayName: string;
  readonly userPath: string;
  readonly canonicalRoot: string;
  readonly allowedRoot: string;
  readonly rootIdentity: PathIdentity;
  readonly gitRoot?: string;
  readonly enabledAdapters: readonly string[];
  readonly version: number;
}

export interface ProjectPathService {
  authorize(root: string, target: string): Promise<{ readonly root: PathIdentity }>;
  revalidate(identity: PathIdentity): Promise<PathIdentity>;
}

const defaultPathService: ProjectPathService = {
  authorize: authorizeExistingPath,
  revalidate: revalidatePath,
};

export class ProjectService {
  readonly #database: DatabaseConnection;
  readonly #paths: ProjectPathService;

  constructor(database: DatabaseConnection, paths: ProjectPathService = defaultPathService) {
    this.#database = database;
    this.#paths = paths;
  }

  async create(input: {
    readonly authorized: boolean;
    readonly displayName: string;
    readonly path: string;
    readonly enabledAdapters: readonly string[];
    readonly occurredAt: string;
    readonly gitRoot?: string;
    readonly expectedRootIdentity?: PathIdentity;
  }): Promise<ProjectRecord> {
    requireAuthorized(input.authorized);
    validateInput(input.displayName, input.enabledAdapters);
    const authorizedPath = await this.#paths.authorize(input.path, input.path);
    if (
      input.expectedRootIdentity !== undefined &&
      !sameIdentity(authorizedPath.root, input.expectedRootIdentity)
    ) {
      throw new Error('Project root identity changed before registration.');
    }
    const id = randomUUID();
    this.#database.run(
      `INSERT INTO projects (
        id, display_name, user_path, canonical_root, allowed_root, volume_serial,
        root_file_id, git_root, enabled_adapters_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.displayName.trim(),
      input.path,
      authorizedPath.root.canonicalPath,
      authorizedPath.root.canonicalPath,
      authorizedPath.root.volumeSerial,
      authorizedPath.root.fileId,
      input.gitRoot ?? null,
      JSON.stringify([...new Set(input.enabledAdapters)]),
      input.occurredAt,
      input.occurredAt,
    );
    return this.getRequired(id, true);
  }

  list(authorized: boolean): ProjectRecord[] {
    requireAuthorized(authorized);
    return this.#database
      .all('SELECT * FROM projects ORDER BY display_name, id')
      .map((row) => mapProject(row as ProjectRow));
  }

  async update(input: {
    readonly authorized: boolean;
    readonly id: string;
    readonly expectedVersion: number;
    readonly displayName: string;
    readonly path: string;
    readonly enabledAdapters: readonly string[];
    readonly occurredAt: string;
  }): Promise<ProjectRecord> {
    requireAuthorized(input.authorized);
    validateInput(input.displayName, input.enabledAdapters);
    const authorizedPath = await this.#paths.authorize(input.path, input.path);
    this.#database.run(
      `UPDATE projects SET display_name = ?, user_path = ?, canonical_root = ?, allowed_root = ?,
       volume_serial = ?, root_file_id = ?, enabled_adapters_json = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?`,
      input.displayName.trim(),
      input.path,
      authorizedPath.root.canonicalPath,
      authorizedPath.root.canonicalPath,
      authorizedPath.root.volumeSerial,
      authorizedPath.root.fileId,
      JSON.stringify([...new Set(input.enabledAdapters)]),
      input.occurredAt,
      input.id,
      input.expectedVersion,
    );
    const updated = this.getRequired(input.id, true);
    if (updated.version !== input.expectedVersion + 1) throw new Error('Project version conflict.');
    return updated;
  }

  async revalidateForOperation(id: string, authorized: boolean): Promise<ProjectRecord> {
    requireAuthorized(authorized);
    const project = this.getRequired(id, true);
    const current = await this.#paths.revalidate(project.rootIdentity);
    if (
      current.canonicalPath.toLocaleLowerCase('en-US') !==
      project.allowedRoot.toLocaleLowerCase('en-US')
    ) {
      throw new Error('Project root no longer matches its allowed root.');
    }
    return project;
  }

  getRequired(id: string, authorized: boolean): ProjectRecord {
    requireAuthorized(authorized);
    const row = this.#database.get('SELECT * FROM projects WHERE id = ?', id);
    if (row === undefined) throw new Error('Project not found.');
    return mapProject(row as ProjectRow);
  }
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
  return (
    left.volumeSerial === right.volumeSerial &&
    left.fileId === right.fileId &&
    left.canonicalPath.toLocaleLowerCase('en-US') === right.canonicalPath.toLocaleLowerCase('en-US')
  );
}

interface ProjectRow {
  readonly id: string;
  readonly display_name: string;
  readonly user_path: string;
  readonly canonical_root: string;
  readonly allowed_root: string;
  readonly volume_serial: number;
  readonly root_file_id: string;
  readonly git_root: string | null;
  readonly enabled_adapters_json: string;
  readonly version: number;
}

function mapProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    displayName: row.display_name,
    userPath: row.user_path,
    canonicalRoot: row.canonical_root,
    allowedRoot: row.allowed_root,
    rootIdentity: {
      canonicalPath: row.canonical_root,
      volumeSerial: row.volume_serial,
      fileId: row.root_file_id,
    },
    enabledAdapters: JSON.parse(row.enabled_adapters_json) as string[],
    version: row.version,
    ...(row.git_root === null ? {} : { gitRoot: row.git_root }),
  };
}

function validateInput(displayName: string, enabledAdapters: readonly string[]): void {
  if (displayName.trim().length < 1 || displayName.trim().length > 100) {
    throw new Error('Project display name must be between 1 and 100 characters.');
  }
  if (enabledAdapters.length < 1 || enabledAdapters.some((adapter) => adapter !== 'opencode')) {
    throw new Error('Only the validated OpenCode adapter may be enabled.');
  }
}

function requireAuthorized(authorized: boolean): void {
  if (!authorized) throw new Error('Project operation is not authorized.');
}
