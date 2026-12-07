import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export interface DataDirectories {
  readonly root: string;
  readonly database: string;
  readonly logs: string;
  readonly backups: string;
}

export class DataDirectoryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DataDirectoryError';
  }
}

export async function initializeDataDirectories(root: string): Promise<DataDirectories> {
  const normalizedRoot = validateRoot(root);
  const directories: DataDirectories = {
    root: normalizedRoot,
    database: path.win32.join(normalizedRoot, 'database'),
    logs: path.win32.join(normalizedRoot, 'logs'),
    backups: path.win32.join(normalizedRoot, 'backups'),
  };

  const managedDirectories = [
    directories.root,
    directories.database,
    directories.logs,
    directories.backups,
  ];
  for (const directory of managedDirectories) {
    await createAndVerifyDirectory(directory);
  }

  return directories;
}

function validateRoot(root: string): string {
  if (root.includes('\0')) throw new DataDirectoryError('Data root contains a null byte.');
  const normalized = path.win32.normalize(root);
  if (!/^[A-Za-z]:\\[^\\]/u.test(normalized)) {
    throw new DataDirectoryError('Data root must be an absolute local Windows drive path.');
  }
  if (normalized.startsWith('\\\\') || normalized.startsWith('\\\\?\\')) {
    throw new DataDirectoryError('UNC and device data roots are not allowed.');
  }
  return normalized;
}

async function createAndVerifyDirectory(directory: string): Promise<void> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new DataDirectoryError(`Data path is not a regular directory: ${directory}`);
    }

    const finalPath = path.win32.normalize(await realpath(directory));
    if (finalPath.toLocaleLowerCase('en-US') !== directory.toLocaleLowerCase('en-US')) {
      throw new DataDirectoryError(
        `Data path resolves through an alias or reparse point: ${directory}`,
      );
    }
  } catch (error) {
    if (error instanceof DataDirectoryError) throw error;
    throw new DataDirectoryError(`Unable to initialize data directory: ${directory}`, {
      cause: error,
    });
  }
}
