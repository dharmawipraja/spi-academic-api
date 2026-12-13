import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    env: {
      TZ: 'UTC',
      // The app role, as in production; the owner migrates and empties the tables between tests
      DATABASE_URL: 'postgres://academic_app:academic_app@localhost:5432/academic_test',
      DATABASE_OWNER_URL: 'postgres://academic:academic@localhost:5432/academic_test',
      APP_ORIGIN: 'http://localhost:5173',
      UPLOAD_DIR: './.tmp/test-uploads',
      COOKIE_SECURE: 'false',
      LOG_LEVEL: 'silent',
    },
    globalSetup: './test/global-setup.ts',
    // Test files side by side, each worker on its own academic_test_<n> and upload folder (test/worker-db.ts, SAK-112).
    // At most 4: each worker holds up to about 20 connections, and Postgres allows 100.
    setupFiles: ['./test/worker-db.ts', './test/setup.ts'],
    maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
  },
})
