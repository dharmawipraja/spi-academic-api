import { z } from '@hono/zod-openapi'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../../db/client.ts'
import { IsoDay } from '../../lib/openapi.ts'
import { users } from '../auth/schema.ts'
import { levelEnum } from '../jurusan/schema.ts'
import { partners } from '../partners/schema.ts'
import { currentPeriods, studentProfiles, students } from '../students/schema.ts'
import { latestMagang } from './schema.ts'
import { magangStateSql } from './state.ts'

// The Magang card on Beranda (SAK-109, owner 2026-12-13): a student on magang (Sedang magang) or back and waiting for the
// laporan akhir (Menunggu laporan) sees where, since when and with which dosen pembimbing. Read only, from what staff keep,
// in the Magang page's own words (magangStateSql)
const SHOWN = ['sedang', 'menunggu_laporan'] as const

export const MyMagang = z.object({
  items: z.array(z.object({
    level: z.enum(levelEnum.enumValues),
    state: z.enum(SHOWN),
    // The current tempat magang, and the day the student started there
    place: z.string(),
    placeSince: IsoDay.nullable(),
    // Mulai magang: null when the import didn't know it
    startedOn: IsoDay.nullable(),
    // Kembali dari tempat magang: null while Sedang magang
    endedOn: IsoDay.nullable(),
    supervisor: z.string(),
  })),
}).openapi('MyMagang')
export type MyMagang = z.infer<typeof MyMagang>

const supervisorUser = alias(users, 'supervisor')

/** The signed-in student's magang for the Beranda card, one per program entry on magang or waiting for its laporan. Scoped by userId only. */
export async function myMagang(userId: string): Promise<MyMagang> {
  const state = sql<(typeof SHOWN)[number]>`${magangStateSql}`
  const rows = await db.select({
    level: studentProfiles.level, state, place: partners.name, placeSince: latestMagang.placeSince, startedOn: latestMagang.startedOn,
    endedOn: latestMagang.endedOn, supervisor: supervisorUser.name,
  })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(partners, eq(partners.id, latestMagang.partnerId))
    .innerJoin(supervisorUser, eq(supervisorUser.id, latestMagang.supervisorId))
    .where(and(eq(students.userId, userId), inArray(magangStateSql, [...SHOWN])))
    .orderBy(asc(studentProfiles.createdAt))
  return { items: rows }
}
