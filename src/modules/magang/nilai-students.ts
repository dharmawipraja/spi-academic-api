import { and, asc, count, desc, eq, isNotNull, or, sql } from 'drizzle-orm'
import { IsoDay } from '../../lib/openapi.ts'
import { unionAll } from 'drizzle-orm/pg-core'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { driveDocument } from '../../lib/pdf-download.ts'
import { users } from '../auth/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { partners } from '../partners/schema.ts'
import { currentPeriods, studentProfiles, students } from '../students/schema.ts'
import { EXAMS, RoleWeights, aspectScoreKey, graderMissingSql } from './exam-sql.ts'
import type { Exam } from './exam-sql.ts'
import { GRADER_ROLES, Grader, examNilaisOf } from './grades.ts'
import type { GraderRole } from './grades.ts'
import { examGrades, latestMagang, magang, tugasAkhir } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

const Document = z.object({ name: z.string(), url: z.string(), receivedOn: IsoDay })

// What a dosen sees of one exam to grade: no payment or wisuda data, and nothing of the other two graders but the average
// once all three are in. The exam's document, once in, is there for every dosen listed on either exam of the student
// (pembimbing or penguji, owner 2026-12-04), as a download through the API (`url`), so no dosen needs the Drive folder
export const NilaiStudent = z.object({
  id: z.string(),
  nim: z.string(),
  name: z.string(),
  jurusan: z.object({ code: z.string(), name: z.string() }),
  level: z.string(),
  ojtPartner: z.string(),
  // The Kembali dari tempat magang day
  returnedOn: IsoDay.nullable(),
  exam: z.enum(EXAMS),
  role: z.enum(GRADER_ROLES),
  // The laporan akhir for the ujian laporan, the tugas akhir for the tugas akhir; null while it is not in
  document: z.union([Document, z.null()]),
  // This dosen's role's weights and own aspects, their result, and the exam's average once all three dosen are done
  weights: RoleWeights,
  scores: Grader.shape.scores,
  result: z.number().nullable(),
  average: z.number().nullable(),
  done: z.number(),
}).openapi('NilaiStudent')
export type NilaiStudent = z.infer<typeof NilaiStudent>

export const NILAI_DOCUMENTS = ['laporan', 'tugas-akhir'] as const
type NilaiDocument = (typeof NILAI_DOCUMENTS)[number]
const documentUrl = (id: string, doc: NilaiDocument) => `/api/me/nilai-students/${id}/${doc}`

// A row is incomplete while one of its role's aspects is empty
const incomplete = graderMissingSql(examGrades.role, (a) => examGrades[aspectScoreKey(a)])

/**
 * The exams a dosen grades, one row each (profile, exam, role, target) for students In house and back from their counted
 * magang. Ujian laporan: the pembimbing always (their row may not exist yet), a penguji once the laporan is in. Tugas
 * akhir: any grader once the document is in. `missing`: one of this dosen's aspects is still empty.
 */
