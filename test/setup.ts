import { mkdirSync, rmSync } from 'node:fs'
import { beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { env } from '../src/env.ts'

beforeEach(async () => {
  const rows = await db.execute<{ tablename: string }>(sql`select tablename from pg_tables where schemaname = 'public'`)
  if (rows.length > 0) {
    const names = rows.map((r) => `"public"."${r.tablename}"`).join(', ')
    await db.execute(sql.raw(`TRUNCATE ${names} RESTART IDENTITY CASCADE`))
  }
  rmSync(env.UPLOAD_DIR, { recursive: true, force: true })
  mkdirSync(env.UPLOAD_DIR, { recursive: true })
})
