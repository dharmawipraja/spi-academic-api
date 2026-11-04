import postgres from 'postgres'
import type { TestProject } from 'vitest/node'

// test.env isn't applied to this process, so read the URL from the project config
export default async function setup(project: TestProject) {
  const sql = postgres(project.config.env.DATABASE_URL!)
  try {
    await sql`select 1`
  } finally {
    await sql.end()
  }
}
