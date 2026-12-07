import { describe, expect, it } from 'vitest';

import { ConfigurationError, loadConfig } from '../apps/server/src/config.js';

describe('loadConfig', () => {
  it('uses loopback, F-drive, and accepted retention defaults', () => {
    const config = loadConfig({});

    expect(config.network).toEqual({ host: '127.0.0.1', port: 43127 });
    expect(config.data.root).toBe(String.raw`F:\AgentControlCenterData`);
    expect(config.retention.activityDays).toBe(30);
    expect(config.retention.operationalLogDays).toBe(14);
    expect(config.retention.auditDays).toBe(180);
    expect(config.metrics).toEqual({
      activeIntervalMs: 5_000,
      idleIntervalMs: 30_000,
      staleAfterMs: 45_000,
    });
  });

  it.each(['0.0.0.0', '192.168.1.10', '::'])('rejects a non-loopback host: %s', (host) => {
    expect(() => loadConfig({ ACC_HOST: host })).toThrow(ConfigurationError);
  });

  it.each([String.raw`\\server\share`, String.raw`\\?\F:\data`, 'relative'])(
    'rejects an unsafe data root: %s',
    (dataRoot) => {
      expect(() => loadConfig({ ACC_DATA_DIR: dataRoot })).toThrow(ConfigurationError);
    },
  );

  it('rejects invalid numeric limits instead of coercing them', () => {
    expect(() => loadConfig({ ACC_PORT: '43127x' })).toThrow(ConfigurationError);
    expect(() => loadConfig({ ACC_LOG_MAX_RECORD_BYTES: '-1' })).toThrow(ConfigurationError);
  });

  it('loads bounded explicit values', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      ACC_PORT: '44000',
      ACC_ACTIVITY_RETENTION_DAYS: '45',
    });

    expect(config.environment).toBe('production');
    expect(config.network.port).toBe(44000);
    expect(config.retention.activityDays).toBe(45);
  });
});
