import { z } from '@hono/zod-openapi'
import { IsoInstant } from '../../lib/openapi.ts'
import { and, desc, eq, inArray, isNotNull, max } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { examAveragesOf } from '../magang/grades.ts'
import { countedMagang } from '../magang/nilai.ts'
import { examGrades, tugasAkhir } from '../magang/schema.ts'
import { StudentCourseNilai, studentCourseNilai } from '../offerings/nilai.ts'
import { LEVELS } from '../../types.ts'
import { listPriorGrades } from './prior-grades.ts'
import { priorCourseGrades, studentProfiles, students } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

// Nilai saya (SAK-6): a student's own nilai, as the staff student page's Nilai section shows them. Only finals: a mata kuliah's
// once complete (SAK-5), an exam's average once its three dosen are done; never a component or aspect score.

// scoredAt: the latest of its graders' saves, null before any
const Final = z.object({ final: z.number().nullable(), scoredAt: IsoInstant.nullable() })

export const MyNilai = z.object({
  // Per started semester, oldest first, as GET /api/students/{id}/course-nilai
  terms: StudentCourseNilai.shape.terms,
  // Nilai from before the system, as the staff card lists them; used: the one the transkrip prints
  // level: the program entry it was imported on (the same course can be on two)
  prior: z.array(z.object({ id: z.string(), level: z.enum(LEVELS), code: z.string(), name: z.string(), semester: z.number().int(), sks: z.number().int(), score: z.number(), used: z.boolean() })),
  // Per program entry, newest first: the nilai ujian laporan magang of its counted magang, and the D3 tugas akhir; null when there is none
  exams: z.array(z.object({ level: z.enum(LEVELS), ujianLaporan: Final.nullable(), tugasAkhir: Final.nullable() })),
}).openapi('MyNilai')
export type MyNilai = z.infer<typeof MyNilai>

/** The signed-in student's nilai over every program entry of theirs. Scoped by userId only. */
export async function myNilai(userId: string): Promise<MyNilai> {
  const entries = await db.select({ id: studentProfiles.id, level: studentProfiles.level, previous: studentProfiles.previousProfileId })
    .from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(students.userId, userId)).orderBy(desc(studentProfiles.createdAt))
  if (!entries.length) return { terms: [], prior: [], exams: [] }
  // The newest entry: no other entry continues from it. Its chain holds every earlier one.
  const latest = entries.find((e) => !entries.some((x) => x.previous === e.id)) ?? firstRow(entries)
  const [{ terms }, { items }] = await Promise.all([studentCourseNilai(latest.id), listPriorGrades(latest.id)])
  const exams: MyNilai['exams'] = []
  const seen = new Set<string>()
  for (const e of entries) {
    // Only a magang that came back (Kembali) is graded, as the staff page shows it: one still running or ended Berhenti never is
    const counted = await countedMagang(db, e.id)
    const m = counted?.endedAs === 'kembali' ? counted : null
    // A tugas akhir is one once its document is in: a row with only its dosen picked shows nothing (ARCHITECTURE.md)
    const [ta] = await db.select({ id: tugasAkhir.id }).from(tugasAkhir).where(and(eq(tugasAkhir.studentProfileId, e.id), isNotNull(tugasAkhir.driveId)))
    // A magang carried to a later entry is listed once, under the newest
    const magang = m && !seen.has(m.id) ? m : null
    if (m) seen.add(m.id)
    if (!magang && !ta) continue
    const avg = await examAveragesOf(db, e.id)
    const lastSaved = async (where: ReturnType<typeof eq>) => (await db.select({ at: max(examGrades.scoredAt) }).from(examGrades).where(where))[0]?.at?.toISOString() ?? null
    exams.push({
      level: e.level,
      ujianLaporan: magang ? { final: avg.ujianLaporan, scoredAt: await lastSaved(eq(examGrades.magangId, magang.id)) } : null,
      tugasAkhir: ta ? { final: avg.tugasAkhir, scoredAt: await lastSaved(eq(examGrades.tugasAkhirId, ta.id)) } : null,
    })
  }
  const entryOf = new Map(items.length ? (await db.select({ id: priorCourseGrades.id, entry: priorCourseGrades.studentProfileId }).from(priorCourseGrades).where(inArray(priorCourseGrades.id, items.map((p) => p.id)))).map((r) => [r.id, r.entry]) : [])
  const levelOf = new Map(entries.map((e) => [e.id, e.level]))
  return {
    terms,
    prior: items.map((p) => ({ id: p.id, level: levelOf.get(entryOf.get(p.id)!)!, code: p.code, name: p.nameIndonesian ?? p.name, semester: p.semester, sks: p.sks, score: p.score, used: p.used })),
    exams,
  }
}
