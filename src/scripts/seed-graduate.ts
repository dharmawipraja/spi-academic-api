import { eq, sql } from 'drizzle-orm'
import type { DbOrTx } from '../db/client.ts'
import { recordAudit } from '../modules/audit/service.ts'
import { wisudaEntries, wisudaRecords } from '../modules/graduation/schema.ts'
import { magang, tugasAkhir } from '../modules/magang/schema.ts'
import { addStep, currentPeriod } from '../modules/students/periods.ts'
import { studentProfiles } from '../modules/students/schema.ts'
import type { AlumniStatus } from '../modules/students/schema.ts'
import { hasTugasAkhir } from '../types.ts'

type Tx = Parameters<Parameters<DbOrTx['transaction']>[0]>[0]

/**
 * The laporan comes in on `uploadedOn`: the step to `status` that day ends the Training magang as Kembali, and the magang
 * keeps its laporan (ended by it). Inside the caller's transaction, the student's row locked.
 */
// passed: both nilai passed with the dosen pembimbing as penguji, as Luluskan needs (written in the same update)
async function receiveLaporan(tx: Tx, profileId: string, uploadedOn: string, laporanName: string, status: 'in_house' | 'lulus', passed = false) {
  await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, profileId)).for('no key update')
  const p = await currentPeriod(tx, profileId)
  // Its own day as today: a seed for a later date (the tests') may receive a laporan after the real one
  const { magangId } = await addStep(tx, profileId, { status, startedOn: uploadedOn }, uploadedOn)
  if (p.status !== 'training' || !magangId) throw new Error('The laporan seeds need a Training student with an ongoing magang')
  const receivedAt = new Date(`${uploadedOn}T02:00:00Z`)
  await tx.update(magang).set({
    laporanDriveId: `seed-${profileId}`, laporanName, laporanReceivedOn: uploadedOn, laporanReceivedAt: receivedAt, endedByLaporan: true,
    ...(passed && { magangScore: '80', magangScoredAt: receivedAt, ujianLaporanExaminerId: sql`${magang.supervisorId}`, ujianLaporanScore: '82', ujianLaporanScoredAt: receivedAt }),
  }).where(eq(magang.id, magangId))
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
// passed: both nilai passed too, as for a D3 who studies on to semester 5 and its tugas akhir
export async function seedLaporan(db: DbOrTx, g: { profileId: string; uploadedOn: string; laporanName: string; passed?: boolean }): Promise<void> {
  await db.transaction(async (tx) => {
    await receiveLaporan(tx, g.profileId, g.uploadedOn, g.laporanName, 'in_house', g.passed)
  })
}

/**
 * A lunas Training student who graduated, for the seeds, which can't reach Drive: the laporan, both nilai and Luluskan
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
    // Lulus through Luluskan, as every Lulus is since 2026-11-28: both nilai passed, the dosen pembimbing as penguji
    const early = g.laporanOn !== undefined && g.laporanOn < g.uploadedOn
    const { magangId } = await receiveLaporan(tx, g.profileId, early ? g.laporanOn! : g.uploadedOn, g.laporanName, early ? 'in_house' : 'lulus', true)
    const receivedAt = new Date(`${g.uploadedOn}T02:00:00Z`)
    if (early) {
      await addStep(tx, g.profileId, { status: 'lulus', startedOn: g.uploadedOn }, g.uploadedOn)
      await recordAudit({ actorId: null, action: 'student.lulus', entityType: 'student', entityId: g.profileId, before: { status: 'in_house' }, after: { status: 'lulus', statusSince: g.uploadedOn }, ip: null }, tx)
    }
    // A program with a tugas akhir (D3) has it in and passed the same day, its dosen pembimbing as penguji
    const [{ level }] = await tx.select({ level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.id, g.profileId))
    if (hasTugasAkhir(level)) {
      const [{ supervisorId }] = await tx.select({ supervisorId: magang.supervisorId }).from(magang).where(eq(magang.id, magangId))
      await tx.insert(tugasAkhir).values({ studentProfileId: g.profileId, driveId: `seed-ta-${g.profileId}`, name: `Tugas akhir ${g.laporanName}`, receivedOn: g.uploadedOn, receivedAt,
        examinerId: supervisorId, score: '82', scoredAt: receivedAt })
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
