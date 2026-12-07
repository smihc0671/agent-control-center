import type { AppConfig } from '../config.js';
import { openDatabase, type DatabaseConnection } from '../persistence/database.js';
import { observeStorageFailures } from '../persistence/storage-errors.js';
import { StorageGate } from '../retention/storage-gate.js';
import type { ProcessSupervisor } from '../sessions/process-supervisor.js';
import { DatabaseRetention } from '../retention/database-retention.js';
import { ManagedBackups } from '../retention/managed-backups.js';
import { RetentionService } from '../retention/retention-service.js';

export function openManualDatabase(filename: string) {
  const storageGate = new StorageGate();
  const database = observeStorageFailures(openDatabase(filename), () => {
    storageGate.markWriteFailure();
  });
  return { database, storageGate };
}

export function createManualRetention(input: {
  readonly database: DatabaseConnection;
  readonly directories: { readonly root: string; readonly backups: string };
  readonly gate: StorageGate;
  readonly policy: AppConfig['retention'];
  readonly supervisor: ProcessSupervisor;
  readonly quiesce: (id: string) => Promise<void>;
  readonly revokeStream: (id: string) => void;
  readonly logs: () => Promise<void>;
  readonly held: boolean;
}) {
  return new RetentionService({
    ...input,
    root: input.directories.root,
    records: new DatabaseRetention(input.database, input.policy, input),
    backups: new ManagedBackups(input.database, input.directories.backups, input.policy),
  });
}
