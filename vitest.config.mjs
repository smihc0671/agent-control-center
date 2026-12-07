import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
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
