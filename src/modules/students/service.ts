import { and, asc, eq, exists, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../db/errors.ts'
import { driveDocument } from '../../lib/pdf-download.ts'
import { UNUSABLE_PASSWORD_HASH } from '../../lib/passwords.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import type { Actor, IntakeWave, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { userRoles, users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { wisudaRecords } from '../graduation/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { classOfferings, enrollments, meetingAttendance } from '../offerings/schema.ts'
import { isUsableAccount, kasirFigures, lookupKasir } from '../kasir/service.ts'
import { insertAccount } from '../users/service.ts'
import { latestMagang, magang, tugasAkhir } from '../magang/schema.ts'
import { insertMagang } from '../magang/service.ts'
import { firstPeriod, periodsOf } from './periods.ts'
import { moveClasses } from './classes.ts'
import { STUDENT_STATUS_LABELS, cohortMemberships, priorCourseGrades, studentProfiles, students } from './schema.ts'
import type { Gender, StudentStatus } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { StudentSummary, load } from './summary.ts'

export const STUDENT_DOCUMENTS = ['laporan', 'tugas-akhir'] as const
export type StudentDocument = (typeof STUDENT_DOCUMENTS)[number]
// Never a Drive link (owner, 2026-12-04): the file comes through the app, from studentDocumentOf
export const studentDocumentUrl = (profileId: string, doc: StudentDocument) => `/api/students/${profileId}/${doc}`

/** The laporan akhir (of the latest magang, as the student page shows it) or the D3 tugas akhir PDF, read from Drive */
export async function studentDocumentOf(profileId: string, doc: StudentDocument) {
  if (doc === 'laporan') {
    const [m] = await db.select({ id: latestMagang.laporanDriveId, name: latestMagang.laporanName }).from(latestMagang).where(eq(latestMagang.studentProfileId, profileId))
    return driveDocument(m)
  }
  const [t] = await db.select({ id: tugasAkhir.driveId, name: tugasAkhir.name }).from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, profileId))
  return driveDocument(t)
}

export const studentNotFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')

