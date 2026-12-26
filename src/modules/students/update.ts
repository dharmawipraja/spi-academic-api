import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { formatWaktu, witaDate } from '../../lib/time.ts'
import { EMPLOYEE_ROLES, LEVELS, hasTugasAkhir } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { revokeUserSessions } from '../auth/sessions.ts'
import { userRoles, users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { enrollments } from '../offerings/schema.ts'
import { lockActiveTerm, noActiveTerm } from '../terms/service.ts'
import { KasirLookup, lookupKasir } from '../kasir/service.ts'
import { emailMoved } from '../users/service.ts'
import { noticeOldAddress } from '../users/account-email.ts'
import type { OldAddressNotice } from '../users/account-email.ts'
import { tugasAkhir } from '../magang/schema.ts'
import { deleteEmptyGraders, hasGradeParts } from '../magang/grades.ts'
import { addStep, currentPeriod, fixPeriod, periodDate } from './periods.ts'
import type { StatusRefusal } from './periods.ts'
import { statusRefusalOf } from './bulk.ts'
import { moveClasses } from './classes.ts'
import type { ScoreLeft, ScoreMove } from './classes.ts'
import type { Target } from './bulk.ts'
import { cohortMemberships, priorCourseGrades, studentProfiles, students } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import type { Period } from './periods.ts'
import { firstRow } from '../../lib/rows.ts'
import { anotherActive, assertEmergencyComplete, beforePlaceStart, classesInUse, cohortMismatch, cohortNotFound, emailTaken, isAway, isFinal, jurusanNotFound, lockEntryClasses, lockKelas, mapPgError, matchesCohort, nikTaken, nimTaken, notNewestProgram, programOrder, statusReasonRequired, storable, studentNotFound, useMulaiMagang } from './service.ts'
import { StudentSummary, aboutStudent, load } from './summary.ts'
import type { ProgramKey, StudentFields } from './service.ts'

// Ubah data mahasiswa: one save of the student page, with the rules each field it changes must meet

// `undo` names the Urungkan that takes back a Lulus: the step that made it
const statusLocked = (status: StudentStatus) => new AppError(409, 'STATUS_LOCKED', status === 'naik_program'
  ? 'Status Naik program tidak bisa diubah: mahasiswa ini sudah lanjut ke program berikutnya. Bila lanjut programnya keliru, pakai Urungkan lanjut program di data programnya yang baru.'
  : 'Status mahasiswa yang sudah Lulus tidak bisa diubah. Bila Lulus-nya keliru, pakai Urungkan lulus dulu.')
// An account that also holds an employee role signs in as staff: its email, like its password, is Admin Sistem's (Pengguna)
const emailAdminOnly = () => new AppError(403, 'EMAIL_ADMIN_ONLY', 'Akun ini juga akun pegawai. Emailnya diubah Admin Sistem di Pengguna.')
const programHasClasses = () => new AppError(409, 'PROGRAM_HAS_CLASSES', 'Program dan jurusan tidak bisa diubah setelah kelas kuliah mahasiswa ini punya nilai, absensi, kelas yang ditambahkan sendiri atau semester yang sudah ditutup. Untuk program berikutnya, gunakan Lanjut program.')
const programHasPriorGrades = () => new AppError(409, 'PROGRAM_HAS_PRIOR_GRADES', 'Program dan jurusan tidak bisa diubah selama mahasiswa ini punya nilai sebelum sistem. Hapus dulu nilai sebelum sistemnya, lalu ubah program atau jurusannya.')
const nimLocked = (kasir: z.infer<typeof KasirLookup> | undefined) => new AppError(400, 'NIM_LOCKED', kasir?.status === 'unavailable'
  ? 'Kasir tidak bisa dihubungi, jadi NIM ini belum bisa diganti. Coba lagi sebentar lagi.'
  : kasir?.status === 'ambiguous' || kasir?.status === 'unusable' ? kasir.message : 'NIM ini sudah cocok dengan data kasir, jadi hanya bisa diganti ke NIM lain yang ada di kasir.')
const useKembaliMagang = () => new AppError(400, 'USE_KEMBALI_MAGANG', 'Mahasiswa yang kembali dari tempat magang dicatat dengan Kembali dari tempat magang, di halaman Magang atau bagian Magang mahasiswa.')
// The form's words for each refusal of Ubah status (statusRefusal); bulk Ubah status has its own for a list (SKIP_WORDS)
const statusRefused: Record<StatusRefusal, (r: Target) => AppError> = {
  STATUS_LOCKED: (r) => statusLocked(r.status),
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
// The program entry's own columns: every other field, except the kelas, which is a membership (changeKelas). A new field left
// out of these lists would be answered as saved and written nowhere, so it doesn't compile
type OtherKeys = (typeof USER_KEYS)[number] | (typeof STUDENT_KEYS)[number] | (typeof PERIOD_KEYS)[number] | 'cohortId'
const PROFILE_KEYS: readonly string[] = Object.keys({ intakeYear: true, intakeWave: true, angkatan: true, cameFromLevel: true, level: true, jurusanId: true } satisfies Record<Exclude<keyof StudentFields, OtherKeys>, true>)

// Data diri is the student's on every program; any other field is the entry's own
const SHARED_KEYS: readonly string[] = [...USER_KEYS, ...STUDENT_KEYS]

/**
 * Refuses a save over a newer change someone else made to a field it changes: the cards send only what staff changed
 * from what they saw, so a colleague's change to another field is safe, and only the same field would be lost. A change
 * made in Pengguna or Pegawai counts too. Runs under the update's row locks, which the other student writes and those two
 * take too (the users row), so no such change can commit after it.
 */
async function assertNotChanged(tx: DbOrTx, id: string, keys: readonly string[], version: string, actor: Actor) {
  const touches = (fields: readonly string[]) => sql`${auditLogs.after} ?| array[${sql.join(fields.map((f) => sql`${f}`), sql`, `)}]::text[]`
  const shared = keys.filter((k) => SHARED_KEYS.includes(k))
  // Pengguna's row holds every field its form sent, so a shared field counts only where its value changed
  const changed = sql`(${sql.join(shared.map((k) => sql`(${auditLogs.after} ? ${k} and ${auditLogs.before}->>${k} is distinct from ${auditLogs.after}->>${k})`), sql` or `)})`
  // Perbaiki riwayat status (and a Perbaiki of the first magang place, which moves the Training day) writes the period's
  // own names: its day as startedOn, a Cuti or Keluar reason as reason
  const own = keys.filter((k) => !SHARED_KEYS.includes(k)).flatMap((k) => (k === 'statusSince' ? [k, 'startedOn'] : k === 'statusReason' ? [k, 'reason'] : [k]))
  const [newer] = await tx
    .select({ at: auditLogs.createdAt, by: users.name })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(and(
      gt(auditLogs.id, Number(version)),
      // My own changes since don't count; a step no one did by hand (no actor) is someone else's
      actor.id ? or(isNull(auditLogs.actorId), ne(auditLogs.actorId, actor.id)) : undefined,
      or(own.length ? and(eq(auditLogs.entityType, 'student'), eq(auditLogs.entityId, id), touches(own)) : undefined, shared.length ? and(aboutStudent(id), changed) : undefined),
    ))
    .orderBy(desc(auditLogs.id))
    .limit(1)
  if (newer) {
    throw new AppError(409, 'STUDENT_CHANGED', `${newer.by ?? 'Orang lain'} sudah mengubah data ini (${formatWaktu(newer.at)}) setelah Anda mulai mengubahnya. Batalkan, lalu ulangi perubahan Anda pada data terbaru.`)
  }
}

type Keys = (keyof StudentFields)[]
type KelasRow = Omit<ProgramKey, 'level'>

/**
 * The entry, the student and the user, locked in the order the other student writes take them, and the kelas the entry
 * is in now
 */
async function lockStudentRows(tx: DbOrTx, id: string) {
  // No key update: the row's id never changes here, and a plain update lock would also block the key lock that
  // Buat kelas kuliah's enrolment insert takes on it, a deadlock against the kelas locks the save takes later
  const [profile] = await tx.select().from(studentProfiles).where(eq(studentProfiles.id, id)).for('no key update')
  if (!profile) throw studentNotFound()
  // Payment is one account for all of the student's programs, so its row is locked too, after the profile as uploadLaporan does
  const student = firstRow(await tx.select().from(students).where(eq(students.id, profile.studentId)).for('no key update'))
  const user = firstRow(await tx.select().from(users).where(eq(users.id, student.userId)).for('update'))
  const [open] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
  return { profile, student, user, open }
}

// A kelas page that saw the student elsewhere: a colleague moved them since, and this change would undo it (SAK-75)
async function assertKelasAsSeen(tx: DbOrTx, open: { cohortId: string } | undefined, fromCohortId: string | null | undefined) {
  if (fromCohortId !== undefined && (open?.cohortId ?? null) !== fromCohortId) {
    const [now] = open ? await tx.select({ label: cohorts.label }).from(cohorts).where(eq(cohorts.id, open.cohortId)) : []
    throw new AppError(409, 'STUDENT_CHANGED', `Mahasiswa ini sudah ${now ? `di kelas ${now.label}` : 'tanpa kelas'}, bukan kelas yang tampil di halaman ini. Muat ulang halamannya, lalu ulangi bila masih perlu.`)
  }
}

/** The fields as the page shows them now, read from the locked rows */
function currentFields(rows: Awaited<ReturnType<typeof lockStudentRows>>, cur: Period): StudentFields {
  const { profile, student, user, open } = rows
  return {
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
}

/** The rules on the changed fields together, which need nothing read */
function assertFormRules(keys: Keys, wanted: Partial<StudentFields>, current: StudentFields, self: boolean | undefined) {
  // Data diri needs both birth fields: a student made before they were required is asked for them on the first save
  if (!self && keys.some((k) => SHARED_KEYS.includes(k))) {
    const missing = [wanted.birthPlace ?? current.birthPlace ? null : 'Tempat lahir', wanted.birthDate ?? current.birthDate ? null : 'Tanggal lahir'].filter(Boolean)
    if (missing.length) throw new AppError(422, 'BIRTH_REQUIRED', `${missing.join(' dan ')} wajib diisi. Isi keduanya, lalu simpan lagi.`)
  }
  // Classes follow a kelas move and a status step each by their own rules, which only hold one at a time
  if (keys.includes('status') && keys.includes('cohortId')) throw new AppError(400, 'STATUS_AND_KELAS', 'Status dan kelas tidak bisa diubah sekaligus. Simpan statusnya dulu, lalu pindahkan kelasnya.')
}

/**
 * A new status meets the rules bulk Ubah status skips by (statusRefusal), said in the form's words; a new Sejak alone on a
 * closed entry is refused the same way. Training is entered with Mulai magang; Kembali dari tempat magang, Cuti and Keluar
 * leave it (the magang ends with the step).
 */
async function assertStatusChange(tx: DbOrTx, id: string, keys: Keys, status: StudentStatus, statusSince: string | null | undefined, cur: Period) {
  if (keys.includes('status')) {
    const refused = await statusRefusalOf(tx, id, status, statusSince!)
    if (refused) throw statusRefused[refused.rule](refused.row)
  } else if (isFinal(cur.status) && keys.includes('statusSince')) throw statusLocked(cur.status)
  if (keys.includes('status') && status === 'training') throw useMulaiMagang()
}

/**
 * What a graduate finished stays as it was: changing it would rewrite the laporan, wisuda and alumni records that hang on
 * it. A Naik program or Lulus entry is history the next program grew from, and it never sits in a kelas.
 */
function assertFinishedProgramKept(keys: Keys, status: StudentStatus) {
  const lockedKeys: (keyof StudentFields)[] = isFinal(status) ? ['level', 'jurusanId', 'cohortId'] : []
  if (keys.some((k) => lockedKeys.includes(k))) throw programLocked(status)
}

/**
 * Program and jurusan are corrected while the classes are untouched (owner, 2026-12-08: a new student entered with the
 * wrong program joins classes at once): the kelas fits are secondary, so this answers first. The class rows lock, then
 * the entry's rows, so a Simpan nilai beside this has committed and is seen, or waits. Returns how many class rows went.
 */
async function dropClassesForNewProgram(tx: DbOrTx, id: string): Promise<number> {
  await lockActiveTerm(tx)
  await lockEntryClasses(tx, id)
  await tx.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.studentProfileId, id)).for('update')
  if (await classesInUse(tx, id)) throw programHasClasses()
  // Nilai sebelum sistem were checked against this program and jurusan's kurikulum when imported (SAK-23)
  if ((await tx.select({ id: priorCourseGrades.id }).from(priorCourseGrades).where(eq(priorCourseGrades.studentProfileId, id)).limit(1)).length) throw programHasPriorGrades()
  // Only the newest entry can change program (the earlier ones are Lulus or Naik program, locked before; the check is for races)
  if ((await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, id)).limit(1)).length) throw notNewestProgram()
  // The untouched rows go; the kelas's classes of the new kurikulum come when the classes follow. A class staff took the
  // student out of stays, marked: it is what keeps joinClasses from putting them back (audit 2026-12-09)
  return (await tx.delete(enrollments).where(and(eq(enrollments.studentProfileId, id), sql`${enrollments.leftReason} is distinct from 'removed'`)).returning({ id: enrollments.id })).length
}

