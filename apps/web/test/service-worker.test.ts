import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

describe('PWA static cache boundary', () => {
  it('rejects API requests before any service-worker cache handling', async () => {
    const source = await readFile(path.resolve('apps/web/public/service-worker.js'), 'utf8');
    const apiGuard = source.indexOf("url.pathname.startsWith('/api/')");
    const responseHandling = source.indexOf('event.respondWith');
    expect(apiGuard).toBeGreaterThan(0);
    expect(responseHandling).toBeGreaterThan(apiGuard);
    expect(source).not.toMatch(/POST|backgroundSync|sync\.register|indexedDB/u);
  });
});
