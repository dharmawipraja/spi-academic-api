import { eq } from 'drizzle-orm'
import type { DbOrTx } from '../db/client.ts'
import { recordAudit } from '../modules/audit/service.ts'
import { graduationCandidates, graduationResults } from '../modules/graduation/schema.ts'
import { magang } from '../modules/magang/schema.ts'
import { endMagangForStatus } from '../modules/magang/service.ts'
import { addPeriod, currentPeriod } from '../modules/students/periods.ts'
import { studentProfiles } from '../modules/students/schema.ts'
import type { AlumniStatus } from '../modules/students/schema.ts'

/**
 * A lunas Training student's laporan akhir for the seeds, which can't reach Drive: what `uploadLaporan` does on the
 * upload day (the magang ends as Kembali that day with its laporan, and Lulus begins), placed in `round` when the upload
 * day is on or before its Pendaftaran tutup, else waiting for the next one; then the settled state the seed wants. The student must be Training with an ongoing magang, started through
 * `startMagang`. Not real Drive files: their "Buka di Drive" links lead nowhere.
 */
export async function seedGraduate(db: DbOrTx, g: {
  profileId: string
  uploadedOn: string
  round: { id: string; registrationClosesOn: string }
  laporanName: string
  status?: 'calon' | 'wisuda' | 'sudah_diwisuda'
  feePaidAt?: Date | null
  // The student has gone through the closed round, and kept this Status alumni
  alumni?: { status: AlumniStatus; since: string; workplace: string | null }
}): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, g.profileId)).for('no key update')
    const p = await currentPeriod(tx, g.profileId)
    const magangId = await endMagangForStatus(tx, g.profileId, g.uploadedOn, 'kembali')
    if (p.status !== 'training' || !magangId) throw new Error('seedGraduate needs a Training student with an ongoing magang')
    await tx.update(magang).set({ laporanDriveId: `seed-${g.profileId}`, laporanName: g.laporanName, laporanReceivedOn: g.uploadedOn, laporanReceivedAt: new Date(`${g.uploadedOn}T02:00:00Z`), endedByLaporan: true }).where(eq(magang.id, magangId))
    await recordAudit({
      actorId: null, action: 'magang.returned', entityType: 'student', entityId: g.profileId,
      before: { status: p.status, statusSince: p.startedOn }, after: { status: 'lulus', statusSince: g.uploadedOn, magang: 'kembali' }, ip: null,
    }, tx)
    await recordAudit({ actorId: null, action: 'magang.laporan_uploaded', entityType: 'student', entityId: g.profileId, after: { laporanName: g.laporanName, laporanReceivedOn: g.uploadedOn }, ip: null }, tx)
    await tx.insert(graduationCandidates).values({
      studentProfileId: g.profileId, lulusVia: 'unggah',
      roundId: g.uploadedOn <= g.round.registrationClosesOn ? g.round.id : null, status: g.status ?? 'calon', feePaidAt: g.feePaidAt ?? null,
    })
    await addPeriod(tx, g.profileId, { status: 'lulus', startedOn: g.uploadedOn, magangId })
    if (g.alumni) {
      await tx.update(studentProfiles).set({ alumniStatus: g.alumni.status, alumniSince: g.alumni.since, workplace: g.alumni.workplace, updatedAt: new Date() }).where(eq(studentProfiles.id, g.profileId))
    }
    if (g.alumni) await tx.insert(graduationResults).values({ roundId: g.round.id, studentProfileId: g.profileId, outcome: 'sudah_diwisuda' })
  })
}