/**
 * A program with no tugas akhir keeps none: the document and a nilai of it are undone by hand first, dosen picked alone
 * go with the change (as Urungkan lanjut program does); the entry lock holds the row still
 */
async function dropTugasAkhir(tx: DbOrTx, id: string, level: Level) {
  if (hasTugasAkhir(level)) return
  const [ta] = await tx.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, id))
  if (ta?.driveId) throw new AppError(409, 'TUGAS_AKHIR_ADA', `Program ini sudah punya tugas akhir. Urungkan unggah tugas akhir dulu, lalu ubah programnya ke ${level.toUpperCase()}.`)
  if (ta && await hasGradeParts(tx, { exam: 'tugas_akhir', tugasAkhirId: ta.id })) throw new AppError(409, 'NILAI_ADA', `Nilai tugas akhirnya sudah diisi. Kosongkan nilainya dulu, lalu ubah programnya ke ${level.toUpperCase()}.`)
  if (ta) {
    await deleteEmptyGraders(tx, { exam: 'tugas_akhir', tugasAkhirId: ta.id })
    await tx.delete(tugasAkhir).where(eq(tugasAkhir.id, ta.id))
  }
}

// A continued entry stays a higher program in the jurusan it came from; that entry's program is locked, so no lock here
async function assertAfterEarlierProgram(tx: DbOrTx, previousProfileId: string, next: StudentFields) {
  const earlier = firstRow(await tx.select({ level: studentProfiles.level, jurusanId: studentProfiles.jurusanId }).from(studentProfiles).where(eq(studentProfiles.id, previousProfileId)))
  if (next.jurusanId !== earlier.jurusanId || LEVELS.indexOf(next.level) <= LEVELS.indexOf(earlier.level)) throw programOrder()
}

