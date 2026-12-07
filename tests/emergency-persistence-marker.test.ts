import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FileEmergencyPersistenceMarker } from '../apps/server/src/safety/emergency-persistence-marker.js';

const directory = path.resolve('.tmp', 'emergency-marker-test');
const filename = path.join(directory, 'emergency-latch-failed');

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('FileEmergencyPersistenceMarker', () => {
  it('durably marks failure and clears only the fixed marker file', async () => {
    await mkdir(directory, { recursive: true });
    const marker = new FileEmergencyPersistenceMarker(filename);

    expect(marker.exists()).toBe(false);
    marker.markFailed();
    expect(marker.exists()).toBe(true);
    marker.clear();
    expect(marker.exists()).toBe(false);
  });

  it('fails closed when the marker path is not a regular file', async () => {
    await mkdir(filename, { recursive: true });
    const marker = new FileEmergencyPersistenceMarker(filename);

    expect(() => marker.exists()).toThrow(/regular file/u);
  });
});