// An import names a student by NIM (any case) and program: the program entry's key
export const entryKey = (nim: string, level: string) => `${nim.toUpperCase()}|${level}`
export type ProgramEntry = { id: string; nim: string; level: Level }
/** The program entries of the NIMs an import's rows name, by entryKey */
export async function entriesByNim(rows: { nim: string }[]): Promise<Map<string, ProgramEntry>> {
  const nims = [...new Set(rows.map((r) => r.nim.toUpperCase()))]
  const entries = nims.length
    ? await db.select({ id: studentProfiles.id, nim: students.nim, level: studentProfiles.level }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(inArray(sql`upper(${students.nim})`, nims))
    : []
  return new Map(entries.map((e) => [entryKey(e.nim, e.level), e]))
}
export const cohortNotFound = () => new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')
export const jurusanNotFound = () => new AppError(404, 'JURUSAN_NOT_FOUND', 'Jurusan tidak ditemukan')
// Names the student who holds it and points to Lanjut program, which is what staff meant when a student's next program
// reuses the NIM. Two saves at the same instant don't know the name (mapPgError), so it is optional.
const heldBy = (what: string, name?: string) => `${what} ini sudah dipakai ${name ?? 'mahasiswa lain'}. Untuk program berikutnya, gunakan Lanjut program.`
export const nimTaken = (name?: string) => new AppError(409, 'NIM_TAKEN', heldBy('NIM', name))
export const nikTaken = (name?: string) => new AppError(409, 'NIK_TAKEN', heldBy('NIK', name))
export const cameFromNotLower = () => new AppError(400, 'CAME_FROM_NOT_LOWER', 'Asal harus program di bawah Program')
const cameFromContinued = () => new AppError(400, 'CAME_FROM_CONTINUED', 'Asal tidak diisi untuk data hasil Lanjut program: asalnya sudah tercatat di data sebelumnya')
export const emailTaken = () => new AppError(409, 'EMAIL_TAKEN', 'Email sudah digunakan')
export const anotherActive = (details?: unknown) => new AppError(409, 'ANOTHER_PROFILE_ACTIVE', 'Mahasiswa ini sudah punya data lain yang berstatus In house, Magang atau Cuti', details)
export const cohortMismatch = () => new AppError(400, 'COHORT_MISMATCH', 'Kelas harus sesuai jurusan, tahun masuk dan gelombang masuk mahasiswa')
// Names who was picked (M-38); an id that matches nobody is a dosen that no longer exists
const notALecturer = (name?: string) => new AppError(400, 'NOT_A_LECTURER', name ? `${name} bukan dosen aktif. Pilih dosen lain.` : 'Dosen ini tidak ditemukan. Pilih dosen lain.')
export const STATUS_REASON_REQUIRED = 'Alasan wajib diisi untuk status Cuti dan Keluar'
export const statusReasonRequired = () => new AppError(400, 'STATUS_REASON_REQUIRED', STATUS_REASON_REQUIRED)
// A magang is its own record now: Training begins with Mulai magang and ends with Kembali dari tempat magang, Cuti or Keluar
export const useMulaiMagang = () => new AppError(400, 'USE_MULAI_MAGANG', 'Status Magang dimulai dengan Mulai magang, di halaman Magang atau bagian Magang mahasiswa.')
// A day that puts a magang's dates out of order, such as an end before its last place began
const beforeMagangStart = (message: string) => new AppError(400, 'BEFORE_MAGANG_START', message)
// That end, named with the place and its day (M-23); `which` is "sekarang" for a running magang
export const beforePlaceStart = (place: { name: string; startedOn: string }, which: 'sekarang' | 'yang terakhir') =>
  beforeMagangStart(`Tempat magangnya ${which}, ${place.name}, mulai ${formatTanggal(place.startedOn)}. Pilih tanggal pada atau setelahnya.`)
// Names the rule, not only a choice of program
const sameProgram = () => new AppError(400, 'SAME_PROGRAM', 'Mahasiswa ini sudah punya data lain untuk program dan jurusan yang sama. Satu orang hanya punya satu data per program.')
export const trainingInProgress = () => new AppError(409, 'TRAINING_IN_PROGRESS', 'Catat Kembali dari tempat magang dulu, lalu lanjutkan program.')
export const notContinuable = () => new AppError(409, 'NOT_CONTINUABLE', 'Lanjut program hanya untuk mahasiswa In house, Cuti atau Lulus, bukan yang Keluar atau sudah Naik program')
export const notNewestProgram = () => new AppError(409, 'NOT_NEWEST_PROGRAM', 'Mahasiswa ini sudah lanjut ke program berikutnya. Lanjut program hanya dari data programnya yang terbaru.')
export const programOrder = () => new AppError(400, 'PROGRAM_ORDER', 'Program harus lebih tinggi dari program sebelumnya, di jurusan yang sama')

// Lulus and Naik program close an entry for good: neither is set or changed by hand
export const isFinal = (status: StudentStatus): boolean => status === 'lulus' || status === 'naik_program'

// Cuti and Keluar carry a reason; no other status does
export const isAway = (status: StudentStatus): boolean => status === 'cuti' || status === 'keluar'

export type Figures = ReturnType<typeof kasirFigures>
// The figures a student row takes from kasir. An account with a negative amount is not usable (isUsableAccount), so it
// counts as none, like a NIM kasir doesn't have.
export const storable = (a: Parameters<typeof isUsableAccount>[0] | null | undefined): Figures => kasirFigures(a && isUsableAccount(a) ? a : null)

// Same rule as a class offering's lecturers: an active user holding the dosen role
export const hasDosenRole = exists(db.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen'))))
const isDosen = and(eq(users.isActive, true), hasDosenRole)

// The dosen's row is share-locked until the caller commits: deactivating the dosen (which locks the row, then counts the
// Training students they supervise) waits for this change and sees it, or goes first and this then finds them inactive
export async function assertLecturer(tx: DbOrTx, id: string, message?: string): Promise<void> {
  // Lock, then look in a second statement: its snapshot is taken after whatever change the lock waited for, a lost dosen role included
  await tx.select({ id: users.id }).from(users).where(eq(users.id, id)).for('share')
  const [found] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, id), isDosen))
  if (found) return
  if (message) throw new AppError(400, 'NOT_A_LECTURER', message)
  throw notALecturer((await tx.select({ name: users.name }).from(users).where(eq(users.id, id)))[0]?.name)
}