/** A new email on an account that also holds an employee role, a new email, NIK or NIM another user or student holds, or a jurusan that doesn't exist */
async function assertValuesFree(tx: DbOrTx, keys: Keys, next: StudentFields, own: { userId: string; studentId: string }) {
  if (keys.includes('email')) {
    const [pegawai] = await tx.select({ role: userRoles.role }).from(userRoles).where(and(eq(userRoles.userId, own.userId), inArray(userRoles.role, [...EMPLOYEE_ROLES]))).limit(1)
    if (pegawai) throw emailAdminOnly()
  }
  if (keys.includes('email') && next.email) {
    const [taken] = await tx.select({ id: users.id }).from(users).where(and(eq(users.email, next.email), ne(users.id, own.userId)))
    if (taken) throw emailTaken()
  }
  if (keys.includes('nik') && next.nik) {
    const [taken] = await tx.select({ name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId)).where(and(eq(students.nik, next.nik), ne(students.id, own.studentId)))
    if (taken) throw nikTaken(taken.name)
  }
  if (keys.includes('nim')) {
    const [taken] = await tx.select({ name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId)).where(and(eq(students.nim, next.nim), ne(students.id, own.studentId)))
    if (taken) throw nimTaken(taken.name)
  }
  if (keys.includes('jurusanId')) {
    const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, next.jurusanId)).for('share')
    if (!j) throw jurusanNotFound()
  }
}

