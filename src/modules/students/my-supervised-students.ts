import { and, asc, eq, isNull } from 'drizzle-orm'
import { IsoDay } from '../../lib/openapi.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { partners } from '../partners/schema.ts'
import { studentProfiles, students } from './schema.ts'

// Only what a dosen pembimbing needs: no payment or graduation data. The No HP (for WhatsApp) only of their own students
// while the magang runs (the owner), which is all this list holds.
export const SupervisedStudents = z.object({
  items: z.array(z.object({
    id: z.string(),
    nim: z.string(),
    name: z.string(),
    jurusan: z.object({ code: z.string(), name: z.string() }),
    // A magang always has a place
    ojtPartner: z.object({ id: z.string(), name: z.string() }),
    // Mulai (null when the import didn't know it), and the day the student started at the current place
    startedOn: IsoDay.nullable(),
    placeSince: IsoDay.nullable(),
    phone: z.string(),
  })),
}).openapi('SupervisedStudents')
export type SupervisedStudents = z.infer<typeof SupervisedStudents>

// shortcut: no paging, a dosen supervises a handful of Training students; page it if one ever has hundreds
export async function mySupervisedStudents(userId: string): Promise<SupervisedStudents> {
  const items = await db
    .select({ id: studentProfiles.id, nim: students.nim, name: users.name, jurusan: { code: jurusan.code, name: jurusan.name }, ojtPartner: { id: partners.id, name: partners.name }, startedOn: latestMagang.startedOn, placeSince: latestMagang.placeSince, phone: users.phone })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(partners, eq(partners.id, latestMagang.partnerId))
    .where(and(eq(latestMagang.supervisorId, userId), isNull(latestMagang.endedAs)))
    .orderBy(asc(users.name), asc(students.nim))
  // Every student has a No HP (the students_phone_required trigger)
  return { items: items.map((i) => ({ ...i, phone: i.phone! })) }
}