// Races past the pre-checks land on these unique constraints
export const mapPgError = (err: unknown): unknown => {
  const { code, constraint } = pgError(err)
  // A nilai sebelum sistem imported beside Urungkan lanjut program: the entry is in use after all
  if (code === '23503' && constraint === 'prior_course_grades_student_profile_id_student_profiles_id_fk') return continueInUse()
  if (code === '23514' && constraint === 'student_profiles_came_from_lower') return cameFromNotLower()
  if (code === '23514' && constraint === 'student_profiles_came_from_alone') return cameFromContinued()
  if (code !== '23505') return err
  if (constraint === 'users_email_unique') return emailTaken()
  if (constraint === 'students_nim_unique') return nimTaken()
  if (constraint === 'students_nik_unique') return nikTaken()
  if (constraint === 'status_periods_one_studying') return anotherActive()
  if (constraint === 'student_profiles_one_per_program') return sameProgram()
  if (constraint === 'student_profiles_previous_profile_id_unique') return notNewestProgram()
  return err
}

export type StudentFields = {
  nim: string
  nik: string | null
  name: string
  gender: Gender
  // Null only for a student made before both became required; every save of Data diri fills them
  birthPlace: string | null
  birthDate: string | null
  address: string | null
  emergencyName: string | null
  emergencyRelation: string | null
  emergencyPhone: string | null
  intakeYear: number
  intakeWave: IntakeWave
  angkatan: number
  cameFromLevel: Level | null
  level: Level
  jurusanId: string
  status: StudentStatus
  statusSince: string | null
  statusReason: string | null
  email: string | null
  phone: string | null
  cohortId: string | null
}

export const cohortColumns = { id: cohorts.id, jurusanId: cohorts.jurusanId, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label, jurusanCode: jurusan.code }

export type ProgramKey = { jurusanId: string; level: Level; intakeYear: number; intakeWave: IntakeWave }
// A kelas is one jurusan and one intake; its students may be of any program (SPI, 2026-11-27)
export const matchesCohort = (c: Omit<ProgramKey, 'level'>, s: ProgramKey) =>
  c.jurusanId === s.jurusanId && c.intakeYear === s.intakeYear && c.intakeWave === s.intakeWave

// Every kelas a change needs, share-locked in one statement in id order, the order Buat kelas kuliah locks its kelas in
// (for update), so the two never wait on each other in a cycle. A caller takes all its kelas here, before anything else
// locks one: a later lock on a lower id would break the order. Shared is enough for every caller (none changes the kelas
// row), and unlike for update it doesn't block the key lock a membership insert takes on the kelas.
export async function lockKelas(tx: DbOrTx, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((c): c is string => !!c))].sort()
  const rows = wanted.length
    ? await tx.select({ id: cohorts.id, jurusanId: cohorts.jurusanId, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave }).from(cohorts).where(inArray(cohorts.id, wanted)).orderBy(asc(cohorts.id)).for('share')
    : []
  return new Map(rows.map((r) => [r.id, r]))
}

// Only the Excel import places a new student, mid-magang or back from it: its Mulai may be unknown
export type Placement = { ojtPartnerId: string; supervisorId: string; startedOn: string | null; endedOn?: string }

// The account, its student row, its profile, its first status period, a magang with a placement and, with a kelas, an
// open membership, inside the caller's transaction; returns the profile ID and how many kelas kuliah it joined. The
// password is random and never shown: staff hand out accounts later, so no one knows it.
export async function insertStudent(tx: DbOrTx, s: StudentFields & Figures & { passwordHash: string; placement: Placement | null; fromImport?: boolean }, actor: Actor): Promise<{ id: string; classesJoined: number }> {
  assertEmergencyComplete(s)
  const userId = await insertAccount(tx, { name: s.name, email: s.email, phone: s.phone, roles: ['mahasiswa'], passwordHash: s.passwordHash }, actor)
  const student = firstRow(await tx
    .insert(students)
    .values({ userId, nim: s.nim, nik: s.nik, gender: s.gender, birthPlace: s.birthPlace, birthDate: s.birthDate, address: s.address, emergencyName: s.emergencyName, emergencyRelation: s.emergencyRelation, emergencyPhone: s.emergencyPhone, totalFee: s.totalFee, paidAmount: s.paidAmount, balanceUpdatedAt: s.paidAmount === null ? null : new Date() })
    .returning({ id: students.id }))
  const profile = firstRow(await tx
    .insert(studentProfiles)
    .values({
      studentId: student.id,
      intakeYear: s.intakeYear,
      intakeWave: s.intakeWave,
      angkatan: s.angkatan,
      cameFromLevel: s.cameFromLevel,
      jurusanId: s.jurusanId,
      level: s.level,
      fromImport: s.fromImport ?? false,
    })
    .returning({ id: studentProfiles.id }))
  // Training began with this magang's Mulai, and an In house row back from magang with its end (Kembali)
  const { placement: m } = s
  const magangId = m ? await insertMagang(tx, { profileId: profile.id, supervisorId: m.supervisorId, partnerId: m.ojtPartnerId, startedOn: m.startedOn, fromImport: true, ...(m.endedOn && { endedOn: m.endedOn, endedAs: 'kembali' as const }) }) : null
  await firstPeriod(tx, profile.id, student.id, { status: s.status, startedOn: s.statusSince, reason: s.statusReason, magangId })
  if (!s.cohortId) return { id: profile.id, classesJoined: 0 }
  await tx.insert(cohortMemberships).values({ studentProfileId: profile.id, cohortId: s.cohortId })
  // A student who arrives after Buat kelas kuliah joins the kelas's classes at once, as one who changes kelas does
  const { joined } = await moveClasses(tx, profile.id, null, s.status === 'in_house' ? s.cohortId : null)
  return { id: profile.id, classesJoined: joined }
}