/**
 * The kelas's locks are held, so a Buat kelas kuliah run for the old kelas can't enrol the student into it while they
 * leave. Classes follow the kelas from the active term on; with none active nobody knows which are still to come.
 */
async function assertClassesCanFollow(tx: DbOrTx, id: string) {
  const active = await lockActiveTerm(tx)
  if (!active && (await tx.select({ id: enrollments.id }).from(enrollments).where(eq(enrollments.studentProfileId, id)).limit(1)).length) {
    throw noActiveTerm('Belum ada semester yang berjalan, jadi kelas kuliah mahasiswa ini tidak bisa ikut pindah. Mulai semester dulu, lalu pindahkan kelasnya.')
  }
}

function assertKelasFits(kelas: KelasRow | undefined, next: StudentFields) {
  if (!kelas) throw cohortNotFound()
  if (!matchesCohort(kelas, next)) throw cohortMismatch()
}

/**
 * Nilai a kelas change would hide (SAK-115), refused until staff agree: `agreed` are the courses the page named, so nilai a
 * dosen filled since are asked about too. Read after the classes moved, by their own rules; the refusal undoes the move.
 */
async function assertNilaiMayStay(tx: DbOrTx, scoresLeft: ScoreLeft[], agreed: string[], who: { name: string; from: string | null; to: string | null }) {
  if (scoresLeft.every((s) => agreed.includes(s.courseId))) return
  const kelas = who.to ?? who.from
  const [k] = kelas ? await tx.select({ label: cohorts.label }).from(cohorts).where(eq(cohorts.id, kelas)) : []
  const nilai = `Nilai ${who.name} untuk ${new Intl.ListFormat('id').format(scoresLeft.map((s) => `${s.code} ${s.name}`))}`
  throw new AppError(409, 'NILAI_TERTINGGAL', who.to
    ? `${nilai} tidak ikut ke kelas ${k?.label}, karena di sana ia tidak mendapat kelas kuliahnya semester ini. Nilainya tetap tersimpan, tetapi tidak tampil lagi dan tidak bisa diisi. Sebaiknya pindahkan setelah Tutup semester.`
    : `${nilai} tidak tampil lagi dan tidak bisa diisi bila ia keluar dari kelas ${k?.label}. Nilainya tetap tersimpan. Sebaiknya keluarkan setelah Tutup semester.`,
  { courses: scoresLeft.map((s) => ({ id: s.courseId, code: s.code, name: s.name })) })
}

