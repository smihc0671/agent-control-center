import path from 'node:path';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export type RuntimeEnvironment = 'development' | 'test' | 'production';

export interface AppConfig {
  readonly environment: RuntimeEnvironment;
  readonly network: {
    readonly host: '127.0.0.1';
    readonly port: number;
  };
  readonly data: {
    readonly root: string;
  };
  readonly retention: {
    readonly activityDays: number;
    readonly activityBytes: number;
    readonly operationalLogDays: number;
    readonly operationalLogBytes: number;
    readonly auditDays: number;
    readonly auditBytes: number;
    readonly metadataDays: number;
    readonly backupDays: number;
    readonly backupBytes: number;
    readonly dataBytes: number;
    readonly minimumFreeBytes: number;
    readonly intervalMs: number;
  };
  readonly logging: {
    readonly maxFieldBytes: number;
    readonly maxRecordBytes: number;
  };
  readonly metrics: {
    readonly activeIntervalMs: number;
    readonly idleIntervalMs: number;
    readonly staleAfterMs: number;
  };
}

export class ConfigurationError extends Error {
  readonly variable: string;

  constructor(variable: string, message: string) {
    super(`Invalid ${variable}: ${message}`);
    this.name = 'ConfigurationError';
    this.variable = variable;
  }
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const runtimeEnvironment = parseEnvironment(environment['NODE_ENV']);
  const host = environment['ACC_HOST'] ?? '127.0.0.1';
  if (host !== '127.0.0.1') {
    throw new ConfigurationError('ACC_HOST', 'must be 127.0.0.1');
  }

  return {
    environment: runtimeEnvironment,
    network: {
      host,
      port: parseInteger(environment, 'ACC_PORT', 43127, 1, 65_535),
    },
    data: {
      root: parseDataRoot(environment['ACC_DATA_DIR'] ?? String.raw`F:\AgentControlCenterData`),
    },
    retention: {
      activityDays: parseInteger(environment, 'ACC_ACTIVITY_RETENTION_DAYS', 30, 1, 365),
      activityBytes: parseInteger(environment, 'ACC_ACTIVITY_RETENTION_BYTES', GIB, MIB, 100 * GIB),
      operationalLogDays: parseInteger(environment, 'ACC_LOG_RETENTION_DAYS', 14, 1, 180),
      operationalLogBytes: parseInteger(
        environment,
        'ACC_LOG_RETENTION_BYTES',
        256 * MIB,
        MIB,
        10 * GIB,
      ),
      auditDays: parseInteger(environment, 'ACC_AUDIT_RETENTION_DAYS', 180, 30, 730),
      auditBytes: parseInteger(environment, 'ACC_AUDIT_RETENTION_BYTES', 256 * MIB, MIB, 10 * GIB),
      metadataDays: parseInteger(environment, 'ACC_METADATA_RETENTION_DAYS', 180, 30, 730),
      backupDays: parseInteger(environment, 'ACC_BACKUP_RETENTION_DAYS', 30, 1, 730),
      backupBytes: parseInteger(environment, 'ACC_BACKUP_RETENTION_BYTES', 4 * GIB, MIB, 100 * GIB),
      dataBytes: parseInteger(environment, 'ACC_DATA_QUOTA_BYTES', 10 * GIB, 10 * MIB, 1000 * GIB),
      minimumFreeBytes: parseInteger(
        environment,
        'ACC_STORAGE_RESERVE_BYTES',
        2 * GIB,
        MIB,
        100 * GIB,
      ),
      intervalMs: parseInteger(
        environment,
        'ACC_RETENTION_INTERVAL_MS',
        3_600_000,
        60_000,
        86_400_000,
      ),
    },
    logging: {
      maxFieldBytes: parseInteger(environment, 'ACC_LOG_MAX_FIELD_BYTES', 4096, 256, MIB),
      maxRecordBytes: parseInteger(environment, 'ACC_LOG_MAX_RECORD_BYTES', 65_536, 1024, MIB),
    },
    metrics: {
      activeIntervalMs: parseInteger(environment, 'ACC_METRICS_ACTIVE_MS', 5_000, 1_000, 60_000),
      idleIntervalMs: parseInteger(environment, 'ACC_METRICS_IDLE_MS', 30_000, 5_000, 300_000),
      staleAfterMs: parseInteger(environment, 'ACC_METRICS_STALE_MS', 45_000, 5_000, 300_000),
    },
  };
}

function parseEnvironment(value: string | undefined): RuntimeEnvironment {
  if (value === undefined || value === '') return 'development';
  if (value === 'development' || value === 'test' || value === 'production') return value;
  throw new ConfigurationError('NODE_ENV', 'must be development, test, or production');
}

function parseInteger(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = environment[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/u.test(raw)) throw new ConfigurationError(name, 'must be an integer');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ConfigurationError(name, `must be between ${String(minimum)} and ${String(maximum)}`);
  }
  return value;
}

function parseDataRoot(value: string): string {
  if (value.includes('\0')) throw new ConfigurationError('ACC_DATA_DIR', 'contains a null byte');
  const normalized = path.win32.normalize(value);
  if (!/^[A-Za-z]:\\[^\\]/u.test(normalized)) {
    throw new ConfigurationError('ACC_DATA_DIR', 'must be an absolute local Windows drive path');
  }
  if (normalized.startsWith('\\\\') || normalized.startsWith('\\\\?\\')) {
    throw new ConfigurationError('ACC_DATA_DIR', 'UNC and device paths are not allowed');
  }
  return normalized;
}