type StudentInput = {
  nim: string
  nik?: string | null
  name: string
  gender: Gender
  birthPlace: string
  birthDate: string
  address?: string | null
  emergencyName?: string | null
  emergencyRelation?: string | null
  emergencyPhone?: string | null
  intakeYear: number
  intakeWave?: IntakeWave
  angkatan: number
  cameFromLevel?: Level | null
  level: Level
  jurusanId: string
  status?: StudentStatus
  statusSince?: string
  statusReason?: string
  email?: string | null
  phone: string
  cohortId?: string | null
}

// Shared locks: the jurusan and the kelas can't be deleted before the student is in
export async function lockProgram(tx: DbOrTx, s: ProgramKey & { cohortId: string | null }): Promise<void> {
  const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, s.jurusanId)).for('share')
  if (!j) throw jurusanNotFound()
  if (!s.cohortId) return
  const [cohort] = await tx.select(cohortColumns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(eq(cohorts.id, s.cohortId)).for('share')
  if (!cohort) throw cohortNotFound()
  if (!matchesCohort(cohort, s)) throw cohortMismatch()
}

export async function createStudent(rest: StudentInput, actor: Actor): Promise<StudentSummary> {
  const status = rest.status ?? 'in_house'
  if (isAway(status) && !rest.statusReason) throw statusReasonRequired()
  // Training is entered only with Mulai magang (or the import, mid-magang at go-live): a new student is never Training
  if (status === 'training') throw useMulaiMagang()
  const fields: StudentFields = {
    ...rest,
    nim: rest.nim.trim().toUpperCase(),
    nik: rest.nik ?? null,
    address: rest.address ?? null,
    emergencyName: rest.emergencyName ?? null,
    emergencyRelation: rest.emergencyRelation ?? null,
    emergencyPhone: rest.emergencyPhone ?? null,
    // Left out, it is the kelas's own gelombang, so a caller that only picks the kelas can't mismatch it
    intakeWave: rest.intakeWave ?? (rest.cohortId ? (await db.select({ w: cohorts.intakeWave }).from(cohorts).where(eq(cohorts.id, rest.cohortId)))[0]?.w : undefined) ?? 'reguler',
    cameFromLevel: rest.cameFromLevel ?? null,
    status,
    statusSince: rest.statusSince ?? witaDate(new Date()),
    statusReason: isAway(status) ? rest.statusReason! : null,
    email: rest.email ? normalizeEmail(rest.email) : null,
    cohortId: rest.cohortId ?? null,
  }
  // Asked before the transaction; a NIM kasir doesn't have, or kasir being down, saves the student without figures
  const kasir = await lookupKasir(fields.nim)
  const figures = storable(kasir.status === 'found' ? kasir : null)
  try {
    return await db.transaction(async (tx) => {
      await lockProgram(tx, fields)
      const holder = (col: typeof students.nim | typeof students.nik, v: string) =>
        tx.select({ name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId)).where(eq(col, v)).then((r) => r[0])
      const taken = await holder(students.nim, fields.nim)
      if (taken) throw nimTaken(taken.name)
      // A NIK is one person: the same one under another NIM would be the same human entered twice
      const nikHolder = fields.nik ? await holder(students.nik, fields.nik) : undefined
      if (nikHolder) throw nikTaken(nikHolder.name)
      const { id, classesJoined } = await insertStudent(tx, { ...fields, ...figures, passwordHash: UNUSABLE_PASSWORD_HASH, placement: null }, actor)
      await recordAudit({ actorId: actor.id, action: 'student.created', entityType: 'student', entityId: id, after: { ...fields, ...(classesJoined && { classesJoined }) }, ip: actor.ip }, tx)
      return (await load(id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export const continueInUse = () => new AppError(409, 'CONTINUE_IN_USE', 'Program baru ini sudah dipakai (bukan In house lagi, atau sudah punya nilai, absensi, kelas kuliah yang ditambahkan sendiri atau di semester yang sudah ditutup, catatan magang atau data kelulusan), jadi lanjut programnya tidak bisa diurungkan.')

/**
 * The entry's class rows are someone's work: a nilai, an absensi, a class added by hand, or a row in a closed semester (its
 * list never changes, even in its nilai days). Rows it joined by itself and nobody touched can go with a change of program.
 */
export async function classesInUse(tx: DbOrTx, id: string): Promise<boolean> {
  return !!(await tx.select({ id: enrollments.id }).from(enrollments).where(and(eq(enrollments.studentProfileId, id), or(
    eq(enrollments.source, 'manual'), isNotNull(enrollments.scoreKehadiran), isNotNull(enrollments.scoreTugas), isNotNull(enrollments.scoreSikap),
    isNotNull(enrollments.scorePraktik), isNotNull(enrollments.scoreUjian)))).limit(1)).length
    || !!(await tx.select({ id: meetingAttendance.meetingId }).from(meetingAttendance).where(eq(meetingAttendance.studentProfileId, id)).limit(1)).length
    || !!(await tx.execute(sql`select 1 from enrollments e join class_offerings o on o.id = e.offering_id join terms t on t.id = o.term_id
      where e.student_profile_id = ${id} and t.closed_at is not null limit 1`)).length
}

/**
 * Share-locks the classes the entry holds rows in, before its rows are locked: absensi locks its class row for update and
 * never the student's rows, so this waits for an absensi save in flight (classesInUse then sees it) and one after waits for
 * this (audit 2026-12-09). Class row before rows, as Simpan nilai takes them.
 */
export async function lockEntryClasses(tx: DbOrTx, id: string): Promise<void> {
  await tx.execute(sql`select o.id from ${classOfferings} o where o.id in (select e.offering_id from ${enrollments} e where e.student_profile_id = ${id}) order by o.id for share`)
}

/** The continued entry `id` is in use, so Urungkan lanjut program refuses it (CONTINUE_IN_USE); the student page reads it too */
export async function continueUsed(tx: DbOrTx, id: string): Promise<boolean> {
  const newerPeriods = await periodsOf(tx, id)
  return newerPeriods.length > 1 || firstRow(newerPeriods, 'status period').status !== 'in_house'
    // The classes it joined by itself (its kelas's, or Buat kelas kuliah's) go with it (owner, 2026-12-01)
    || await classesInUse(tx, id)
    || !!(await tx.select({ id: wisudaRecords.id }).from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, id)).limit(1)).length
    || !!(await tx.select({ id: priorCourseGrades.id }).from(priorCourseGrades).where(eq(priorCourseGrades.studentProfileId, id)).limit(1)).length
    // Any magang, ended too: one made by mistake goes first with Urungkan mulai magang
    || !!(await tx.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, id)).limit(1)).length
}

export const notInHouseMessage = (status: StudentStatus) => status === 'training'
  ? 'Statusnya Magang. Catat Kembali dari tempat magang dulu, lalu tambahkan ke kelas kuliah.'
  : `Statusnya ${STUDENT_STATUS_LABELS[status]}. Hanya mahasiswa In house yang ikut kelas kuliah; ubah statusnya dulu bila sudah kembali kuliah.`

/** Kontak darurat (SAK-10) is the three together or none: a name, how they are related and a No HP */
export function assertEmergencyComplete(s: Pick<StudentFields, 'emergencyName' | 'emergencyRelation' | 'emergencyPhone'>) {
  const filled = [s.emergencyName, s.emergencyRelation, s.emergencyPhone].filter((v) => v !== null && v !== undefined).length
  if (filled !== 0 && filled !== 3) throw new AppError(422, 'KONTAK_DARURAT_TIDAK_LENGKAP', 'Isi nama, hubungan dan No HP kontak darurat, atau kosongkan ketiganya.')
}