/** A new kelas: the open membership ends and the new one begins */
async function changeKelas(tx: DbOrTx, id: string, cohortId: string | null) {
  await tx.update(cohortMemberships).set({ endedAt: sql`now()` }).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
  if (cohortId) await tx.insert(cohortMemberships).values({ studentProfileId: id, cohortId })
}

/**
 * A new status is a step (addStep); only the Sejak or the reason changed is Perbaiki on the current period, under its
 * rules (one owner per date)
 */
async function writeStatus(tx: DbOrTx, id: string, keys: Keys, next: StudentFields, periodId: string, actor: Actor) {
  if (keys.includes('status')) await addStep(tx, id, { status: next.status, startedOn: next.statusSince!, reason: next.statusReason, actor })
  else if (keys.includes('statusSince') || keys.includes('statusReason')) {
    await fixPeriod(tx, id, periodId, { startedOn: keys.includes('statusSince') ? next.statusSince! : undefined, reason: keys.includes('statusReason') ? next.statusReason! : undefined })
  }
}

/** The data diri kept on the user, and what a new email brings with it (emailMoved) */
async function writeUser(tx: DbOrTx, userId: string, keys: Keys, next: StudentFields, oldEmail: string | null) {
  const userKeys = keys.filter((k): k is (typeof USER_KEYS)[number] => (USER_KEYS as readonly string[]).includes(k))
  if (userKeys.length) await tx.update(users).set({ ...Object.fromEntries(userKeys.map((k) => [k, next[k]])), updatedAt: new Date() }).where(eq(users.id, userId))
  return keys.includes('email') ? emailMoved(tx, userId, oldEmail) : { audit: {}, notice: null }
}