const gradedBy = (dosenId: string) => {
  const ujian = db
    .select({
      profileId: sql<string>`${studentProfiles.id}`.as('profile_id'), exam: sql<string>`'ujian_laporan'`.as('exam'), role: sql<string>`coalesce(${examGrades.role}::text, 'pembimbing')`.as('role'),
      targetId: sql<string>`${magang.id}`.as('target_id'), missing: sql<boolean>`(${examGrades.id} is null or ${incomplete})`.as('missing'),
      hasDocument: sql<boolean>`${magang.laporanDriveId} is not null`.as('has_document'),
    })
    .from(studentProfiles)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(magang, eq(magang.id, latestMagang.magangId))
    // The pembimbing's own row has no dosen_id (it follows the magang's supervisor), every other row names its dosen
    .leftJoin(examGrades, and(eq(examGrades.magangId, magang.id), or(eq(examGrades.dosenId, dosenId), and(eq(examGrades.role, 'pembimbing'), eq(magang.supervisorId, dosenId)))))
    .where(and(eq(currentPeriods.status, 'in_house'), eq(magang.endedAs, 'kembali'), or(eq(magang.supervisorId, dosenId), and(isNotNull(examGrades.id), isNotNull(magang.laporanDriveId))),
      // Not a magang carried from an earlier entry that is Lulus: it graduated on these nilai (NILAI_TERKUNCI, SAK-36)
      sql`not exists (select 1 from current_periods owner where owner.student_profile_id = ${magang.studentProfileId} and owner.student_profile_id <> ${studentProfiles.id} and owner.status = 'lulus')`))
  const ta = db
    .select({
      profileId: sql<string>`${studentProfiles.id}`.as('profile_id'), exam: sql<string>`'tugas_akhir'`.as('exam'), role: sql<string>`${examGrades.role}::text`.as('role'),
      targetId: sql<string>`${tugasAkhir.id}`.as('target_id'), missing: sql<boolean>`${incomplete}`.as('missing'),
      hasDocument: sql<boolean>`true`.as('has_document'),
    })
    .from(examGrades)
    .innerJoin(tugasAkhir, eq(tugasAkhir.id, examGrades.tugasAkhirId))
    .innerJoin(studentProfiles, eq(studentProfiles.id, tugasAkhir.studentProfileId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(magang, eq(magang.id, latestMagang.magangId))
    .where(and(eq(examGrades.dosenId, dosenId), isNotNull(tugasAkhir.driveId), eq(currentPeriods.status, 'in_house'), eq(magang.endedAs, 'kembali')))
  return unionAll(ujian, ta).as('graded_by')
}

export async function nilaiStudentsOf(dosenId: string, q: { page: number; pageSize: number }) {
  const g = gradedBy(dosenId)
  // toGrade: rows still missing this dosen's parts whose document is in, as the list marks them (the Beranda's count)
  const { total, toGrade } = firstRow(await db.select({ total: count(), toGrade: sql<number>`count(*) filter (where ${g.missing} and ${g.hasDocument})`.mapWith(Number) }).from(g))
  const rows = await db
    .select({
      id: studentProfiles.id, nim: students.nim, name: users.name, jurusan: { code: jurusan.code, name: jurusan.name }, level: studentProfiles.level,
      ojtPartner: partners.name, returnedOn: magang.endedOn, exam: g.exam, role: g.role, targetId: g.targetId,
      laporan: { id: magang.laporanDriveId, name: magang.laporanName, receivedOn: magang.laporanReceivedOn },
      ta: { id: tugasAkhir.driveId, name: tugasAkhir.name, receivedOn: tugasAkhir.receivedOn },
    })
    .from(g)
    .innerJoin(studentProfiles, eq(studentProfiles.id, g.profileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(magang, eq(magang.id, latestMagang.magangId))
    .innerJoin(partners, eq(partners.id, latestMagang.partnerId))
    .leftJoin(tugasAkhir, eq(tugasAkhir.studentProfileId, studentProfiles.id))
    // Those missing one of this dosen's aspects first, then by name
    .orderBy(desc(g.missing), asc(users.name), asc(students.nim), asc(g.exam), asc(studentProfiles.id))
    .limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  // Each exam's nilai for the whole page at once
  const idsOf = (exam: Exam) => rows.filter((r) => r.exam === exam).map((r) => r.targetId)
  const [ujian, ta] = await Promise.all([examNilaisOf(db, 'ujian_laporan', idsOf('ujian_laporan')), examNilaisOf(db, 'tugas_akhir', idsOf('tugas_akhir'))])
  const items: NilaiStudent[] = []
  for (const r of rows) {
    const exam = r.exam as Exam
    const found = (exam === 'ujian_laporan' ? ujian : ta).get(r.targetId)
    const nilai = firstRow(found ? [found] : [], 'exam nilai')
    const own = nilai.graders.find((x) => x.role === r.role)!
    const doc = exam === 'ujian_laporan' ? r.laporan : r.ta
    items.push({
      id: r.id, nim: r.nim, name: r.name, jurusan: r.jurusan, level: r.level, ojtPartner: r.ojtPartner, returnedOn: r.returnedOn,
      exam, role: r.role as GraderRole,
      document: doc?.id && doc.name && doc.receivedOn ? { name: doc.name, url: documentUrl(r.id, exam === 'ujian_laporan' ? 'laporan' : 'tugas-akhir'), receivedOn: doc.receivedOn } : null,
      weights: r.role === 'pembimbing' ? nilai.weights.pembimbing : nilai.weights.penguji, scores: own.scores, result: own.result, average: nilai.average, done: nilai.done,
    })
  }
  return { items, page: q.page, pageSize: q.pageSize, total, toGrade }
}

/** The laporan or tugas akhir PDF of a student a dosen is listed for on either exam, read from Drive; 404 for anyone else's */
export async function nilaiDocumentOf(dosenId: string, profileId: string, doc: NilaiDocument) {
  const g = gradedBy(dosenId)
  const [r] = await db
    .select({ laporan: { id: magang.laporanDriveId, name: magang.laporanName }, ta: { id: tugasAkhir.driveId, name: tugasAkhir.name } })
    .from(g)
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, g.profileId))
    .innerJoin(magang, eq(magang.id, latestMagang.magangId))
    .leftJoin(tugasAkhir, eq(tugasAkhir.studentProfileId, g.profileId))
    .where(eq(g.profileId, profileId))
    .limit(1)
  return driveDocument(doc === 'laporan' ? r?.laporan : r?.ta)
}
