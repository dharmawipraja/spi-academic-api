import { mkdirSync, rmSync } from 'node:fs'
import { beforeEach, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { seedReferenceData } from '../src/db/seed.ts'
import { env } from '../src/env.ts'
import { ownerDb } from './owner-db.ts'
import { fakeDrive, fakeDriveClient } from './fake-drive.ts'
import { fakeMail, fakeMailer } from './fake-mail.ts'
import { fakeKasir, fakeKasirClient } from './fake-kasir.ts'

// No test ever reaches a real Google Drive
vi.mock('../src/lib/google-drive.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/lib/google-drive.ts')>()), getDrive: () => { if (fakeDrive.notSetUp) throw new Error('Google Drive belum diatur'); return fakeDriveClient } }))
// ...nor a real Gmail
vi.mock('../src/lib/gmail.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/lib/gmail.ts')>()), getMailer: () => (fakeMail.configured ? fakeMailer : null) }))
// ...nor the real kasir; getKasir answers null unless a test sets fakeKasir.configured
vi.mock('../src/lib/kasir.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/lib/kasir.ts')>()), getKasir: () => (fakeKasir.configured ? fakeKasirClient : null) }))

beforeEach(async () => {
  // The owner empties the tables: the app role has no TRUNCATE, and can't delete audit rows
  const rows = await ownerDb.execute<{ tablename: string }>(sql`select tablename from pg_tables where schemaname = 'public'`)
  if (rows.length > 0) {
    const names = rows.map((r) => `"public"."${r.tablename}"`).join(', ')
    await ownerDb.execute(sql.raw(`TRUNCATE ${names} RESTART IDENTITY CASCADE`))
  }
  await seedReferenceData(db)
  fakeDrive.reset()
  fakeMail.reset()
  fakeKasir.reset()
  rmSync(env.UPLOAD_DIR, { recursive: true, force: true })
  mkdirSync(env.UPLOAD_DIR, { recursive: true })
})
