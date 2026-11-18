import { and, asc, eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { partners } from '../partners/schema.ts'
import { currentPeriods, studentProfiles, students } from './schema.ts'

// Only what a pembimbing needs: no payment, contact or graduation data
export const SupervisedStudents = z.object({
  items: z.array(z.object({
    id: z.string(),
    nim: z.string(),
    name: z.string(),
    jurusan: z.object({ code: z.string(), name: z.string() }),
    ojtPartner: z.object({ id: z.string(), name: z.string() }).nullable(),
    // The magang's Mulai, and the day the student moved to the current place (Mulai for the first place)
    startedOn: z.string().nullable(),
    placeSince: z.string().nullable(),
  })),
}).openapi('SupervisedStudents')
export type SupervisedStudents = z.infer<typeof SupervisedStudents>

// shortcut: no paging, a dosen supervises a handful of Training students; page it if one ever has hundreds
export async function mySupervisedStudents(userId: string): Promise<SupervisedStudents> {
  const items = await db
    // A left join gives { id: null, name: null } when there is no partner; drizzle reads that as null
    .select({ id: studentProfiles.id, nim: students.nim, name: users.name, jurusan: { code: jurusan.code, name: jurusan.name }, ojtPartner: { id: partners.id, name: partners.name }, startedOn: latestMagang.startedOn, placeSince: latestMagang.placeSince })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(partners, eq(partners.id, latestMagang.partnerId))
    .where(and(eq(latestMagang.supervisorId, userId), eq(currentPeriods.status, 'training')))
    .orderBy(asc(users.name), asc(students.nim))
  return { items }
}
