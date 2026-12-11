import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import type { TestProject } from 'vitest/node'
import { setupAppRole } from '../src/db/roles.ts'

// test.env isn't applied to this process, so read the URLs from the project config
export default async function setup(project: TestProject) {
  const appUrl = project.config.env.DATABASE_URL!
  const ownerUrl = project.config.env.DATABASE_OWNER_URL!
  // Each test empties every table, so never point the suite at academic_dev or academic_prod
  for (const url of [appUrl, ownerUrl]) {
    const name = new URL(url).pathname.slice(1)
    if (!name.endsWith('_test')) throw new Error(`Tests only run against a *_test database, not ${name}`)
  }
  // One connection, so the lock below holds for all of it: oracle-gaps starts several copies at once, and two role
  // changes at the same time fail (tuple concurrently updated)
  const sql = postgres(ownerUrl, { onnotice: () => {}, max: 1 })
  try {
    await sql`select pg_advisory_lock(hashtext('academic test setup'))`
    const owner = drizzle(sql)
    await migrate(owner, { migrationsFolder: './drizzle' })
    await setupAppRole(owner, appUrl)
    // JIT compiling the big list queries can take seconds each once autoanalyze has seen earlier files' rows,
    // which timed out test/student-list.test.ts in CI. Tables here hold a handful of rows, so it never pays.
    await sql`alter database ${sql(new URL(ownerUrl).pathname.slice(1))} set jit = off`
  } finally {
    await sql.end()
  }
}
