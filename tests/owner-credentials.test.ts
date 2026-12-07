import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { OwnerCredentialService } from '../apps/server/src/auth/owner-credentials.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'owner-credentials-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('OwnerCredentialService', () => {
  it('stores only an Argon2id hash and verifies the password', async () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const service = new OwnerCredentialService(database);
      const password = 'fixture-password-with-entropy';
      await expect(service.enrollFromLocalConsole(password)).resolves.toEqual({
        status: 'created',
        credentialVersion: 1,
      });

      const row = database.get('SELECT password_hash FROM owner_credentials') as {
        password_hash: string;
      };
      expect(row.password_hash).toMatch(/^\$argon2id\$/u);
      expect(row.password_hash).not.toContain(password);
      await expect(service.verifyPassword(password)).resolves.toBe(true);
      await expect(service.verifyPassword('wrong-password-value')).resolves.toBe(false);
    } finally {
      database.close();
    }
  });

  it('allows exactly one winner under concurrent enrollment attempts', async () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const service = new OwnerCredentialService(database);
      const results = await Promise.all([
        service.enrollFromLocalConsole('first-fixture-password'),
        service.enrollFromLocalConsole('second-fixture-password'),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['already_exists', 'created']);
      const valid = await Promise.all([
        service.verifyPassword('first-fixture-password'),
        service.verifyPassword('second-fixture-password'),
      ]);
      expect(valid.filter(Boolean)).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it('rotates credential version during local recovery', async () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const service = new OwnerCredentialService(database);
      await service.enrollFromLocalConsole('original-fixture-password');
      await expect(
        service.recoverFromLocalConsole('replacement-fixture-password'),
      ).resolves.toEqual({
        status: 'recovered',
        credentialVersion: 2,
      });
      await expect(service.verifyPassword('original-fixture-password')).resolves.toBe(false);
      await expect(service.verifyPassword('replacement-fixture-password')).resolves.toBe(true);
    } finally {
      database.close();
    }
  });

  it('fails closed for weak passwords and recovery before enrollment', async () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const service = new OwnerCredentialService(database);
      await expect(service.enrollFromLocalConsole('too-short')).rejects.toThrow(/between 16/u);
      await expect(
        service.recoverFromLocalConsole('replacement-fixture-password'),
      ).resolves.toEqual({
        status: 'not_enrolled',
      });
    } finally {
      database.close();
    }
  });
});
