import { and, asc, eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { studentProfiles } from './schema.ts'

// Only what a pembimbing needs: no payment, contact or graduation data
export const SupervisedStudents = z.object({
  items: z.array(z.object({
    id: z.string(),
    nim: z.string(),
    name: z.string(),
    jurusan: z.object({ code: z.string(), name: z.string() }),
    ojtPlace: z.string().nullable(),
  })),
}).openapi('SupervisedStudents')
export type SupervisedStudents = z.infer<typeof SupervisedStudents>

// shortcut: no paging, a dosen supervises a handful of Training students; page it if one ever has hundreds
export async function mySupervisedStudents(userId: string): Promise<SupervisedStudents> {
  const items = await db
    .select({ id: studentProfiles.id, nim: studentProfiles.nim, name: users.name, jurusan: { code: jurusan.code, name: jurusan.name }, ojtPlace: studentProfiles.ojtPlace })
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .where(and(eq(studentProfiles.supervisorId, userId), eq(studentProfiles.status, 'training')))
    .orderBy(asc(users.name), asc(studentProfiles.nim))
  return { items }
}
