import { and, asc, eq, isNull, ne } from 'drizzle-orm'
import type { DbOrTx } from '../db/client.ts'
import { userRoles, users } from '../modules/auth/schema.ts'
import { recordAudit } from '../modules/audit/service.ts'
import { wisudaEntries, wisudaRecords } from '../modules/graduation/schema.ts'
import { FROZEN_WEIGHTS, aspectScoreKey, aspectsOf } from '../modules/magang/exam-sql.ts'
import type { Aspect, Exam, GraderRole } from '../modules/magang/exam-sql.ts'
import { examGrades, magang, tugasAkhir } from '../modules/magang/schema.ts'
import { addStep, currentPeriod } from '../modules/students/periods.ts'
import { studentProfiles } from '../modules/students/schema.ts'
import type { AlumniStatus } from '../modules/students/schema.ts'
import { hasTugasAkhir } from '../types.ts'
import { firstRow } from '../lib/rows.ts'

// Each role fills only its own aspects (exam_grades_role_aspects); the two penguji differ a little, as real ones do
const ASPECT_SCORES: Record<GraderRole, Partial<Record<Aspect, string>>> = {
  pembimbing: { format: '88', bimbingan: '85', ketepatan: '90' },
  penguji_1: { pendahuluan: '82', teori: '80', pembahasan: '85', presentasi: '84', materi: '86' },
  penguji_2: { pendahuluan: '80', teori: '84', pembahasan: '82', presentasi: '86', materi: '83' },
}

type Tx = Parameters<Parameters<DbOrTx['transaction']>[0]>[0]

/**
 * An exam passed by its three graders, each aspect scored as SPI's forms do (weights frozen as the first saved aspect freezes them). The ujian
 * laporan's pembimbing is the magang's supervisor (no dosen on the row); its penguji 1 and 2, and a tugas akhir's three,
 * are other dosen than the supervisor, picked by email.
 */
async function passExam(tx: Tx, exam: Exam, id: string, supervisorId: string, scoredAt: Date) {
  const others = (await tx.select({ id: users.id }).from(users).innerJoin(userRoles, and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen')))
    .where(and(ne(users.id, supervisorId), eq(users.isActive, true))).orderBy(asc(users.email))).map((u) => u.id)
  if (others.length < 2) throw new Error('The seeds need at least three dosen to grade an exam')
  const scores = (role: GraderRole) => ({ role, ...Object.fromEntries(aspectsOf(role).map((a) => [aspectScoreKey(a), ASPECT_SCORES[role][a]])), scoredAt })
  const target = exam === 'ujian_laporan' ? { exam, magangId: id } as const : { exam, tugasAkhirId: id } as const
  if (exam === 'ujian_laporan') await tx.update(magang).set(FROZEN_WEIGHTS).where(and(eq(magang.id, id), isNull(magang.weightFormat)))
  else await tx.update(tugasAkhir).set(FROZEN_WEIGHTS).where(and(eq(tugasAkhir.id, id), isNull(tugasAkhir.weightFormat)))
  await tx.insert(examGrades).values([
    { ...target, ...scores('pembimbing'), dosenId: exam === 'ujian_laporan' ? null : supervisorId },
    { ...target, ...scores('penguji_1'), dosenId: others[0] },
    { ...target, ...scores('penguji_2'), dosenId: others[1] },
  ])
}

/**
 * The laporan comes in on `uploadedOn`: the step to `status` that day ends the Training magang as Kembali, and the magang
 * keeps its laporan (ended by it). Inside the caller's transaction, the student's row locked.
 */
// passed: the nilai ujian laporan magang passed by its three graders, as Luluskan needs
async function receiveLaporan(tx: Tx, profileId: string, uploadedOn: string, laporanName: string, status: 'in_house' | 'lulus', passed = false) {
  await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, profileId)).for('no key update')
  const p = await currentPeriod(tx, profileId)
  // Its own day as today: a seed for a later date (the tests') may receive a laporan after the real one
  const { magangId } = await addStep(tx, profileId, { status, startedOn: uploadedOn }, uploadedOn)
  if (p.status !== 'training' || !magangId) throw new Error('The laporan seeds need a Training student with an ongoing magang')
  const receivedAt = new Date(`${uploadedOn}T02:00:00Z`)
  await tx.update(magang).set({
    laporanDriveId: `seed-${profileId}`, laporanName, laporanReceivedOn: uploadedOn, laporanReceivedAt: receivedAt, endedByLaporan: true,
  }).where(eq(magang.id, magangId))
  if (passed) {
    const { supervisorId } = firstRow(await tx.select({ supervisorId: magang.supervisorId }).from(magang).where(eq(magang.id, magangId)))
    await passExam(tx, 'ujian_laporan', magangId, supervisorId, receivedAt)
  }
  await recordAudit({
    actorId: null, action: 'magang.returned', entityType: 'student', entityId: profileId,
    before: { status: p.status, statusSince: p.startedOn }, after: { status, statusSince: uploadedOn, magang: 'kembali' }, ip: null,
  }, tx)
  await recordAudit({ actorId: null, action: 'magang.laporan_uploaded', entityType: 'student', entityId: profileId, after: { laporanName, laporanReceivedOn: uploadedOn }, ip: null }, tx)
  return { magangId, receivedAt }
}

