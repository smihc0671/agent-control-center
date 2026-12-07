import { closeSync, openSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { EmergencyPersistenceMarker } from './safety-repository.js';

export class FileEmergencyPersistenceMarker implements EmergencyPersistenceMarker {
  readonly #filename: string;

  constructor(filename: string) {
    validateFilename(filename);
    this.#filename = filename;
  }

  markFailed(): void {
    const descriptor = openSync(this.#filename, 'w', 0o600);
    try {
      writeFileSync(descriptor, 'locked\n', { encoding: 'ascii', flush: true });
    } finally {
      closeSync(descriptor);
    }
  }

  clear(): void {
    try {
      unlinkSync(this.#filename);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  exists(): boolean {
    try {
      if (!statSync(this.#filename).isFile()) {
        throw new Error('Emergency persistence marker is not a regular file.');
      }
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
}

function validateFilename(filename: string): void {
  if (
    filename.includes('\0') ||
    !path.isAbsolute(filename) ||
    path.basename(filename) !== 'emergency-latch-failed'
  ) {
    throw new Error('Emergency persistence marker path is invalid.');
  }
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}
