import type { Migration } from './migrations.js';

export const retentionMigration: Migration = {
  version: 20,
  name: 'retention_and_managed_backup_catalog',
  sql: `
    ALTER TABLE managed_sessions ADD COLUMN content_redacted_at TEXT;
    CREATE TABLE managed_backups (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('creating','ready','deleting','deleted')),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      sha256 TEXT,
      bytes INTEGER,
      file_identity TEXT,
      CHECK (length(id) = 36),
      CHECK (length(file_name) BETWEEN 1 AND 80),
      CHECK (sha256 IS NULL OR length(sha256) = 64),
      CHECK (bytes IS NULL OR bytes >= 0),
      CHECK (state = 'creating' OR (sha256 IS NOT NULL AND bytes IS NOT NULL AND file_identity IS NOT NULL))
    ) STRICT;
    CREATE INDEX managed_backups_expiry_idx ON managed_backups(state, expires_at);
  `,
};
