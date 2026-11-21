import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { makeCohort, makeCourse, makeTerm, ownerDb } from './helpers.ts'

// Pertemuan: one row per meeting, built from the weekly jadwal (spec 2026-11-21-pertemuan-design.md)

async function offering(opts: { isActive?: boolean } = {}) {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: opts.isActive ?? true })
  const kelas = await makeCohort({ intakeYear: 2027, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning({ id: classOfferings.id })
  return { term, kelas, mk, id: o.id }
}

test('a meeting needs an end after its start and a reason when cancelled', async () => {
  const { id } = await offering()
  const insert = (endsAt: string, reason: string | null) => ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at, cancelled_reason)
    values (${id}, '2027-09-06', '08:00', '2027-09-06', '08:00', ${endsAt}, ${reason})`)
  await expect(insert('08:00', null)).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_time_order' } })
  await expect(insert('10:00', '  ')).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_reason' } })
  await expect(insert('10:00', 'Nyepi')).resolves.toBeDefined()
})
