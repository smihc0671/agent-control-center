import { appendFile, mkdir, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';

import { sanitizeLogFields } from './redaction.js';
import { ManagedFiles, ordinaryPath } from '../retention/managed-files.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LoggerOptions {
  readonly directory: string;
  readonly maxFieldBytes: number;
  readonly maxRecordBytes: number;
  readonly retentionDays: number;
  readonly retentionBytes: number;
  readonly now?: () => Date;
}

export class StructuredLogger {
  readonly #options: LoggerOptions;
  readonly #now: () => Date;
  readonly #files: ManagedFiles;
  #pending: Promise<void> = Promise.resolve();

  constructor(options: LoggerOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.#files = new ManagedFiles(path.resolve(options.directory));
  }

  async log(
    level: LogLevel,
    message: string,
    correlationId: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    if (!/^[A-Za-z0-9_-]{16,128}$/u.test(correlationId)) {
      throw new Error('A valid correlation ID is required for operational logs.');
    }
    const timestamp = this.#now();
    const safeFields = sanitizeLogFields(fields, {
      maxDepth: 5,
      maxFields: 50,
      maxFieldBytes: this.#options.maxFieldBytes,
    });
    const record = {
      timestamp: timestamp.toISOString(),
      level,
      message: sanitizeLogFields(
        { message },
        {
          maxDepth: 1,
          maxFields: 1,
          maxFieldBytes: this.#options.maxFieldBytes,
        },
      )['message'],
      correlationId,
      fields: safeFields,
    };
    let serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized, 'utf8') > this.#options.maxRecordBytes) {
      serialized = JSON.stringify({
        timestamp: record.timestamp,
        level,
        message: record.message,
        correlationId,
        fields: { truncated: true },
      });
    }

    await this.#serialize(async () => {
      await mkdir(this.#options.directory, { recursive: true, mode: 0o700 });
      await this.#files.verifyRoot();
      const fileName = `operational-${record.timestamp.slice(0, 10)}.ndjson`;
      const file = path.join(this.#options.directory, fileName);
      let bytes = 0;
      try {
        const metadata = await lstat(file);
        await ordinaryPath(file);
        if (!metadata.isFile() || metadata.nlink !== 1)
          throw new Error('Operational log type/link refused.');
        bytes = metadata.size;
      } catch (cause) {
        if (
          typeof cause !== 'object' ||
          cause === null ||
          (cause as { code?: unknown }).code !== 'ENOENT'
        )
          throw cause;
      }
      if (bytes + Buffer.byteLength(serialized, 'utf8') + 1 > this.#options.retentionBytes)
        throw new Error('Operational log quota requires attention.');
      await appendFile(file, `${serialized}\n`, { encoding: 'utf8', mode: 0o600 });
    });
  }

  async enforceRetention(): Promise<void> {
    await this.#serialize(() => this.#enforceRetention());
  }

  #serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.#pending.then(operation);
    this.#pending = next.catch(() => undefined);
    return next;
  }

  async #enforceRetention(): Promise<void> {
    await mkdir(this.#options.directory, { recursive: true, mode: 0o700 });
    const cutoff = this.#now().getTime() - this.#options.retentionDays * 86_400_000;
    const files = [];
    for (const name of await readdir(this.#options.directory)) {
      if (!/^operational-\d{4}-\d{2}-\d{2}\.ndjson$/u.test(name)) continue;
      const filePath = path.join(this.#options.directory, name);
      await ordinaryPath(filePath);
      const metadata = await lstat(filePath);
      if (!metadata.isFile() || metadata.nlink !== 1)
        throw new Error('Operational log type/link refused.');
      files.push({ name, modified: metadata.mtimeMs, size: metadata.size });
    }

    let retainedBytes = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files.sort((left, right) => left.modified - right.modified)) {
      if (file.modified >= cutoff && retainedBytes <= this.#options.retentionBytes) break;
      if (file.name === `operational-${this.#now().toISOString().slice(0, 10)}.ndjson`) continue;
      await this.#files.remove(file.name, await this.#files.inspect(file.name));
      retainedBytes -= file.size;
    }
    if (retainedBytes > this.#options.retentionBytes)
      throw new Error('Operational log quota requires attention.');
  }
}
