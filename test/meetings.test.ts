import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { makeCohort, makeCourse, makeDosen, makeTerm, ownerDb } from './helpers.ts'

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

test('checkData flags a future meeting of a live mata kuliah taught by someone who is not an active dosen', async () => {
  const { id } = await offering()
  const sari = await makeDosen({ name: 'Bu Sari' })
  const [m] = [...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${id}, '2099-09-07', '08:00', '2099-09-07', '08:00', '10:00') returning id`))] as { id: string }[]
  await ownerDb.execute(sql`insert into meeting_lecturers (meeting_id, user_id) values (${m.id}, ${sari.id})`)
  const broken = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)
  expect(await broken()).toEqual([])
  await ownerDb.execute(sql`update users set is_active = false where id = ${sari.id}`)
  expect(await broken()).toEqual(['a future meeting taught by someone who is not an active dosen'])
})
