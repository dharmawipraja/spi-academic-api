import { and, desc, eq, gt, isNull, ne, or, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { formatWaktu, witaDate } from '../../lib/time.ts'
import { LEVELS, hasTugasAkhir } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { revokeUserSessions } from '../auth/sessions.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { lulusUndoNameOf } from '../graduation/words.ts'
import { jurusan } from '../jurusan/schema.ts'
import { enrollments } from '../offerings/schema.ts'
import { lockActiveTerm, noActiveTerm } from '../terms/service.ts'
import { KasirLookup, lookupKasir } from '../kasir/service.ts'
import { endTemporaryPassword, oldAddressNotice } from '../users/service.ts'
import { noticeOldAddress } from '../users/account-email.ts'
import type { OldAddressNotice } from '../users/account-email.ts'
import { tugasAkhir } from '../magang/schema.ts'
import { lulusUndoName } from '../graduation/join.ts'
import { deleteEmptyGraders, hasGradeParts } from '../magang/grades.ts'
import { addStep, currentPeriod, fixPeriod, periodDate } from './periods.ts'
import type { StatusRefusal } from './periods.ts'
import { statusRefusalOf } from './bulk.ts'
import { moveClasses } from './classes.ts'
import type { ScoreMove } from './classes.ts'
import type { Target } from './bulk.ts'
import { cohortMemberships, priorCourseGrades, studentProfiles, students } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { anotherActive, assertEmergencyComplete, beforePlaceStart, classesInUse, cohortMismatch, cohortNotFound, emailTaken, isAway, isFinal, jurusanNotFound, lockEntryClasses, lockKelas, mapPgError, matchesCohort, nikTaken, nimTaken, notNewestProgram, programOrder, statusReasonRequired, storable, studentNotFound, useMulaiMagang } from './service.ts'
import { StudentSummary, load, sameStudent } from './summary.ts'
import type { StudentFields } from './service.ts'

// Ubah data mahasiswa: one save of the student page, with the rules each field it changes must meet

// `undo` names the Urungkan that takes back a Lulus: the step that made it
const statusLocked = (status: StudentStatus, undo: string) => new AppError(409, 'STATUS_LOCKED', status === 'naik_program'
  ? 'Status Naik program tidak bisa diubah: mahasiswa ini sudah lanjut ke program berikutnya. Bila lanjut programnya keliru, pakai Urungkan lanjut program di data programnya yang baru.'
  : `Status mahasiswa yang sudah Lulus tidak bisa diubah. Bila Lulus-nya keliru, pakai ${undo} dulu.`)
const programHasClasses = () => new AppError(409, 'PROGRAM_HAS_CLASSES', 'Program dan jurusan tidak bisa diubah setelah kelas kuliah mahasiswa ini punya nilai, absensi, kelas yang ditambahkan sendiri atau semester yang sudah ditutup. Untuk program berikutnya, gunakan Lanjut program.')
const programHasPriorGrades = () => new AppError(409, 'PROGRAM_HAS_PRIOR_GRADES', 'Program dan jurusan tidak bisa diubah selama mahasiswa ini punya nilai sebelum sistem. Hapus dulu nilai sebelum sistemnya, lalu ubah program atau jurusannya.')
const nimLocked = (kasir: z.infer<typeof KasirLookup> | undefined) => new AppError(400, 'NIM_LOCKED', kasir?.status === 'unavailable'
  ? 'Kasir tidak bisa dihubungi, jadi NIM ini belum bisa diganti. Coba lagi sebentar lagi.'
  : kasir?.status === 'ambiguous' || kasir?.status === 'unusable' ? kasir.message : 'NIM ini sudah cocok dengan data kasir, jadi hanya bisa diganti ke NIM lain yang ada di kasir.')
const useKembaliMagang = () => new AppError(400, 'USE_KEMBALI_MAGANG', 'Mahasiswa yang kembali dari tempat magang dicatat dengan Kembali dari tempat magang, di halaman Magang atau bagian Magang mahasiswa.')
// The form's words for each refusal of Ubah status (statusRefusal); bulk Ubah status has its own for a list (SKIP_WORDS)
const statusRefused: Record<StatusRefusal, (r: Target) => AppError> = {
  STATUS_LOCKED: (r) => statusLocked(r.status, lulusUndoNameOf(r.lulusVia)),
  SEDANG_MAGANG: () => useKembaliMagang(),
  ANOTHER_PROFILE_ACTIVE: () => anotherActive(),
  BEFORE_MAGANG_START: (r) => beforePlaceStart({ name: r.placeName ?? '', startedOn: r.placeSince! }, 'sekarang'),
  PERIOD_DATE: (r) => periodDate(r.statusSince, null),
}
const programLocked = (status: StudentStatus) => new AppError(409, 'PROGRAM_LOCKED', status === 'naik_program'
  ? 'Program, jurusan dan kelas data yang sudah Naik program tidak bisa diubah: mahasiswa ini sudah lanjut ke program berikutnya.'
  : 'Program, jurusan dan kelas mahasiswa yang sudah Lulus tidak bisa diubah. Untuk program berikutnya, gunakan Lanjut program.')
const USER_KEYS = ['name', 'email', 'phone'] as const
// What belongs to the student, whichever of their programs is edited
const STUDENT_KEYS = ['nim', 'nik', 'gender', 'birthPlace', 'birthDate', 'address', 'emergencyName', 'emergencyRelation', 'emergencyPhone'] as const
// Kept on the status periods
const PERIOD_KEYS = ['status', 'statusSince', 'statusReason'] as const

// Data diri is the student's on every program; any other field is the entry's own
const SHARED_KEYS: readonly string[] = [...USER_KEYS, ...STUDENT_KEYS]

/**
 * Refuses a save over a newer change someone else made to a field it changes: the cards send only what staff changed
 * from what they saw, so a colleague's change to another field is safe, and only the same field would be lost. Runs
 * under the update's row locks, which the other student writes take too, so no such change can commit after it.
 */
async function assertNotChanged(tx: DbOrTx, id: string, keys: readonly string[], version: string, actor: Actor) {
  const touches = (fields: readonly string[]) => sql`${auditLogs.after} ?| array[${sql.join(fields.map((f) => sql`${f}`), sql`, `)}]::text[]`
  const shared = keys.filter((k) => SHARED_KEYS.includes(k))
  // Perbaiki riwayat status (and a Perbaiki of the first magang place, which moves the Training day) writes the period's
  // own names: its day as startedOn, a Cuti or Keluar reason as reason
  const own = keys.filter((k) => !SHARED_KEYS.includes(k)).flatMap((k) => (k === 'statusSince' ? [k, 'startedOn'] : k === 'statusReason' ? [k, 'reason'] : [k]))
  const [newer] = await tx
    .select({ at: auditLogs.createdAt, by: users.name })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(and(
      eq(auditLogs.entityType, 'student'),
      gt(auditLogs.id, Number(version)),
      // My own changes since don't count; a step no one did by hand (no actor) is someone else's
      actor.id ? or(isNull(auditLogs.actorId), ne(auditLogs.actorId, actor.id)) : undefined,
      or(own.length ? and(eq(auditLogs.entityId, id), touches(own)) : undefined, shared.length ? and(sameStudent(id), touches(shared)) : undefined),
    ))
    .orderBy(desc(auditLogs.id))
    .limit(1)
  if (newer) {
    throw new AppError(409, 'STUDENT_CHANGED', `${newer.by ?? 'Orang lain'} sudah mengubah data ini (${formatWaktu(newer.at)}) setelah Anda mulai mengubahnya. Batalkan, lalu ulangi perubahan Anda pada data terbaru.`)
  }
}

/**
 * opts.self: the student saving their own Data diri (SAK-10). They can't fill tempat and tanggal lahir, so a student made
 * before those were required isn't asked for them here.
 */
export async function updateStudent(id: string, { version, fromCohortId, ...patch }: Partial<StudentFields> & { version?: string; fromCohortId?: string | null }, actor: Actor, opts: { self?: boolean } = {}): Promise<StudentSummary> {
  const wanted: Partial<StudentFields> = {
    ...patch,
    nim: patch.nim?.trim().toUpperCase(),
    email: patch.email ? normalizeEmail(patch.email) : patch.email,
  }
  // Kasir is asked before the transaction, and only when the NIM changes: the form sends it with every save
  const [was] = wanted.nim ? await db.select({ nim: students.nim, paidAmount: students.paidAmount }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(studentProfiles.id, id)) : []
  const kasir = was && wanted.nim !== was.nim ? await lookupKasir(wanted.nim!) : undefined
  const figures = storable(kasir?.status === 'found' ? kasir : null)
  // A NIM that matched kasir moves only to another NIM kasir has, so a typo can't drop the student's figures
  const assertNimMovable = (paidAmount: number | null) => {
    if (paidAmount !== null && figures.paidAmount === null) throw nimLocked(kasir)
  }
  if (kasir && was) assertNimMovable(was.paidAmount)
  // Told to the old address once the change committed (SAK-71)
  let notice: OldAddressNotice | null = null
  try {
    const updated = await db.transaction(async (tx) => {
      // No key update: the row's id never changes here, and a plain update lock would also block the key lock that
      // Buat kelas kuliah's enrolment insert takes on it, a deadlock against the kelas locks below
      const [profile] = await tx.select().from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
      if (!profile) throw studentNotFound()
      // Payment is one account for all of the student's programs, so its row is locked too, after the profile as uploadLaporan does
      const student = firstRow(await tx.select().from(students).where(eq(students.id, profile.studentId)).for('no key update'))
      const user = firstRow(await tx.select().from(users).where(eq(users.id, student.userId)).for('update'))
      const [open] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
      // A kelas page that saw the student elsewhere: a colleague moved them since, and this change would undo it (SAK-75)
      if (fromCohortId !== undefined && (open?.cohortId ?? null) !== fromCohortId) {
        const [now] = open ? await tx.select({ label: cohorts.label }).from(cohorts).where(eq(cohorts.id, open.cohortId)) : []
        throw new AppError(409, 'STUDENT_CHANGED', `Mahasiswa ini sudah ${now ? `di kelas ${now.label}` : 'tanpa kelas'}, bukan kelas yang tampil di halaman ini. Muat ulang halamannya, lalu ulangi bila masih perlu.`)
      }
      const cur = await currentPeriod(tx, id)
      const current: StudentFields = {
        nim: student.nim,
        nik: student.nik,
        name: user.name,
        gender: student.gender,
        birthPlace: student.birthPlace,
        birthDate: student.birthDate,
        address: student.address,
        emergencyName: student.emergencyName,
        emergencyRelation: student.emergencyRelation,
        emergencyPhone: student.emergencyPhone,
        intakeYear: profile.intakeYear,
        intakeWave: profile.intakeWave,
        angkatan: profile.angkatan,
        cameFromLevel: profile.cameFromLevel,
        level: profile.level,
        jurusanId: profile.jurusanId,
        status: cur.status,
        statusSince: cur.startedOn,
        statusReason: cur.reason,
        email: user.email,
        phone: user.phone,
        cohortId: open?.cohortId ?? null,
      }
      // A change into Cuti or Keluar needs its reason; any other status drops the reason. A new status begins today unless a day is given.
      const status = wanted.status ?? current.status
      if (!isAway(status)) wanted.statusReason = null
      else if (status !== current.status && !wanted.statusReason) throw statusReasonRequired()
      if (status !== current.status) wanted.statusSince ??= witaDate(new Date())
      const keys = (Object.keys(wanted) as (keyof StudentFields)[]).filter((k) => wanted[k] !== undefined && wanted[k] !== current[k])
      if (!keys.length) return (await load(id, tx))!
      // Data diri needs both birth fields: a student made before they were required is asked for them on the first save
      if (!opts.self && keys.some((k) => SHARED_KEYS.includes(k))) {
        const missing = [wanted.birthPlace ?? current.birthPlace ? null : 'Tempat lahir', wanted.birthDate ?? current.birthDate ? null : 'Tanggal lahir'].filter(Boolean)
        if (missing.length) throw new AppError(422, 'BIRTH_REQUIRED', `${missing.join(' dan ')} wajib diisi. Isi keduanya, lalu simpan lagi.`)
      }
      // Classes follow a kelas move and a status step each by their own rules, which only hold one at a time
      if (keys.includes('status') && keys.includes('cohortId')) throw new AppError(400, 'STATUS_AND_KELAS', 'Status dan kelas tidak bisa diubah sekaligus. Simpan statusnya dulu, lalu pindahkan kelasnya.')
      if (version !== undefined) await assertNotChanged(tx, id, keys, version, actor)
      // Again under the row lock: a sync may have matched the student since the check above, and none can until this commits.
      // A NIM changed since then too was never asked of kasir, so it counts as unknown.
      if (keys.includes('nim')) assertNimMovable(student.paidAmount)
      // A new status meets the rules bulk Ubah status skips by (statusRefusal), said in the form's words; a new Sejak alone
      // on a closed entry is refused the same way
      if (keys.includes('status')) {
        const refused = await statusRefusalOf(tx, id, status, wanted.statusSince!)
        if (refused) throw statusRefused[refused.rule](refused.row)
      } else if (isFinal(cur.status) && keys.includes('statusSince')) throw statusLocked(cur.status, await lulusUndoName(tx, id))
      // Training is entered with Mulai magang; Kembali dari tempat magang, Cuti and Keluar leave it (the magang ends below)
      if (keys.includes('status') && status === 'training') throw useMulaiMagang()
      // What a graduate finished stays as it was: changing it would rewrite the laporan, wisuda and alumni records that hang
      // on it. A Naik program or Lulus entry is history the next program grew from, and it never sits in a kelas.
      const lockedKeys: (keyof StudentFields)[] = isFinal(cur.status) ? ['level', 'jurusanId', 'cohortId'] : []
      if (keys.some((k) => lockedKeys.includes(k))) throw programLocked(cur.status)
      const next = { ...current, ...Object.fromEntries(keys.map((k) => [k, wanted[k]])) } as StudentFields
      assertEmergencyComplete(next)
      // The current and the new kelas, locked together (lockKelas) before any check that reads them: Buat kelas kuliah then
      // either enrolled the student already or waits for this change, and the new kelas can't go before the student is in
      const kelasRead = keys.some((k) => k === 'level' || k === 'jurusanId' || k === 'intakeYear' || k === 'intakeWave' || k === 'cohortId')
      const locked = await lockKelas(tx, kelasRead ? [current.cohortId, next.cohortId] : [])
      let classesDropped = 0
      if (keys.some((k) => k === 'level' || k === 'jurusanId')) {
        // Program and jurusan are corrected while the classes are untouched (owner, 2026-12-08: a new student entered with
        // the wrong program joins classes at once): the kelas fits are secondary, so this answers first. The class rows lock,
        // then the entry's rows, so a Simpan nilai beside this has committed and is seen, or waits.
        await lockActiveTerm(tx)
        await lockEntryClasses(tx, id)
        await tx.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.studentProfileId, id)).for('update')
        if (await classesInUse(tx, id)) throw programHasClasses()
        // Nilai sebelum sistem were checked against this program and jurusan's kurikulum when imported (SAK-23)
        if ((await tx.select({ id: priorCourseGrades.id }).from(priorCourseGrades).where(eq(priorCourseGrades.studentProfileId, id)).limit(1)).length) throw programHasPriorGrades()
        // Only the newest entry can change program (the earlier ones are Lulus or Naik program, locked above; the check is for races)
        if ((await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, id)).limit(1)).length) throw notNewestProgram()
        // The untouched rows go; the kelas's classes of the new kurikulum come with moveClasses below. A class staff took the
        // student out of stays, marked: it is what keeps joinClasses from putting them back (audit 2026-12-09)
        classesDropped = (await tx.delete(enrollments).where(and(eq(enrollments.studentProfileId, id), sql`${enrollments.leftReason} is distinct from 'removed'`)).returning({ id: enrollments.id })).length
      }
      // A program with no tugas akhir keeps none: the document and a nilai of it are undone by hand first, dosen picked alone
      // go with the change (as Urungkan lanjut program does); the entry lock above holds the row still
      const [ta] = keys.includes('level') && !hasTugasAkhir(next.level) ? await tx.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, id)) : []
      if (ta?.driveId) throw new AppError(409, 'TUGAS_AKHIR_ADA', `Program ini sudah punya tugas akhir. Urungkan unggah tugas akhir dulu, lalu ubah programnya ke ${next.level.toUpperCase()}.`)
      if (ta && await hasGradeParts(tx, { exam: 'tugas_akhir', tugasAkhirId: ta.id })) throw new AppError(409, 'NILAI_ADA', `Nilai tugas akhirnya sudah diisi. Kosongkan nilainya dulu, lalu ubah programnya ke ${next.level.toUpperCase()}.`)
      if (ta) {
        await deleteEmptyGraders(tx, { exam: 'tugas_akhir', tugasAkhirId: ta.id })
        await tx.delete(tugasAkhir).where(eq(tugasAkhir.id, ta.id))
      }
      // A continued entry stays a higher program in the jurusan it came from; that entry's program is locked, so no lock here
      if (profile.previousProfileId && keys.some((k) => k === 'level' || k === 'jurusanId')) {
        const earlier = firstRow(await tx.select({ level: studentProfiles.level, jurusanId: studentProfiles.jurusanId }).from(studentProfiles).where(eq(studentProfiles.id, profile.previousProfileId)))
        if (next.jurusanId !== earlier.jurusanId || LEVELS.indexOf(next.level) <= LEVELS.indexOf(earlier.level)) throw programOrder()
      }
      // One record per program for a student: held by student_profiles_one_per_program, which mapPgError turns into SAME_PROGRAM

      if (keys.includes('email') && next.email) {
        const [taken] = await tx.select({ id: users.id }).from(users).where(and(eq(users.email, next.email), ne(users.id, user.id)))
        if (taken) throw emailTaken()
      }
      if (keys.includes('nik') && next.nik) {
        const [taken] = await tx.select({ name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId)).where(and(eq(students.nik, next.nik), ne(students.id, student.id)))
        if (taken) throw nikTaken(taken.name)
      }
      if (keys.includes('nim')) {
        const [taken] = await tx.select({ name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId)).where(and(eq(students.nim, next.nim), ne(students.id, student.id)))
        if (taken) throw nimTaken(taken.name)
      }
      if (keys.includes('jurusanId')) {
        const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, next.jurusanId)).for('share')
        if (!j) throw jurusanNotFound()
      }
      const membershipChanged = keys.includes('cohortId')
      // A kelas mixes programs, so a new program can keep the kelas; the student then swaps to the new kurikulum's classes
      const programInKelas = !membershipChanged && keys.includes('level') && !!next.cohortId
      if (membershipChanged || programInKelas) {
        // Both kelas are locked above, so a Buat kelas kuliah run for the old kelas can't enrol the student into it while
        // they leave. Classes follow the kelas from the active term on; with none active nobody knows which are still to come
        const active = await lockActiveTerm(tx)
        if (!active && (await tx.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.studentProfileId, id)).limit(1)).length) {
          throw noActiveTerm('Belum ada semester yang berjalan, jadi kelas kuliah mahasiswa ini tidak bisa ikut pindah. Mulai semester dulu, lalu pindahkan kelasnya.')
        }
      }
      // The open kelas must still fit after a jurusan, tahun masuk or gelombang change
      if (next.cohortId && (membershipChanged || keys.some((k) => k === 'jurusanId' || k === 'level' || k === 'intakeYear' || k === 'intakeWave'))) {
        const cohort = locked.get(next.cohortId)
        if (!cohort) throw cohortNotFound()
        if (!matchesCohort(cohort, next)) throw cohortMismatch()
      }
      // Written before classes follow, so joining a kelas's classes reads the new program's kurikulum (students/classes.ts)
      const profileKeys = keys.filter((k) => !(PERIOD_KEYS as readonly string[]).includes(k) && k !== 'cohortId' && !(USER_KEYS as readonly string[]).includes(k) && !(STUDENT_KEYS as readonly string[]).includes(k))
      if (profileKeys.length) await tx.update(studentProfiles).set({ ...Object.fromEntries(profileKeys.map((k) => [k, next[k]])), updatedAt: new Date() }).where(eq(studentProfiles.id, id))
      let moved: { left: number; joined: number; scoresMoved: ScoreMove[] } | undefined
      if (membershipChanged) {
        await tx.update(cohortMemberships).set({ endedAt: sql`now()` }).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
        if (next.cohortId) await tx.insert(cohortMemberships).values({ studentProfileId: id, cohortId: next.cohortId })
      }
      if (membershipChanged || programInKelas) moved = await moveClasses(tx, id, current.cohortId, next.status === 'in_house' ? next.cohortId : null)

      // Out of Training to Cuti or Keluar: the step ends the magang as Berhenti on the new status's day
      const stopsMagang = keys.includes('status') && cur.status === 'training'
      if (keys.includes('status')) await addStep(tx, id, { status: next.status, startedOn: next.statusSince!, reason: next.statusReason, actor })
      // Only the Sejak or the reason changed: Perbaiki on the current period, under its rules (one owner per date)
      else if (keys.includes('statusSince') || keys.includes('statusReason')) {
        await fixPeriod(tx, id, cur.id, { startedOn: keys.includes('statusSince') ? next.statusSince! : undefined, reason: keys.includes('statusReason') ? next.statusReason! : undefined })
      }

      const studentKeys = keys.filter((k) => (STUDENT_KEYS as readonly string[]).includes(k))
      if (studentKeys.length) {
        // A new NIM takes its kasir figures, none when kasir doesn't have it
        const fromKasir = keys.includes('nim') ? { ...figures, ...(figures.paidAmount !== null && { balanceUpdatedAt: new Date() }) } : {}
        await tx.update(students).set({ ...Object.fromEntries(studentKeys.map((k) => [k, next[k]])), ...fromKasir, updatedAt: new Date() }).where(eq(students.id, student.id))
      }
      // A student who has left can't sign in (auth/identifier.ts), so the sessions they still hold end here
      if (keys.includes('status') && next.status === 'keluar') await revokeUserSessions(student.userId, {}, tx)
      const userKeys = keys.filter((k): k is (typeof USER_KEYS)[number] => (USER_KEYS as readonly string[]).includes(k))
      if (userKeys.length) await tx.update(users).set({ ...Object.fromEntries(userKeys.map((k) => [k, next[k]])), updatedAt: new Date() }).where(eq(users.id, user.id))
      const passwordEnded = keys.includes('email') && (await endTemporaryPassword(tx, user.id))
      if (keys.includes('email')) notice = await oldAddressNotice(tx, user.id, current.email ?? null)

      const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
      const after = { ...Object.fromEntries(keys.map((k) => [k, next[k]])), ...(classesDropped && { classesDropped }), ...(moved && (moved.left || moved.joined) ? { classesLeft: moved.left, classesJoined: moved.joined, ...(moved.scoresMoved.length && { scoresMoved: moved.scoresMoved }) } : {}), ...(stopsMagang && { magang: 'berhenti' }), ...(passwordEnded && { temporaryPasswordEnded: true }) }
      await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: id, before, after, ip: actor.ip }, tx)
      return (await load(id, tx))!
    })
    if (notice) void noticeOldAddress(notice)
    return updated
  } catch (err) {
    throw mapPgError(err)
  }
}
