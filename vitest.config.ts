import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    env: {
      TZ: 'UTC',
      DATABASE_URL: 'postgres://academic:academic@localhost:5432/academic_test',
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
