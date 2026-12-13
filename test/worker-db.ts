import { workerDatabaseUrl } from './test-db.ts'

// The first setup file, before setup.ts imports anything that reads the environment: this worker's own database and
// upload folder, so test files running side by side never empty each other's tables or files (SAK-112)
const worker = process.env.VITEST_POOL_ID!
process.env.DATABASE_URL = workerDatabaseUrl(process.env.DATABASE_URL!, worker)
process.env.DATABASE_OWNER_URL = workerDatabaseUrl(process.env.DATABASE_OWNER_URL!, worker)
process.env.UPLOAD_DIR = `./.tmp/test-uploads-${worker}`
