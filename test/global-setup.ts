import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import type { TestProject } from 'vitest/node'

// test.env isn't applied to this process, so read the URL from the project config
export default async function setup(project: TestProject) {
  const sql = postgres(project.config.env.DATABASE_URL!, { onnotice: () => {} })
  try {
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' })
  } finally {
    await sql.end()
  }
}
