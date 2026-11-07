import { mkdirSync, rmSync } from 'node:fs'
import { beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { seedReferenceData } from '../src/db/seed.ts'
import { env } from '../src/env.ts'
import { ownerDb } from './owner-db.ts'

beforeEach(async () => {
  // The owner empties the tables: the app role has no TRUNCATE, and can't delete audit rows
  const rows = await ownerDb.execute<{ tablename: string }>(sql`select tablename from pg_tables where schemaname = 'public'`)
  if (rows.length > 0) {
    const names = rows.map((r) => `"public"."${r.tablename}"`).join(', ')
    await ownerDb.execute(sql.raw(`TRUNCATE ${names} RESTART IDENTITY CASCADE`))
  }
  await seedReferenceData(db)
  rmSync(env.UPLOAD_DIR, { recursive: true, force: true })
  mkdirSync(env.UPLOAD_DIR, { recursive: true })
})
