import { count, sql } from 'drizzle-orm'
import { jurusan } from '../modules/jurusan/schema.ts'
import { appSettings } from '../modules/settings/schema.ts'
import { studentProfiles } from '../modules/students/schema.ts'
import type { DbOrTx } from './client.ts'
import { firstRow } from '../lib/rows.ts'

const JURUSAN_SEED = [
  { code: 'FBP', name: 'F&B Product' },
  { code: 'FBS', name: 'F&B Service + Bar & Barista' },
  { code: 'HK', name: 'Housekeeping & Front Office' },
]

// Only when the table is empty, so later edits and deletes survive restarts
export async function seedReferenceData(db: DbOrTx): Promise<void> {
  const { n } = firstRow(await db.select({ n: count() }).from(jurusan))
  if (n === 0) await db.insert(jurusan).values(JURUSAN_SEED)
  // The one settings row (migration 0024 inserts it too); only when missing, as after a test empties the tables. The
  // count goes on after the highest No Sertifikat given out, so a re-created row never hands one out twice.
  await db.insert(appSettings).values({ nextCertificateNumber: sql`(select coalesce(max(${studentProfiles.certificateNumber}), 0) + 1 from ${studentProfiles})` }).onConflictDoNothing()
}
