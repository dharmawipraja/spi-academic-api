import { z } from '@hono/zod-openapi'
import { desc, eq } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { examAveragesOf } from '../magang/grades.ts'
import { countedMagang } from '../magang/nilai.ts'
import { tugasAkhir } from '../magang/schema.ts'
import { StudentCourseNilai, studentCourseNilai } from '../offerings/nilai.ts'
import { LEVELS } from '../../types.ts'
import { listPriorGrades } from './prior-grades.ts'
import { studentProfiles, students } from './schema.ts'

// Nilai saya (SAK-6): a student's own nilai, as the staff student page's Nilai section shows them. Only finals: a mata kuliah's
// once complete (SAK-5), an exam's average once its three dosen are done; never a component or aspect score.

const Final = z.object({ final: z.number().nullable() })

export const MyNilai = z.object({
  // Per started semester, oldest first, as GET /api/students/{id}/course-nilai
  terms: StudentCourseNilai.shape.terms,
  // Nilai from before the system, as the staff card lists them; used: the one the transkrip prints
  prior: z.array(z.object({ code: z.string(), name: z.string(), semester: z.number().int(), sks: z.number().int(), score: z.number(), used: z.boolean() })),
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
  const latest = entries.find((e) => !entries.some((x) => x.previous === e.id)) ?? entries[0]
  const [{ terms }, { items }] = await Promise.all([studentCourseNilai(latest.id), listPriorGrades(latest.id)])
  const exams: MyNilai['exams'] = []
  const seen = new Set<string>()
  for (const e of entries) {
    const m = await countedMagang(db, e.id)
    const [ta] = await db.select({ id: tugasAkhir.id }).from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, e.id))
    // A magang carried to a later entry is listed once, under the newest
    const magang = m && !seen.has(m.id) ? m : null
    if (m) seen.add(m.id)
    if (!magang && !ta) continue
    const avg = await examAveragesOf(db, e.id)
    exams.push({ level: e.level, ujianLaporan: magang ? { final: avg.ujianLaporan } : null, tugasAkhir: ta ? { final: avg.tugasAkhir } : null })
  }
  return {
    terms,
    prior: items.map((p) => ({ code: p.code, name: p.nameIndonesian ?? p.name, semester: p.semester, sks: p.sks, score: p.score, used: p.used })),
    exams,
  }
}
