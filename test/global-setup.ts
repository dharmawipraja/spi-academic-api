import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import type { TestProject } from 'vitest/node'

// test.env isn't applied to this process, so read the URL from the project config
export default async function setup(project: TestProject) {
  const url = project.config.env.DATABASE_URL!
  // Each test empties every table, so never point the suite at academic_dev or academic_prod
  if (!new URL(url).pathname.endsWith('_test')) throw new Error(`Tests only run against a *_test database, not ${new URL(url).pathname.slice(1)}`)
  const sql = postgres(url, { onnotice: () => {} })
  try {
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' })
  } finally {
    await sql.end()
  }
}
