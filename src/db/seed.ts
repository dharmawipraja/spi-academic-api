import { count } from 'drizzle-orm'
import { jurusan } from '../modules/jurusan/schema.ts'
import type { DbOrTx } from './client.ts'

export const JURUSAN_SEED = [
  { code: 'FBP', name: 'F&B Product' },
  { code: 'FBS', name: 'F&B Service + Bar & Barista' },
  { code: 'HKF', name: 'Housekeeping & Front Office' },
]

// Only when the table is empty, so later edits and deletes survive restarts
export async function seedReferenceData(db: DbOrTx): Promise<void> {
  const [{ n }] = await db.select({ n: count() }).from(jurusan)
  if (n === 0) await db.insert(jurusan).values(JURUSAN_SEED)
}
