import { defineConfig } from 'vitest/config'
import base from './vitest.config.ts'

// The oracle files only (*.oracle.ts), against the same academic_test database as the suite. No setup file: oracle-gaps
// runs copies side by side, so a history writes in its own transaction and rolls it back, and no table is ever emptied.
export default defineConfig({ test: { ...base.test, include: ['src/**/*.oracle.ts'], setupFiles: [] } })