/** The audit row's after: the new values, and what followed from them */
function auditAfter(keys: Keys, next: StudentFields, followed: { classesDropped: number; moved?: { left: number; joined: number; scoresMoved: ScoreMove[]; scoresLeft: ScoreLeft[] }; stopsMagang: boolean; email: Awaited<ReturnType<typeof emailMoved>>['audit'] }) {
  const { classesDropped, moved, stopsMagang, email } = followed
  return { ...Object.fromEntries(keys.map((k) => [k, next[k]])), ...(classesDropped && { classesDropped }), ...(moved && (moved.left || moved.joined) ? { classesLeft: moved.left, classesJoined: moved.joined, ...(moved.scoresMoved.length && { scoresMoved: moved.scoresMoved }), ...(moved.scoresLeft.length && { scoresLeft: moved.scoresLeft.map((s) => ({ enrollmentId: s.enrollmentId, course: s.code })) }) } : {}), ...(stopsMagang && { magang: 'berhenti' }), ...email }
}

/**
 * opts.self: the student saving their own Data diri (SAK-10). They can't fill tempat and tanggal lahir, so a student made
 * before those were required isn't asked for them here.
 */
export async function updateStudent(id: string, { version, fromCohortId, leaveNilai, ...patch }: Partial<StudentFields> & { version?: string; fromCohortId?: string | null; leaveNilai?: string[] }, actor: Actor, opts: { self?: boolean } = {}): Promise<StudentSummary> {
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
      const rows = await lockStudentRows(tx, id)
      const { profile, student, user } = rows
      await assertKelasAsSeen(tx, rows.open, fromCohortId)
      const cur = await currentPeriod(tx, id)
      const current = currentFields(rows, cur)
      // A change into Cuti or Keluar needs its reason; any other status drops the reason. A new status begins today unless a day is given.
      const status = wanted.status ?? current.status
      if (!isAway(status)) wanted.statusReason = null
      else if (status !== current.status && !wanted.statusReason) throw statusReasonRequired()
      if (status !== current.status) wanted.statusSince ??= witaDate(new Date())
      const keys = (Object.keys(wanted) as (keyof StudentFields)[]).filter((k) => wanted[k] !== undefined && wanted[k] !== current[k])
      if (!keys.length) return (await load(id, tx))!
      assertFormRules(keys, wanted, current, opts.self)
      if (version !== undefined) await assertNotChanged(tx, id, keys, version, actor)
      // Again under the row lock: a sync may have matched the student since the check above, and none can until this commits.
      // A NIM changed since then too was never asked of kasir, so it counts as unknown.
      if (keys.includes('nim')) assertNimMovable(student.paidAmount)
      await assertStatusChange(tx, id, keys, status, wanted.statusSince, cur)
      assertFinishedProgramKept(keys, cur.status)
      const next = { ...current, ...Object.fromEntries(keys.map((k) => [k, wanted[k]])) } as StudentFields
      assertEmergencyComplete(next)
      // The current and the new kelas, locked together (lockKelas) before any check that reads them: Buat kelas kuliah then
      // either enrolled the student already or waits for this change, and the new kelas can't go before the student is in
      const kelasRead = keys.some((k) => k === 'level' || k === 'jurusanId' || k === 'intakeYear' || k === 'intakeWave' || k === 'cohortId')
      const locked = await lockKelas(tx, kelasRead ? [current.cohortId, next.cohortId] : [])
      const programChanged = keys.some((k) => k === 'level' || k === 'jurusanId')
      const classesDropped = programChanged ? await dropClassesForNewProgram(tx, id) : 0
      if (keys.includes('level')) await dropTugasAkhir(tx, id, next.level)
      if (profile.previousProfileId && programChanged) await assertAfterEarlierProgram(tx, profile.previousProfileId, next)
      // One record per program for a student: held by student_profiles_one_per_program, which mapPgError turns into SAME_PROGRAM
      await assertValuesFree(tx, keys, next, { userId: user.id, studentId: student.id })
      const membershipChanged = keys.includes('cohortId')
      // A kelas mixes programs, so a new program can keep the kelas; the student then swaps to the new kurikulum's classes
      const programInKelas = !membershipChanged && keys.includes('level') && !!next.cohortId
      if (membershipChanged || programInKelas) await assertClassesCanFollow(tx, id)
      // The open kelas must still fit after a jurusan, tahun masuk or gelombang change
      if (next.cohortId && (membershipChanged || keys.some((k) => k === 'jurusanId' || k === 'level' || k === 'intakeYear' || k === 'intakeWave'))) assertKelasFits(locked.get(next.cohortId), next)

      // Written before classes follow, so joining a kelas's classes reads the new program's kurikulum (students/classes.ts)
      const profileKeys = keys.filter((k) => PROFILE_KEYS.includes(k))
      if (profileKeys.length) await tx.update(studentProfiles).set({ ...Object.fromEntries(profileKeys.map((k) => [k, next[k]])), updatedAt: new Date() }).where(eq(studentProfiles.id, id))
      if (membershipChanged) await changeKelas(tx, id, next.cohortId)
      const moved = membershipChanged || programInKelas ? await moveClasses(tx, id, current.cohortId, next.status === 'in_house' ? next.cohortId : null) : undefined
      if (moved) await assertNilaiMayStay(tx, moved.scoresLeft, leaveNilai ?? [], { name: user.name, from: current.cohortId, to: next.cohortId })
      // Out of Training to Cuti or Keluar: the step ends the magang as Berhenti on the new status's day
      const stopsMagang = keys.includes('status') && cur.status === 'training'
      await writeStatus(tx, id, keys, next, cur.id, actor)
      const studentKeys = keys.filter((k) => (STUDENT_KEYS as readonly string[]).includes(k))
      if (studentKeys.length) {
        // A new NIM takes its kasir figures, none when kasir doesn't have it
        const fromKasir = keys.includes('nim') ? { ...figures, ...(figures.paidAmount !== null && { balanceUpdatedAt: new Date() }) } : {}
        await tx.update(students).set({ ...Object.fromEntries(studentKeys.map((k) => [k, next[k]])), ...fromKasir, updatedAt: new Date() }).where(eq(students.id, student.id))
      }
      // A student who has left can't sign in (auth/identifier.ts), so the sessions they still hold end here
      if (keys.includes('status') && next.status === 'keluar') await revokeUserSessions(student.userId, {}, tx)
      const written = await writeUser(tx, user.id, keys, next, current.email ?? null)
      if (written.notice) notice = written.notice

      const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
      const after = auditAfter(keys, next, { classesDropped, moved, stopsMagang, email: written.audit })
      await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: id, before, after, ip: actor.ip }, tx)
      return (await load(id, tx))!
    })
    if (notice) void noticeOldAddress(notice)
    return updated
  } catch (err) {
    throw mapPgError(err)
  }
}
