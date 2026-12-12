import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./tests/global-setup.ts'],
    maxWorkers: 2,
    environment: 'node',
    include: [
      'apps/*/test/**/*.test.ts',
      'apps/*/test/**/*.test.tsx',
      'packages/*/test/**/*.test.ts',
      'tests/**/*.test.ts',
    ],
    environmentMatchGlobs: [['apps/web/test/**', 'jsdom']],
  },
});