/**
 * A Training student's laporan akhir before its nilai and Luluskan (Laporan diterima): the magang ends as Kembali on the
 * upload day with its laporan, and the student stays In house, waiting for Luluskan. Not a real Drive file.
 */
// passed: its nilai passed too, as for a D3 who studies on to semester 5 and its tugas akhir
export async function seedLaporan(db: DbOrTx, g: { profileId: string; uploadedOn: string; laporanName: string; passed?: boolean }): Promise<void> {
  await db.transaction(async (tx) => {
    await receiveLaporan(tx, g.profileId, g.uploadedOn, g.laporanName, 'in_house', g.passed)
  })
}

/**
 * A lunas Training student who graduated, for the seeds, which can't reach Drive: the laporan, its nilai and Luluskan
 * all on the upload day (the magang ends as Kembali that day with its laporan, and Lulus begins), placed in `round` when the upload
 * day is on or before its Pendaftaran tutup, else waiting for the next one (its word follows from the fee tick and kasir); then the settled state the seed wants. The student must be Training with an ongoing magang, started through
 * `startMagang`. Not real Drive files: their "Buka di Drive" links lead nowhere.
 */
export async function seedGraduate(db: DbOrTx, g: {
  profileId: string
  uploadedOn: string
  // A program with a tugas akhir (D3): the laporan's day, at the end of its magang semesters; the tugas akhir and Lulus
  // come on `uploadedOn`, In house in between (SPI, 2026-12-01)
  laporanOn?: string
  // The gelombang it joins when the upload day is on or before its Pendaftaran tutup; none, waiting for one
  round?: { id: string; registrationClosesOn: string }
  laporanName: string
  feePaidAt?: Date | null
  // The student was diwisuda (Hadir) at the closed round, and kept this Status alumni
  alumni?: { status: AlumniStatus; since: string; workplace: string | null }
}): Promise<void> {
  await db.transaction(async (tx) => {
    // Lulus through Luluskan, as every Lulus is since 2026-11-28: the nilai ujian laporan magang passed
    const early = g.laporanOn !== undefined && g.laporanOn < g.uploadedOn
    const { magangId } = await receiveLaporan(tx, g.profileId, early ? g.laporanOn! : g.uploadedOn, g.laporanName, early ? 'in_house' : 'lulus', true)
    const receivedAt = new Date(`${g.uploadedOn}T02:00:00Z`)
    if (early) {
      await addStep(tx, g.profileId, { status: 'lulus', startedOn: g.uploadedOn }, g.uploadedOn)
      await recordAudit({ actorId: null, action: 'student.lulus', entityType: 'student', entityId: g.profileId, before: { status: 'in_house' }, after: { status: 'lulus', statusSince: g.uploadedOn }, ip: null }, tx)
    }
    // A program with a tugas akhir (D3) has it in and passed the same day, its dosen pembimbing as penguji
    const { level } = firstRow(await tx.select({ level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.id, g.profileId)))
    if (hasTugasAkhir(level)) {
      const { supervisorId } = firstRow(await tx.select({ supervisorId: magang.supervisorId }).from(magang).where(eq(magang.id, magangId)))
      const { id: tugasAkhirId } = firstRow(await tx.insert(tugasAkhir).values({ studentProfileId: g.profileId, driveId: `seed-ta-${g.profileId}`, name: `Tugas akhir ${g.laporanName}`, receivedOn: g.uploadedOn, receivedAt }).returning({ id: tugasAkhir.id }))
      await passExam(tx, 'tugas_akhir', tugasAkhirId, supervisorId, receivedAt)
    }
    await tx.insert(wisudaRecords).values({ studentProfileId: g.profileId, lulusVia: 'luluskan', feePaidAt: g.feePaidAt ?? null })
    if (g.round && g.uploadedOn <= g.round.registrationClosesOn) {
      await tx.insert(wisudaEntries).values({ roundId: g.round.id, studentProfileId: g.profileId, joinedAt: receivedAt, outcome: g.alumni ? 'hadir' : null })
    }
    if (g.alumni) {
      await tx.update(studentProfiles).set({ alumniStatus: g.alumni.status, alumniSince: g.alumni.since, workplace: g.alumni.workplace, updatedAt: new Date() }).where(eq(studentProfiles.id, g.profileId))
    }
  })
}
