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
    setupFiles: ['./test/setup.ts'],
    fileParallelism: false,
  },
})
