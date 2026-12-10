import { defineConfig } from 'vitest/config';

// Vite's default resolve conditions include "development" outside production, so workspace
// packages resolve to their TypeScript sources (see each package.json "exports").
export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['{packages,services,workers}/*/src/**/*.test.ts'],
          exclude: ['**/*.integration.test.ts', '**/node_modules/**'],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['{packages,services,workers}/*/src/**/*.integration.test.ts'],
          environment: 'node',
          testTimeout: 20_000,
        },
      },
    ],
  },
});
