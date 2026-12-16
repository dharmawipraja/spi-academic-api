import { and, eq, isNull, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import { LEVELS } from '../../types.ts'
import type { Actor, IntakeWave, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { enrollments } from '../offerings/schema.ts'
import { lockActiveTerm, noActiveTerm } from '../terms/service.ts'
import { tugasAkhir } from '../magang/schema.ts'
import { deleteEmptyGraders, hasGradeParts } from '../magang/grades.ts'
import { addStep, currentPeriod, firstPeriod, removeLatestPeriod } from './periods.ts'
import { leaveClasses, moveClasses } from './classes.ts'
import { cohortMemberships, statusPeriods, studentProfiles, students } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { continueInUse, continueUsed, lockEntryClasses, lockKelas, lockProgram, mapPgError, matchesCohort, notContinuable, notNewestProgram, programOrder, studentNotFound, trainingInProgress } from './service.ts'
import { StudentSummary, load } from './summary.ts'
import type { ProgramKey } from './service.ts'

// Lanjut program, and Urungkan lanjut program

type ContinueInput = { level: Level; jurusanId: string; intakeYear: number; intakeWave?: IntakeWave; angkatan: number; cohortId?: string | null }

/**
 * Lanjut program: the student starts a higher program in the same jurusan, from their newest entry, In house, Cuti or
 * Lulus. The new program is a new entry, In house from today, under the same account, NIM and payment account. A Lulus
 * entry stays as it is. An In house or Cuti one closes as Naik program: a new period, and it leaves its kelas and its
 * classes from the active term on. Its periods and the membership it ended let the step be undone.
 */
export async function continueStudent(id: string, input: ContinueInput, actor: Actor): Promise<StudentSummary> {
  const next: ProgramKey & { angkatan: number; cohortId: string | null } = { level: input.level, jurusanId: input.jurusanId, intakeYear: input.intakeYear, intakeWave: input.intakeWave ?? 'reguler', angkatan: input.angkatan, cohortId: input.cohortId ?? null }
  try {
    return await db.transaction(async (tx) => {
      // No key update, as in updateStudent: a plain update lock would deadlock against Buat kelas kuliah, which waits on
      // the kelas locks below while its enrolment insert takes a key lock on this row
      const [from] = await tx.select().from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
      if (!from) throw studentNotFound()
      // The new program keeps the gelombang it came in with unless staff pick another
      next.intakeWave = input.intakeWave ?? from.intakeWave
      // The student row is shared by all their programs: locked after the entry, as updateStudent does
      const student = firstRow(await tx.select().from(students).where(eq(students.id, from.studentId)).for('no key update'))
      // Its own statement after the lock, so a status change that held the lock first is seen
      const was = await currentPeriod(tx, id)
      if (was.status === 'training') throw trainingInProgress()
      if (was.status === 'keluar' || was.status === 'naik_program') throw notContinuable()
      // Held by student_profiles_previous_profile_id_unique as well, for two requests at once
      if ((await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, id))).length) throw notNewestProgram()
      if (next.jurusanId !== from.jurusanId || LEVELS.indexOf(next.level) <= LEVELS.indexOf(from.level)) throw programOrder()
      const closing = was.status !== 'lulus'
      let classesLeft = 0
      let classesJoined = 0
      const [open] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
      const leaving = closing ? open?.cohortId ?? null : null
      // Both kelas at once, so a Buat kelas kuliah run for either can't cross this and the two can't deadlock; lockProgram
      // then takes the new kelas again in the same mode, which never waits
      await lockKelas(tx, [leaving, next.cohortId])
      await lockProgram(tx, next)
      // Classes follow the kelas from the active term on; with none active nobody knows which are still to come
      const active = await lockActiveTerm(tx)
      if (closing) {
        if (!active && (await tx.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.studentProfileId, id)).limit(1)).length) {
          throw noActiveTerm('Belum ada semester yang berjalan, jadi kelas kuliah mahasiswa ini tidak bisa ditinggalkan. Mulai semester dulu, lalu lanjutkan programnya.')
        }
        // Closed first: the new entry is In house, and a student studies one program at a time (status_periods_one_studying).
        // The membership ends at the period's own created_at (both now()), which is how its undo finds the kelas left.
        await addStep(tx, id, { status: 'naik_program', startedOn: witaDate(new Date()), actor })
        await tx.update(cohortMemberships).set({ endedAt: sql`now()` }).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
        // Later terms' classes go, those of its kelas and any added by hand; the active term's, already marked by the Naik
        // program step, stay on their sheets and count for the new entry's Luluskan; earlier terms are history
        classesLeft = (await leaveClasses(tx, id, 'moved')).length
      }
      const { cohortId, ...program } = next
      const profile = firstRow(await tx
        .insert(studentProfiles)
        .values({ studentId: from.studentId, ...program, previousProfileId: id })
        .returning({ id: studentProfiles.id }))
      await firstPeriod(tx, profile.id, from.studentId, { status: 'in_house', startedOn: witaDate(new Date()) })
      if (cohortId) {
        await tx.insert(cohortMemberships).values({ studentProfileId: profile.id, cohortId })
        classesJoined = (await moveClasses(tx, profile.id, null, cohortId)).joined
      }
      await recordAudit({
        actorId: actor.id, action: 'student.continued', entityType: 'student', entityId: profile.id,
        before: { profileId: id, level: from.level, jurusanId: from.jurusanId, status: was.status, statusSince: was.startedOn, statusReason: was.reason, cohortId: open?.cohortId ?? null },
        after: { nim: student.nim, ...next, ...((classesLeft || classesJoined) && { classesLeft, classesJoined }) }, ip: actor.ip,
      }, tx)
      return (await load(profile.id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

const notContinued = () => new AppError(409, 'NOT_CONTINUED', 'Data ini bukan hasil Lanjut program, atau mahasiswa sudah lanjut lagi ke program berikutnya, jadi tidak ada lanjut program yang bisa diurungkan.')
/**
 * Urungkan lanjut program: undoes Lanjut program while the new entry (`id`) is still untouched. The new entry goes, and
 * the earlier one comes back as it was: an In house or Cuti entry loses its Naik program period and gets its kelas (while the
 * kelas still fits its program and tahun masuk; an In house one also its kelas's classes from the active term on) back;
 * a Lulus entry was never changed. The payment account is left alone.
 */
export async function cancelContinue(id: string, actor: Actor): Promise<StudentSummary> {
  try {
    return await db.transaction(async (tx) => {
      // No key update, as in continueStudent, to stay clear of Buat kelas kuliah's enrolment insert
      const [newer] = await tx.select().from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
      if (!newer) throw studentNotFound()
      if (!newer.previousProfileId) throw notContinued()
      const earlier = firstRow(await tx.select().from(studentProfiles).where(eq(studentProfiles.id, newer.previousProfileId)).for('no key update'))
      if ((await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, id)).limit(1)).length) throw notContinued()
      const was = await currentPeriod(tx, earlier.id)
      const restore = was.status === 'naik_program'
      // The kelas the earlier entry left: Lanjut program ended that membership at its Naik program period's created_at
      const [left] = restore
        ? await tx.select({ id: cohortMemberships.id, cohortId: cohortMemberships.cohortId }).from(cohortMemberships)
          .innerJoin(statusPeriods, and(eq(statusPeriods.studentProfileId, cohortMemberships.studentProfileId), eq(statusPeriods.current, true), eq(statusPeriods.createdAt, cohortMemberships.endedAt)))
          .where(eq(cohortMemberships.studentProfileId, earlier.id))
        : []
      // The newer entry's open kelas and the one the earlier entry left, locked together (lockKelas). Buat kelas kuliah
      // locks the newer one for update, so it has either enrolled the entry before the check below or waits for this
      // delete (else the delete fails on the enrollments FK).
      const [open] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
      const locked = await lockKelas(tx, [open?.cohortId, left?.cohortId])
      // The class rows lock, then the entry's rows: a Simpan nilai on one of them has committed and is seen below, or waits
      // for this delete; Tutup semester can't close a term under it
      await lockActiveTerm(tx)
      await lockEntryClasses(tx, id)
      await tx.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.studentProfileId, id)).for('update')
      if (await continueUsed(tx, id)) throw continueInUse()
      // A tugas akhir (on a magang carried from the earlier entry) is a step staff undo by hand, and so is a nilai of it; dosen
      // picked alone go with the entry
      const [ta] = await tx.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, id))
      if (ta?.driveId) throw new AppError(409, 'TUGAS_AKHIR_ADA', 'Program baru ini sudah punya tugas akhir. Urungkan unggah tugas akhir dulu, lalu urungkan lanjut program.')
      if (ta && await hasGradeParts(tx, { exam: 'tugas_akhir', tugasAkhirId: ta.id })) throw new AppError(409, 'NILAI_ADA', 'Nilai tugas akhirnya sudah diisi. Kosongkan nilainya dulu, lalu urungkan lanjut program.')

      // Back into the kelas it left only while that still fits: Tahun masuk stays editable on a Naik program entry
      const leftKelas = left ? locked.get(left.cohortId) : undefined
      const kelas = leftKelas && matchesCohort(leftKelas, earlier) ? leftKelas.id : null
      // The newer entry goes first: the earlier one may study again only once it is gone (status_periods_one_studying)
      await tx.delete(cohortMemberships).where(eq(cohortMemberships.studentProfileId, id))
      const classesDropped = (await tx.delete(enrollments).where(eq(enrollments.studentProfileId, id)).returning({ id: enrollments.id })).length
      if (ta) {
        await deleteEmptyGraders(tx, { exam: 'tugas_akhir', tugasAkhirId: ta.id })
        await tx.delete(tugasAkhir).where(eq(tugasAkhir.id, ta.id))
      }
      await tx.delete(statusPeriods).where(eq(statusPeriods.studentProfileId, id))
      await tx.delete(studentProfiles).where(eq(studentProfiles.id, id))
      // The membership Naik program ended opens again (Riwayat kelas then shows no leaving), before the period goes, so
      // the classes follow it there as on any return (followStatus, audited as student.classes_followed)
      if (kelas && left) await tx.update(cohortMemberships).set({ endedAt: null }).where(eq(cohortMemberships.id, left.id))
      const back = restore ? (await removeLatestPeriod(tx, earlier.id, actor)).current : was
      const { status, startedOn: statusSince } = back
      await recordAudit({
        actorId: actor.id, action: 'student.continue_cancelled', entityType: 'student', entityId: earlier.id,
        before: { profileId: id, level: newer.level, ...(classesDropped && { classesDropped }) }, after: { status, statusSince }, ip: actor.ip,
      }, tx)
      return (await load(earlier.id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
