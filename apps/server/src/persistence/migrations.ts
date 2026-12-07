import type { DatabaseConnection } from './database.js';
import { retentionMigration } from './retention-migration.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: 'foundation',
    sql: `
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        occurred_at TEXT NOT NULL,
        actor_id TEXT,
        auth_session_id TEXT,
        operation TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        outcome TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        safe_details_json TEXT NOT NULL,
        CHECK (length(operation) BETWEEN 1 AND 128),
        CHECK (length(target_type) BETWEEN 1 AND 64),
        CHECK (length(outcome) BETWEEN 1 AND 64),
        CHECK (length(correlation_id) BETWEEN 1 AND 128),
        CHECK (length(safe_details_json) <= 16384)
      ) STRICT;

      CREATE INDEX audit_events_occurred_at_idx ON audit_events (occurred_at);
      CREATE INDEX audit_events_correlation_idx ON audit_events (correlation_id);
    `,
  },
  {
    version: 2,
    name: 'owner_credentials',
    sql: `
      CREATE TABLE owner_credentials (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        password_hash TEXT NOT NULL,
        credential_version INTEGER NOT NULL CHECK (credential_version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (password_hash LIKE '$argon2id$%')
      ) STRICT;
    `,
  },
  {
    version: 3,
    name: 'auth_sessions',
    sql: `
      CREATE TABLE auth_sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        credential_version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        idle_expires_at TEXT NOT NULL,
        absolute_expires_at TEXT NOT NULL,
        csrf_token_hash TEXT NOT NULL,
        recent_password_at TEXT NOT NULL,
        revoked_at TEXT,
        CHECK (length(id) BETWEEN 16 AND 128),
        CHECK (length(token_hash) = 64),
        CHECK (length(csrf_token_hash) = 64)
      ) STRICT;

      CREATE INDEX auth_sessions_expiry_idx
        ON auth_sessions (idle_expires_at, absolute_expires_at);
    `,
  },
  {
    version: 4,
    name: 'managed_sessions',
    sql: `
      CREATE TABLE managed_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        adapter_type TEXT NOT NULL,
        state TEXT NOT NULL,
        control_status TEXT NOT NULL,
        native_session_id TEXT,
        process_identity_json TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        CHECK (state IN ('starting','running','waiting','waiting_for_approval','paused','stopped','failed','completed')),
        CHECK (control_status IN ('normal','reconciling','stop_failed','attention_required'))
      ) STRICT;

      CREATE INDEX managed_sessions_project_idx ON managed_sessions (project_id, created_at);
    `,
  },
  {
    version: 5,
    name: 'safety_and_work_leases',
    sql: `
      CREATE TABLE safety_latch (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        locked INTEGER NOT NULL CHECK (locked IN (0, 1)),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        reason TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO safety_latch (singleton, locked, generation, updated_at)
      VALUES (1, 0, 1, '1970-01-01T00:00:00.000Z');

      CREATE TABLE work_leases (
        kind TEXT PRIMARY KEY CHECK (kind IN ('managed_session','heavy_agent','build_test')),
        owner_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        acquired_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE lease_generations (
        kind TEXT PRIMARY KEY CHECK (kind IN ('managed_session','heavy_agent','build_test')),
        generation INTEGER NOT NULL CHECK (generation >= 0)
      ) STRICT;
      INSERT INTO lease_generations (kind, generation)
      VALUES ('managed_session', 0), ('heavy_agent', 0), ('build_test', 0);
    `,
  },
  {
    version: 6,
    name: 'watchdog_and_operation_journal',
    sql: `
      ALTER TABLE managed_sessions ADD COLUMN task_started_at TEXT;
      ALTER TABLE managed_sessions ADD COLUMN task_deadline_at TEXT;
      ALTER TABLE managed_sessions ADD COLUMN watchdog_observable INTEGER NOT NULL DEFAULT 0
        CHECK (watchdog_observable IN (0, 1));

      CREATE TABLE operation_journal (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        operation_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared','sent','confirmed','failed','unknown','reconciled')),
        safe_reference TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
      ) STRICT;
      CREATE INDEX operation_journal_state_idx ON operation_journal (state, updated_at);
    `,
  },
  {
    version: 7,
    name: 'projects',
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        user_path TEXT NOT NULL,
        canonical_root TEXT NOT NULL UNIQUE,
        allowed_root TEXT NOT NULL,
        volume_serial INTEGER NOT NULL,
        root_file_id TEXT NOT NULL,
        git_root TEXT,
        enabled_adapters_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        CHECK (length(display_name) BETWEEN 1 AND 100),
        CHECK (length(enabled_adapters_json) <= 1024)
      ) STRICT;
    `,
  },
  {
    version: 8,
    name: 'normalized_events',
    sql: `
      CREATE TABLE session_event_sequences (
        session_id TEXT PRIMARY KEY,
        sequence INTEGER NOT NULL CHECK (sequence >= 0)
      ) STRICT;

      CREATE TABLE events (
        global_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        session_sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('debug','info','warn','error')),
        sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public','operational','sensitive')),
        retention_class TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        source_at TEXT,
        source_time_provenance TEXT NOT NULL CHECK (source_time_provenance IN ('trusted','untrusted','absent')),
        payload_json TEXT NOT NULL,
        UNIQUE (session_id, session_sequence),
        CHECK (length(payload_json) <= 65536)
      ) STRICT;
      CREATE INDEX events_session_idx ON events (session_id, session_sequence);
      CREATE INDEX events_retention_idx ON events (retention_class, ingested_at);
    `,
  },
  {
    version: 9,
    name: 'approvals',
    sql: `
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        native_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resources_json TEXT NOT NULL,
        risk TEXT NOT NULL CHECK (risk IN ('low','elevated','high')),
        policy_effect TEXT NOT NULL CHECK (policy_effect IN ('allow','ask','deny')),
        state TEXT NOT NULL CHECK (state IN ('pending','approved','denied','expired')),
        native_delivery TEXT NOT NULL CHECK (native_delivery IN ('pending','confirmed','unknown','reconciled')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        UNIQUE (session_id, native_id),
        CHECK (length(resources_json) <= 65536)
      ) STRICT;
      CREATE INDEX approvals_pending_idx ON approvals (state, expires_at);
    `,
  },
  {
    version: 10,
    name: 'execution_runtime_guard',
    sql: `
      CREATE TABLE execution_runtime_guard (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        dirty INTEGER NOT NULL CHECK (dirty IN (0, 1)),
        runtime_id TEXT,
        updated_at TEXT NOT NULL,
        CHECK (runtime_id IS NULL OR length(runtime_id) BETWEEN 16 AND 128)
      ) STRICT;
      INSERT INTO execution_runtime_guard (singleton, dirty, runtime_id, updated_at)
      VALUES (1, 0, NULL, '1970-01-01T00:00:00.000Z');
    `,
  },
  {
    version: 11,
    name: 'provider_capability_state',
    sql: `
      CREATE TABLE provider_capability_state (
        source_id TEXT NOT NULL,
        configured_provider_id TEXT NOT NULL,
        configured_model_id TEXT NOT NULL,
        observed_provider_id TEXT,
        observed_model_id TEXT,
        locality TEXT NOT NULL CHECK (locality IN ('cloud','local')),
        identity_validated INTEGER NOT NULL CHECK (identity_validated IN (0, 1)),
        supported_reasoning_json TEXT NOT NULL,
        quota_state TEXT NOT NULL CHECK (quota_state IN ('available','limited','waiting_for_provider_quota','unavailable')),
        retry_at TEXT,
        compatibility_status TEXT NOT NULL CHECK (compatibility_status IN ('available','stale','unavailable')),
        discovered_at TEXT,
        expires_at TEXT,
        checked_at TEXT NOT NULL,
        failure_reason TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        PRIMARY KEY (source_id, configured_provider_id, configured_model_id),
        CHECK (length(source_id) BETWEEN 1 AND 128),
        CHECK (length(configured_provider_id) BETWEEN 1 AND 200),
        CHECK (length(configured_model_id) BETWEEN 1 AND 200),
        CHECK (length(supported_reasoning_json) <= 128),
        CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 256)
      ) STRICT;

      CREATE INDEX provider_capability_status_idx
        ON provider_capability_state (compatibility_status, expires_at);
    `,
  },
  {
    version: 12,
    name: 'session_rotation_foundation',
    sql: `
      CREATE TABLE session_rotation_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        next_session_id TEXT,
        state TEXT NOT NULL CHECK (state IN (
          'running','rotation_requested','checkpointing','ready_to_rotate',
          'starting_next_session','waiting_for_provider_quota','paused_for_owner',
          'failed_recoverably','stopped'
        )),
        reason TEXT NOT NULL,
        checkpoint_id TEXT,
        retry_at TEXT,
        quota_attempt INTEGER NOT NULL DEFAULT 0 CHECK (quota_attempt >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        UNIQUE (project_id, task_id),
        UNIQUE (source_session_id),
        CHECK (length(reason) BETWEEN 1 AND 256)
      ) STRICT;

      CREATE TABLE rotation_checkpoints (
        id TEXT PRIMARY KEY,
        rotation_id TEXT NOT NULL UNIQUE,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source_native_session_id TEXT,
        content_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        acknowledged_at TEXT,
        invalidated_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        FOREIGN KEY (rotation_id) REFERENCES session_rotation_runs(id) ON DELETE RESTRICT,
        CHECK (length(content_json) <= 262144),
        CHECK (length(content_hash) = 64)
      ) STRICT;

      CREATE INDEX session_rotation_state_idx
        ON session_rotation_runs (state, retry_at, updated_at);
    `,
  },
  {
    version: 13,
    name: 'unattended_supervisor_queue',
    sql: `
      CREATE TABLE unattended_supervisor_control (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        reason TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (length(reason) BETWEEN 1 AND 256)
      ) STRICT;
      INSERT INTO unattended_supervisor_control (
        singleton, enabled, paused, generation, reason, updated_at
      ) VALUES (1, 0, 1, 1, 'activation_gate_closed', '1970-01-01T00:00:00.000Z');

      CREATE TABLE unattended_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        kind TEXT NOT NULL,
        reasoning TEXT NOT NULL CHECK (reasoning IN ('high','medium','low')),
        execution TEXT NOT NULL CHECK (execution = 'cloud_required'),
        priority INTEGER NOT NULL CHECK (priority BETWEEN 0 AND 100),
        state TEXT NOT NULL CHECK (state IN (
          'queued','starting_worker','running','waiting_for_approval',
          'checkpoint_requested','checkpointing','ready_to_continue',
          'waiting_for_provider_quota','stopping_worker','paused_for_owner',
          'completed','failed','attention_required','cancelled'
        )),
        reason TEXT NOT NULL,
        provider_id TEXT NOT NULL CHECK (provider_id = 'omniroute'),
        model_id TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        maximum_attempts INTEGER NOT NULL CHECK (maximum_attempts BETWEEN 1 AND 20),
        worker_session_id TEXT,
        checkpoint_json TEXT,
        checkpoint_hash TEXT,
        retry_at TEXT,
        quota_attempt INTEGER NOT NULL DEFAULT 0 CHECK (quota_attempt >= 0),
        usage_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        CHECK (length(id) BETWEEN 1 AND 128),
        CHECK (length(project_id) BETWEEN 1 AND 128),
        CHECK (length(title) BETWEEN 1 AND 200),
        CHECK (length(instruction) BETWEEN 1 AND 65536),
        CHECK (length(kind) BETWEEN 1 AND 64),
        CHECK (length(reason) BETWEEN 1 AND 256),
        CHECK (length(model_id) BETWEEN 1 AND 200),
        CHECK (checkpoint_json IS NULL OR length(checkpoint_json) <= 262144),
        CHECK (checkpoint_hash IS NULL OR length(checkpoint_hash) = 64),
        CHECK (usage_json IS NULL OR length(usage_json) <= 2048),
        CHECK ((checkpoint_json IS NULL) = (checkpoint_hash IS NULL))
      ) STRICT;

      CREATE INDEX unattended_task_queue_idx
        ON unattended_tasks (state, priority DESC, created_at, id);
      CREATE UNIQUE INDEX unattended_single_active_task_idx
        ON unattended_tasks ((1))
        WHERE state IN (
          'starting_worker','running','waiting_for_approval','checkpoint_requested',
          'checkpointing','stopping_worker'
        );
    `,
  },
  {
    version: 14,
    name: 'unattended_unresolved_worker_exclusion',
    sql: `
      DROP INDEX unattended_single_active_task_idx;
      CREATE UNIQUE INDEX unattended_single_active_task_idx
        ON unattended_tasks ((1))
        WHERE state IN (
          'starting_worker','running','waiting_for_approval','checkpoint_requested',
          'checkpointing','stopping_worker'
        ) OR (state = 'attention_required' AND worker_session_id IS NOT NULL);
    `,
  },
  {
    version: 15,
    name: 'unattended_worker_identity_and_protocol',
    sql: `
      CREATE TABLE unattended_workers (
        worker_session_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        attempt INTEGER NOT NULL CHECK (attempt >= 1),
        start_idempotency_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK (state IN ('starting','running','stopping','stopped','unknown')),
        runtime_id TEXT,
        process_identity_json TEXT,
        native_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        CHECK (length(worker_session_id) BETWEEN 16 AND 128),
        CHECK (length(task_id) BETWEEN 1 AND 128),
        CHECK (length(project_id) BETWEEN 1 AND 128),
        CHECK (length(model_id) BETWEEN 1 AND 200),
        CHECK (length(start_idempotency_key) BETWEEN 16 AND 256),
        CHECK (runtime_id IS NULL OR length(runtime_id) BETWEEN 16 AND 128),
        CHECK (native_session_id IS NULL OR length(native_session_id) BETWEEN 1 AND 256),
        CHECK ((runtime_id IS NULL) = (process_identity_json IS NULL))
      ) STRICT;

      CREATE UNIQUE INDEX unattended_worker_task_attempt_idx
        ON unattended_workers (task_id, attempt);
      CREATE UNIQUE INDEX unattended_one_unresolved_worker_idx
        ON unattended_workers ((1))
        WHERE state IN ('starting','running','stopping','unknown');

      CREATE TABLE unattended_worker_receipts (
        worker_session_id TEXT NOT NULL REFERENCES unattended_workers(worker_session_id),
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        message_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY (worker_session_id, sequence),
        CHECK (length(message_json) BETWEEN 2 AND 262144)
      ) STRICT;
    `,
  },
  {
    version: 16,
    name: 'unattended_start_identity_retention',
    sql: `
      DROP INDEX unattended_single_active_task_idx;
      CREATE UNIQUE INDEX unattended_single_active_task_idx
        ON unattended_tasks ((1))
        WHERE state IN (
          'starting_worker','running','waiting_for_approval','checkpoint_requested',
          'checkpointing','stopping_worker'
        ) OR (state = 'attention_required' AND (
          worker_session_id IS NOT NULL OR reason IN (
            'worker_start_outcome_unknown',
            'worker_start_not_observed',
            'worker_start_reconciliation_failed',
            'owner_cancel_start_outcome_unknown',
            'host_shutdown_start_outcome_unknown'
          )
        ));
    `,
  },
  {
    version: 17,
    name: 'manual_session_model_route',
    sql: `
      ALTER TABLE managed_sessions ADD COLUMN model_id TEXT
        CHECK (model_id IS NULL OR length(model_id) BETWEEN 1 AND 200);
    `,
  },
  {
    version: 18,
    name: 'manual_prompt_outcomes',
    sql: `
      CREATE TABLE prompt_outcomes (
        id TEXT PRIMARY KEY REFERENCES operation_journal(id) ON DELETE RESTRICT,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'prepared','accepted','running','completed','failed','unknown'
        )),
        error_code TEXT CHECK (error_code IN (
          'native_session_error','prompt_delivery_failed'
        )),
        native_user_message_id TEXT,
        native_assistant_message_id TEXT,
        created_at TEXT NOT NULL,
        accepted_at TEXT,
        completed_at TEXT,
        failed_at TEXT,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        CHECK (length(id) BETWEEN 16 AND 128),
        CHECK (length(session_id) BETWEEN 1 AND 128),
        CHECK (native_user_message_id IS NULL OR length(native_user_message_id) BETWEEN 1 AND 256),
        CHECK (native_assistant_message_id IS NULL OR length(native_assistant_message_id) BETWEEN 1 AND 256),
        CHECK ((state = 'failed') = (error_code IS NOT NULL)),
        CHECK ((state = 'completed') = (completed_at IS NOT NULL)),
        CHECK ((state = 'failed') = (failed_at IS NOT NULL))
      ) STRICT;

      CREATE INDEX prompt_outcomes_session_idx
        ON prompt_outcomes (session_id, created_at DESC, id DESC);
    `,
  },
  {
    version: 19,
    name: 'named_users_and_project_access',
    sql: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        credential_version INTEGER NOT NULL DEFAULT 1 CHECK (credential_version >= 1),
        role TEXT NOT NULL CHECK (role IN ('OWNER','COLLABORATOR')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (length(id) BETWEEN 16 AND 128),
        CHECK (length(username) BETWEEN 1 AND 64),
        CHECK (password_hash LIKE '$argon2id$%')
      ) STRICT;
      CREATE UNIQUE INDEX users_single_owner_idx ON users ((1)) WHERE role = 'OWNER';

      INSERT INTO users (
        id, username, password_hash, credential_version, role, enabled, created_at, updated_at
      )
      SELECT '00000000-0000-4000-8000-000000000001', 'owner', password_hash,
             credential_version, 'OWNER', 1, created_at, updated_at
      FROM owner_credentials WHERE singleton = 1;

      CREATE TABLE project_access (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, project_id)
      ) STRICT;
      CREATE INDEX project_access_project_idx ON project_access (project_id, user_id);

      ALTER TABLE auth_sessions ADD COLUMN user_id TEXT REFERENCES users(id);
      UPDATE auth_sessions
      SET user_id = '00000000-0000-4000-8000-000000000001'
      WHERE EXISTS (SELECT 1 FROM users WHERE role = 'OWNER');
      CREATE INDEX auth_sessions_user_idx ON auth_sessions (user_id, revoked_at);

      ALTER TABLE managed_sessions ADD COLUMN started_by_user_id TEXT REFERENCES users(id);
      UPDATE managed_sessions
      SET started_by_user_id = '00000000-0000-4000-8000-000000000001'
      WHERE EXISTS (SELECT 1 FROM users WHERE role = 'OWNER');
      CREATE INDEX managed_sessions_one_active_project_idx
        ON managed_sessions (project_id)
        WHERE state IN ('starting','running','waiting','waiting_for_approval','paused');
    `,
  },
  retentionMigration,
];

export function applyMigrations(database: DatabaseConnection): void {
  database.execute(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);

  const applied = new Map(
    database.all('SELECT version, name FROM schema_migrations ORDER BY version').map((row) => {
      const migration = row as { version: number; name: string };
      return [migration.version, migration.name];
    }),
  );

  for (const migration of migrations) {
    const appliedName = applied.get(migration.version);
    if (appliedName !== undefined) {
      if (appliedName !== migration.name) {
        throw new Error(`Migration ${String(migration.version)} name does not match database.`);
      }
      continue;
    }

    database.transaction(() => {
      database.execute(migration.sql);
      database.run(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
    });
  }
}
