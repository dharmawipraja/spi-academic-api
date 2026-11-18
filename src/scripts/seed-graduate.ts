import { eq } from 'drizzle-orm'
import type { DbOrTx } from '../db/client.ts'
import { recordAudit } from '../modules/audit/service.ts'
import { wisudaEntries, wisudaRecords } from '../modules/graduation/schema.ts'
import { magang } from '../modules/magang/schema.ts'
import { endMagangForStatus } from '../modules/magang/service.ts'
import { addPeriod, currentPeriod } from '../modules/students/periods.ts'
import { studentProfiles } from '../modules/students/schema.ts'
import type { AlumniStatus } from '../modules/students/schema.ts'

/**
 * A lunas Training student's laporan akhir for the seeds, which can't reach Drive: what `uploadLaporan` does on the
 * upload day (the magang ends as Kembali that day with its laporan, and Lulus begins), placed in `round` when the upload
 * day is on or before its Pendaftaran tutup, else waiting for the next one (its word follows from the fee tick and kasir); then the settled state the seed wants. The student must be Training with an ongoing magang, started through
 * `startMagang`. Not real Drive files: their "Buka di Drive" links lead nowhere.
 */
export async function seedGraduate(db: DbOrTx, g: {
  profileId: string
  uploadedOn: string
  round: { id: string; registrationClosesOn: string }
  laporanName: string
  feePaidAt?: Date | null
  // The student was diwisuda (Hadir) at the closed round, and kept this Status alumni
  alumni?: { status: AlumniStatus; since: string; workplace: string | null }
}): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, g.profileId)).for('no key update')
    const p = await currentPeriod(tx, g.profileId)
    const magangId = await endMagangForStatus(tx, g.profileId, g.uploadedOn, 'kembali')
    if (p.status !== 'training' || !magangId) throw new Error('seedGraduate needs a Training student with an ongoing magang')
    const receivedAt = new Date(`${g.uploadedOn}T02:00:00Z`)
    await tx.update(magang).set({ laporanDriveId: `seed-${g.profileId}`, laporanName: g.laporanName, laporanReceivedOn: g.uploadedOn, laporanReceivedAt: receivedAt, endedByLaporan: true }).where(eq(magang.id, magangId))
    await recordAudit({
      actorId: null, action: 'magang.returned', entityType: 'student', entityId: g.profileId,
      before: { status: p.status, statusSince: p.startedOn }, after: { status: 'lulus', statusSince: g.uploadedOn, magang: 'kembali' }, ip: null,
    }, tx)
    await recordAudit({ actorId: null, action: 'magang.laporan_uploaded', entityType: 'student', entityId: g.profileId, after: { laporanName: g.laporanName, laporanReceivedOn: g.uploadedOn }, ip: null }, tx)
    await tx.insert(wisudaRecords).values({ studentProfileId: g.profileId, lulusVia: 'unggah', feePaidAt: g.feePaidAt ?? null })
    if (g.uploadedOn <= g.round.registrationClosesOn) {
      await tx.insert(wisudaEntries).values({ roundId: g.round.id, studentProfileId: g.profileId, joinedAt: receivedAt, outcome: g.alumni ? 'hadir' : null })
    }
    await addPeriod(tx, g.profileId, { status: 'lulus', startedOn: g.uploadedOn, magangId })
    if (g.alumni) {
      await tx.update(studentProfiles).set({ alumniStatus: g.alumni.status, alumniSince: g.alumni.since, workplace: g.alumni.workplace, updatedAt: new Date() }).where(eq(studentProfiles.id, g.profileId))
    }
  })
}
