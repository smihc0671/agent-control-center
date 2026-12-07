import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { loadConfig } from '../apps/server/src/config.js';

export async function retentionFixture() {
  const root = await mkdtemp(path.resolve('.tmp/retention-'));
  const backups = path.join(root, 'backups'),
    logs = path.join(root, 'logs');
  await mkdir(backups);
  await mkdir(logs);
  const database = openDatabase(path.join(root, 'fixture.sqlite'));
  applyMigrations(database);
  const policy = loadConfig({}).retention;
  const supervisor = { owns: () => false, canUnlockExecution: () => true };
  return {
    root,
    backups,
    logs,
    database,
    policy,
    supervisor,
    close: async () => {
      database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
