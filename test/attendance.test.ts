import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { makeCohort, makeCourse, makeStudent, makeTerm, ownerDb } from './helpers.ts'

// Absensi: one row per filled student per meeting (spec 2026-11-21-absensi-design.md)

test('a meeting with absensi can\'t be deleted, and materi is at most 1000 characters', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2027, label: 'A' })
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK101', 3)).id, semester: 1 }).returning()
  const [m] = [...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${o.id}, '2027-09-06', '08:00', '2027-09-06', '08:00', '10:00') returning id`))] as { id: string }[]
  const s = await makeStudent({ cohortId: kelas.id, nim: '27FBS1001' })
  await ownerDb.execute(sql`insert into meeting_attendance (meeting_id, student_profile_id, status) values (${m.id}, ${s.profileId}, 'hadir')`)
  await expect(ownerDb.execute(sql`delete from class_meetings where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'meeting_attendance_meeting_id_class_meetings_id_fk' } })
  await expect(ownerDb.execute(sql`update class_meetings set materi = ${'x'.repeat(1001)} where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_materi_length' } })
})
