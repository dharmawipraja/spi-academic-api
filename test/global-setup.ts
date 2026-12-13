import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import type { TestProject } from 'vitest/node'
import { setupAppRole } from '../src/db/roles.ts'
import { assertTestDatabase, workerDatabaseUrl } from './test-db.ts'

const nameOf = (url: string) => new URL(url).pathname.slice(1)

// Migrates a test database and gives the app role its rights there
async function prepare(ownerUrl: string, appUrl: string) {
  const sql = postgres(ownerUrl, { onnotice: () => {}, max: 1 })
  try {
    const owner = drizzle(sql)
    await migrate(owner, { migrationsFolder: './drizzle' })
    await setupAppRole(owner, appUrl)
    // JIT compiling the big list queries can take seconds each once autoanalyze has seen earlier files' rows,
    // which timed out test/student-list.test.ts in CI. Tables here hold a handful of rows, so it never pays.
    await sql`alter database ${sql(nameOf(ownerUrl))} set jit = off`
  } finally {
    await sql.end()
  }
}

// test.env isn't applied to this process, so read the URLs from the project config
export default async function setup(project: TestProject) {
  const appUrl = project.config.env.DATABASE_URL!
  const ownerUrl = project.config.env.DATABASE_OWNER_URL!
  for (const url of [appUrl, ownerUrl]) assertTestDatabase(nameOf(url))
  // Test files side by side (worker-db.ts in the setup files): one database per worker, academic_test_1 to _N.
  // The oracle tests run on academic_test itself.
  const workers = project.config.setupFiles.some((f) => f.endsWith('/worker-db.ts')) ? project.config.maxWorkers : 0
  // One connection held for all of it, so the lock below holds: oracle-gaps starts several copies at once, and two role
  // changes at the same time fail (tuple concurrently updated)
  const maintenance = new URL(ownerUrl)
  maintenance.pathname = '/postgres'
  const lock = postgres(maintenance.toString(), { onnotice: () => {}, max: 1 })
  try {
    await lock`select pg_advisory_lock(hashtext('academic test setup'))`
    await prepare(ownerUrl, appUrl)
    for (let i = 1; i <= workers; i++) {
      const [owner, app] = [workerDatabaseUrl(ownerUrl, String(i)), workerDatabaseUrl(appUrl, String(i))]
      const [found] = await lock`select 1 from pg_database where datname = ${nameOf(owner)}`
      if (!found) await lock`create database ${lock(nameOf(owner))}`
      await prepare(owner, app)
    }
  } finally {
    await lock.end()
  }
}
