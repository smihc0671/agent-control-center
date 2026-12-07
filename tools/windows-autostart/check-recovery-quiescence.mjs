import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Observation only: an idle SQLite snapshot is NOT an admission barrier in the legacy backend.
export function inspectQuiescence(filename) {
  const database = new DatabaseSync(filename, { readOnly: true, timeout: 1000 });
  try {
    database.exec('PRAGMA query_only = ON; BEGIN');
    const queries = {
      sessions:
        "SELECT count(*) n FROM managed_sessions WHERE state NOT IN ('stopped','failed','completed') OR control_status <> 'normal'",
      leases: 'SELECT count(*) n FROM work_leases',
      operations:
        "SELECT count(*) n FROM operation_journal WHERE state IN ('prepared','sent','unknown')",
      prompts: "SELECT count(*) n FROM prompt_outcomes WHERE state NOT IN ('completed','failed')",
      approvals:
        "SELECT count(*) n FROM approvals WHERE state = 'pending' OR native_delivery = 'unknown'",
      workers: "SELECT count(*) n FROM unattended_workers WHERE state <> 'stopped'",
      tasks:
        "SELECT count(*) n FROM unattended_tasks WHERE state NOT IN ('queued','completed','cancelled','failed')",
    };
    const counts = Object.fromEntries(
      Object.entries(queries).map(([key, sql]) => [key, database.prepare(sql).get().n]),
    );
    database.exec('ROLLBACK');
    return {
      idleSnapshot: Object.values(counts).every((count) => count === 0),
      counts,
      admissionFrozen: false,
    };
  } finally {
    database.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(`${JSON.stringify(inspectQuiescence(process.argv[2]))}\n`);
  } catch {
    process.stdout.write(
      '{"idleSnapshot":false,"admissionFrozen":false,"error":"snapshot_unverifiable"}\n',
    );
    process.exitCode = 1;
  }
}
