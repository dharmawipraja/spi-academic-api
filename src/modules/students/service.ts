import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, max, ne, or, sql } from 'drizzle-orm'
import { IsoDay, IsoInstant } from '../../lib/openapi.ts'
import { alias } from 'drizzle-orm/pg-core'
import { LOGIN_STATES, hasLaterEntry, loginStateOf } from './filter.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../db/errors.ts'
import { driveDocument } from '../../lib/pdf-download.ts'
import { Address, AngkatanCell, CodeCell, BirthDate, BirthPlace, ASAL_OPTIONS, AsalCell, Email, GenderCell, Name, Nik, Nim, Phone, ProgramCell, Reason, StatusCell, StatusSince, WaveCell, YearCell } from '../../lib/fields.ts'
import { jurusanIdsByCode } from '../jurusan/service.ts'
import { UNUSABLE_PASSWORD_HASH } from '../../lib/passwords.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { formatTanggal, formatWaktu, witaDate } from '../../lib/time.ts'
import { EMPLOYEE_ROLES, INTAKE_WAVES, INTAKE_WAVE_LABELS, LEVELS, hasTugasAkhir } from '../../types.ts'
import type { Actor, IntakeWave, Level } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { revokeUserSessions } from '../auth/sessions.ts'
import { userRoles, users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { graduationRounds, lulusViaEnum, wisudaRecords } from '../graduation/schema.ts'
import { WaitingBecause, WisudaWord, lulusUndoNameOf, wisudaStatus } from '../graduation/words.ts'
import { jurusan } from '../jurusan/schema.ts'
import { courseGaps, missingKurikulumSemesters } from '../offerings/nilai-math.ts'
import { classOfferings, enrollments, meetingAttendance } from '../offerings/schema.ts'
import { partners } from '../partners/schema.ts'
import { lockActiveTerm, noActiveTerm } from '../terms/service.ts'
import { KASIR_SKIPS, KasirLookup, isUsableAccount, kasirAccounts, kasirFigures, kasirSkipped, kasirSyncedAtIso, lookupKasir } from '../kasir/service.ts'
import { endTemporaryPassword, insertAccount, oldAddressNotice } from '../users/service.ts'
import { noticeOldAddress } from '../users/account-email.ts'
import type { OldAddressNotice } from '../users/account-email.ts'
import { latestMagang, magang, magangEndEnum, tugasAkhir } from '../magang/schema.ts'
import { lulusUndoName } from '../graduation/join.ts'
import { ExamNilai, examAverageSql, examDoneSql } from '../magang/exam-sql.ts'
import { deleteEmptyGraders, examNilaiOf, hasGradeParts } from '../magang/grades.ts'
import { insertMagang } from '../magang/service.ts'
import { MagangState, magangStateSql, tugasAkhirAverageSql, tugasAkhirDoneSql, tugasAkhirInSql } from '../magang/state.ts'
import { addStep, currentPeriod, firstPeriod, fixPeriod, periodsOf, periodDate, removeLatestPeriod } from './periods.ts'
import type { StatusRefusal } from './periods.ts'
import { statusRefusalOf } from './bulk.ts'
import { leaveClasses, missingOwnClasses, moveClasses } from './classes.ts'
import type { ScoreMove } from './classes.ts'
import type { Target } from './bulk.ts'
import { GENDER_LABELS, alumniStatusEnum, MANUAL_STATUSES, STUDENT_STATUS_LABELS, cohortMemberships, currentPeriods, genderEnum, priorCourseGrades, statusPeriods, studentProfiles, studentStatusEnum, students } from './schema.ts'
import type { Gender, StudentStatus } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { nameKey } from '../../lib/text.ts'

// D3's tugas akhir (magang/tugas-akhir.ts): its document in Google Drive and the nilai of its three dosen (magang/
// grades.ts), each null until there. Here, not in the magang module, so the student schema needs no import back from it.
const TugasAkhir = z.object({
  document: z.object({ name: z.string(), url: z.string(), receivedOn: IsoDay }).nullable(),
  nilai: z.union([ExamNilai, z.null()]),
}).openapi('TugasAkhir')
type TugasAkhir = z.infer<typeof TugasAkhir>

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

/** The entry's tugas akhir as the pages show it, all empty when there is none yet */
async function tugasAkhirOf(tx: DbOrTx, profileId: string): Promise<TugasAkhir> {
  const [t] = await tx.select().from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, profileId))
  if (!t) return { document: null, nilai: null }
  const { driveId, name, receivedOn } = t
  return {
    document: driveId && name && receivedOn ? { name, url: studentDocumentUrl(profileId, 'tugas-akhir'), receivedOn } : null,
    nilai: await examNilaiOf(tx, { exam: 'tugas_akhir', tugasAkhirId: t.id }),
  }
}

export const StudentSummary = z.object({
  id: z.string(),
  userId: z.string(),
  nim: z.string(),
  nik: z.string().nullable(),
  name: z.string(),
  gender: z.enum(genderEnum.enumValues),
  // Null for a student made before both became required
  birthPlace: z.string().nullable(),
  birthDate: IsoDay.nullable(),
  address: z.string().nullable(),
  // Kontak darurat (SAK-10): the three together or none
  emergencyName: z.string().nullable(),
  emergencyRelation: z.string().nullable(),
  emergencyPhone: z.string().nullable(),
  intakeYear: z.number().int(),
  intakeWave: z.enum(INTAKE_WAVES),
  angkatan: z.number().int(),
  level: z.enum(LEVELS),
  jurusan: z.object({ id: z.string(), code: z.string(), name: z.string() }),
  status: z.enum(studentStatusEnum.enumValues),
  // The WITA day (YYYY-MM-DD) the current status began; null when unknown (imported rows)
  statusSince: IsoDay.nullable(),
  // Why the student is on Cuti or Keluar; null for the other statuses
  statusReason: z.string().nullable(),
  // All three are null while Total bayar is belum diisi
  totalFee: z.number().int().nullable(),
  paidAmount: z.number().int().nullable(),
  // Sisa bayar: totalFee - paidAmount, computed by the database
  outstandingBalance: z.number().int().nullable(),
  balanceUpdatedAt: IsoInstant.nullable(),
  // The newest change to any of the student's programs, on one student's own answers (not the list). An edit form keeps
  // the one it opened with and sends it back, so a save over someone else's newer change is refused (STUDENT_CHANGED).
  version: z.string().optional(),
  // On one student's own answers: how many courses of their own program's kurikulum their kelas has no class for this term
  // (students/classes.ts missingOwnClasses). Above 0, Buat kelas kuliah needs running again for their kelas.
  missingClasses: z.number().int().optional(),
  // On one student's own answers: every mata kuliah Luluskan would stop at, the entry's and earlier entries' (offerings/
  // nilai-math.ts courseGaps), with its final, null when not complete. Empty when all passed.
  courseGaps: z.array(z.object({ code: z.string(), name: z.string(), final: z.number().nullable() })).optional(),
  // On one student's own answers: the kurikulum semesters Luluskan would stop at, with no kelas kuliah (offerings/
  // nilai-math.ts missingKurikulumSemesters), in order. Empty when none.
  kurikulumGaps: z.array(z.number().int()).optional(),
  // On one Lulus student's own answers: the kelas they graduated from, as Lulus ends the membership (the owner, 2026-11-27).
  // Lanjut program offers it first, so a D1 graduate going on to D2 stays with their classmates.
  leftCohort: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  // On one student's own answers: the tugas akhir, null for a program without one (PROGRAM_STRUCTURE, src/types.ts)
  tugasAkhir: z.union([TugasAkhir, z.null()]).optional(),
  // On one student's own answers: this continued entry is already in use, so Urungkan lanjut program would refuse it with
  // CONTINUE_IN_USE (the same check). False for an entry not made by Lanjut program. TUGAS_AKHIR_ADA is a separate refusal.
  cancelContinueBlocked: z.boolean().optional(),
  // When the kasir sync last finished a run (null until the first one since the API started)
  kasirSyncedAt: IsoInstant.nullable(),
  // On one student's own answers: why the last kasir sync left this student's figures as they were (ambiguous: kasir
  // lists the NIM twice; negative: a minus amount; kept: kasir left many out at once), null when it copied them (SAK-52)
  kasirSkipped: z.enum(KASIR_SKIPS).nullable().optional(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  cohort: z.object({ id: z.string(), name: z.string() }).nullable(),
  // Tempat magang (the current place) and dosen pembimbing of the latest magang (latestMagang)
  ojtPartner: z.object({ id: z.string(), name: z.string() }).nullable(),
  supervisor: z.object({ id: z.string(), name: z.string() }).nullable(),
  // Which Magang list the entry is in (null for Cuti, Keluar, Lulus and Naik program), and its latest magang's Mulai,
  // Kembali or Berhenti day, how it ended, the day its current place began (Mulai for the first place) and its laporan
  // akhir in Google Drive (the folder's sharing decides who can open it); each null when unknown or not there
  magang: z.object({
    state: MagangState.nullable(),
    startedOn: IsoDay.nullable(),
    endedOn: IsoDay.nullable(),
    endedAs: z.enum(magangEndEnum.enumValues).nullable(),
    placeSince: IsoDay.nullable(),
    laporan: z.object({ name: z.string(), url: z.string(), receivedOn: IsoDay }).nullable(),
    // The nilai ujian laporan magang of the latest magang: the average of its three dosen once all are done (magang/
    // grades.ts), and how many are done (0 to 3). Every grader's parts: GET /api/students/{id}/nilai.
    ujianLaporan: z.object({ average: z.number().nullable(), done: z.number().int() }),
    // A D3's tugas akhir once its document is in, with its nilai as ujianLaporan; null for a level without one, or before
    // the document (SAK-37)
    tugasAkhir: z.object({ average: z.number().nullable(), done: z.number().int() }).nullable(),
    // A laporan carried from the earlier entry that can't change through this one (SAK-84): lulus, that entry is Lulus on it
    // (Ganti laporan and Urungkan are refused, LAPORAN_TERKUNCI); lanjut, it came in before Lanjut program (Urungkan is
    // refused, LANGKAH_BERUBAH: Urungkan lanjut program comes first). Null when it is this entry's to change.
    laporanLock: z.enum(['lulus', 'lanjut']).nullable(),
  }),
  isActive: z.boolean(),
  // baru: first entry; lanjut: continued from an earlier entry (fromProfileId) of the same person; sebelum_sistem: came from a program done before the system
  origin: z.object({
    kind: z.enum(['baru', 'lanjut', 'sebelum_sistem']),
    fromLevel: z.enum(LEVELS).nullable(),
    fromStatus: z.enum(['lulus', 'naik_program']).nullable(),
    fromProfileId: z.string().nullable(),
  }),
  // The student went on to a later program from this entry
  hasLaterProgram: z.boolean(),
  // A transkrip download gave this entry its No Sertifikat for good, so Urungkan lulus is refused until Tarik kembali nomor
  // takes it back (UNDO_NOMOR_SERTIFIKAT); the page offers no undo then (SAK-54)
  certificateGiven: z.boolean(),
  // Lunas, dikonfirmasi keuangan (SAK-111): when Staf Akademik ticked this entry, and their name; both null while it is
  // not ticked. It counts for lunas only while totalFee is null (graduation/words.ts tuitionLunas).
  lunasConfirmedAt: IsoInstant.nullable(),
  lunasConfirmedBy: z.string().nullable(),
  // Akun login (filter.ts loginStateOf); one account, so every program of the student shows the same
  loginState: z.enum(LOGIN_STATES),
  // Status alumni, set by hand; null until a Lulus student has one
  alumni: z.object({ status: z.enum(alumniStatusEnum.enumValues), since: IsoDay.nullable(), workplace: z.string().nullable() }).nullable(),
  // Where the student is in wisuda (wisuda_status); null before Lulus. roundName: the open gelombang the student is in,
  // else the latest closed one they were in. lulusVia: the step that made the entry Lulus, so the page offers its own
  // Urungkan (Urungkan unggah laporan or Urungkan lulus).
  graduation: z.object({
    // The wisuda record's id: what the wisuda actions (POST /api/graduation-candidates/actions) take
    recordId: z.string(),
    word: WisudaWord,
    roundName: z.string().nullable(),
    // The latest closed gelombang the student was in (a waiting student's "sejak ..."); null when none
    lastRoundName: z.string().nullable(),
    // The Tidak ikut reason; null for any other word. batalReason: the Batal wisuda reason, for staff only (the portal shows none)
    reason: z.string().nullable(),
    batalReason: z.string().nullable(),
    waitingBecause: WaitingBecause.nullable(),
    feePaid: z.boolean(),
    lulusVia: z.enum(lulusViaEnum.enumValues),
  }).nullable(),
}).openapi('StudentSummary')
export type StudentSummary = z.infer<typeof StudentSummary>

// `undo` names the Urungkan that takes back a Lulus: the step that made it
const statusLocked = (status: StudentStatus, undo: string) => new AppError(409, 'STATUS_LOCKED', status === 'naik_program'
  ? 'Status Naik program tidak bisa diubah: mahasiswa ini sudah lanjut ke program berikutnya. Bila lanjut programnya keliru, pakai Urungkan lanjut program di data programnya yang baru.'
  : `Status mahasiswa yang sudah Lulus tidak bisa diubah. Bila Lulus-nya keliru, pakai ${undo} dulu.`)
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
const cohortNotFound = () => new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')
const jurusanNotFound = () => new AppError(404, 'JURUSAN_NOT_FOUND', 'Jurusan tidak ditemukan')
// Names the student who holds it and points to Lanjut program, which is what staff meant when a student's next program
// reuses the NIM. Two saves at the same instant don't know the name (mapPgError), so it is optional.
const heldBy = (what: string, name?: string) => `${what} ini sudah dipakai ${name ?? 'mahasiswa lain'}. Untuk program berikutnya, gunakan Lanjut program.`
const nimTaken = (name?: string) => new AppError(409, 'NIM_TAKEN', heldBy('NIM', name))
const nikTaken = (name?: string) => new AppError(409, 'NIK_TAKEN', heldBy('NIK', name))
const programHasClasses = () => new AppError(409, 'PROGRAM_HAS_CLASSES', 'Program dan jurusan tidak bisa diubah setelah kelas kuliah mahasiswa ini punya nilai, absensi, kelas yang ditambahkan sendiri atau semester yang sudah ditutup. Untuk program berikutnya, gunakan Lanjut program.')
const programHasPriorGrades = () => new AppError(409, 'PROGRAM_HAS_PRIOR_GRADES', 'Program dan jurusan tidak bisa diubah selama mahasiswa ini punya nilai sebelum sistem. Hapus dulu nilai sebelum sistemnya, lalu ubah program atau jurusannya.')
const cameFromNotLower = () => new AppError(400, 'CAME_FROM_NOT_LOWER', 'Asal harus program di bawah Program')
const cameFromContinued = () => new AppError(400, 'CAME_FROM_CONTINUED', 'Asal tidak diisi untuk data hasil Lanjut program: asalnya sudah tercatat di data sebelumnya')
const emailTaken = () => new AppError(409, 'EMAIL_TAKEN', 'Email sudah digunakan')
// An account that also holds an employee role signs in as staff: its email, like its password, is Admin Sistem's (Pengguna)
const emailAdminOnly = () => new AppError(403, 'EMAIL_ADMIN_ONLY', 'Akun ini juga akun pegawai. Emailnya diubah Admin Sistem di Pengguna.')
const anotherActive = (details?: unknown) => new AppError(409, 'ANOTHER_PROFILE_ACTIVE', 'Mahasiswa ini sudah punya data lain yang berstatus In house, Magang atau Cuti', details)
const cohortMismatch = () => new AppError(400, 'COHORT_MISMATCH', 'Kelas harus sesuai jurusan, tahun masuk dan gelombang masuk mahasiswa')
// Names who was picked (M-38); an id that matches nobody is a dosen that no longer exists
const notALecturer = (name?: string) => new AppError(400, 'NOT_A_LECTURER', name ? `${name} bukan dosen aktif. Pilih dosen lain.` : 'Dosen ini tidak ditemukan. Pilih dosen lain.')
const nimLocked = (kasir: z.infer<typeof KasirLookup> | undefined) => new AppError(400, 'NIM_LOCKED', kasir?.status === 'unavailable'
  ? 'Kasir tidak bisa dihubungi, jadi NIM ini belum bisa diganti. Coba lagi sebentar lagi.'
  : kasir?.status === 'ambiguous' || kasir?.status === 'unusable' ? kasir.message : 'NIM ini sudah cocok dengan data kasir, jadi hanya bisa diganti ke NIM lain yang ada di kasir.')
const STATUS_REASON_REQUIRED = 'Alasan wajib diisi untuk status Cuti dan Keluar'
const statusReasonRequired = () => new AppError(400, 'STATUS_REASON_REQUIRED', STATUS_REASON_REQUIRED)
// A magang is its own record now: Training begins with Mulai magang and ends with Kembali dari tempat magang, Cuti or Keluar
export const useMulaiMagang = () => new AppError(400, 'USE_MULAI_MAGANG', 'Status Magang dimulai dengan Mulai magang, di halaman Magang atau bagian Magang mahasiswa.')
const useKembaliMagang = () => new AppError(400, 'USE_KEMBALI_MAGANG', 'Mahasiswa yang kembali dari tempat magang dicatat dengan Kembali dari tempat magang, di halaman Magang atau bagian Magang mahasiswa.')
// A day that puts a magang's dates out of order, such as an end before its last place began
const beforeMagangStart = (message: string) => new AppError(400, 'BEFORE_MAGANG_START', message)
// That end, named with the place and its day (M-23); `which` is "sekarang" for a running magang
export const beforePlaceStart = (place: { name: string; startedOn: string }, which: 'sekarang' | 'yang terakhir') =>
  beforeMagangStart(`Tempat magangnya ${which}, ${place.name}, mulai ${formatTanggal(place.startedOn)}. Pilih tanggal pada atau setelahnya.`)
// The form's words for each refusal of Ubah status (statusRefusal); bulk Ubah status has its own for a list (SKIP_WORDS)
const statusRefused: Record<StatusRefusal, (r: Target) => AppError> = {
  STATUS_LOCKED: (r) => statusLocked(r.status, lulusUndoNameOf(r.lulusVia)),
  SEDANG_MAGANG: () => useKembaliMagang(),
  ANOTHER_PROFILE_ACTIVE: () => anotherActive(),
  BEFORE_MAGANG_START: (r) => beforePlaceStart({ name: r.placeName ?? '', startedOn: r.placeSince! }, 'sekarang'),
  PERIOD_DATE: (r) => periodDate(r.statusSince, null),
}
// Names the rule, not only a choice of program
const sameProgram = () => new AppError(400, 'SAME_PROGRAM', 'Mahasiswa ini sudah punya data lain untuk program dan jurusan yang sama. Satu orang hanya punya satu data per program.')
const programLocked = (status: StudentStatus) => new AppError(409, 'PROGRAM_LOCKED', status === 'naik_program'
  ? 'Program, jurusan dan kelas data yang sudah Naik program tidak bisa diubah: mahasiswa ini sudah lanjut ke program berikutnya.'
  : 'Program, jurusan dan kelas mahasiswa yang sudah Lulus tidak bisa diubah. Untuk program berikutnya, gunakan Lanjut program.')
const trainingInProgress = () => new AppError(409, 'TRAINING_IN_PROGRESS', 'Catat Kembali dari tempat magang dulu, lalu lanjutkan program.')
const notContinuable = () => new AppError(409, 'NOT_CONTINUABLE', 'Lanjut program hanya untuk mahasiswa In house, Cuti atau Lulus, bukan yang Keluar atau sudah Naik program')
const notNewestProgram = () => new AppError(409, 'NOT_NEWEST_PROGRAM', 'Mahasiswa ini sudah lanjut ke program berikutnya. Lanjut program hanya dari data programnya yang terbaru.')
const programOrder = () => new AppError(400, 'PROGRAM_ORDER', 'Program harus lebih tinggi dari program sebelumnya, di jurusan yang sama')

// Lulus and Naik program close an entry for good: neither is set or changed by hand
export const isFinal = (status: StudentStatus): boolean => status === 'lulus' || status === 'naik_program'

// Cuti and Keluar carry a reason; no other status does
export const isAway = (status: StudentStatus): boolean => status === 'cuti' || status === 'keluar'

type Figures = ReturnType<typeof kasirFigures>
// The figures a student row takes from kasir. An account with a negative amount is not usable (isUsableAccount), so it
// counts as none, like a NIM kasir doesn't have.
const storable = (a: Parameters<typeof isUsableAccount>[0] | null | undefined): Figures => kasirFigures(a && isUsableAccount(a) ? a : null)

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

const openMembership = and(eq(cohortMemberships.studentProfileId, studentProfiles.id), isNull(cohortMemberships.endedAt))
export const supervisorUser = alias(users, 'supervisor')
const previousProfile = alias(studentProfiles, 'previous')
// Lulus or Naik program: the entry this one continued from. A subquery: drizzle can't name the columns of an aliased view.
const previousStatus = sql<StudentStatus | null>`(select ${statusPeriods.status} from ${statusPeriods} where ${statusPeriods.studentProfileId} = ${previousProfile.id} and ${statusPeriods.current})`

export const selectSummaries = (tx: DbOrTx = db) =>
  tx
    .select({
      id: studentProfiles.id,
      userId: students.userId,
      nim: students.nim,
      nik: students.nik,
      name: users.name,
      gender: students.gender,
      birthPlace: students.birthPlace,
      birthDate: students.birthDate,
      address: students.address,
      emergencyName: students.emergencyName,
      emergencyRelation: students.emergencyRelation,
      emergencyPhone: students.emergencyPhone,
      intakeYear: studentProfiles.intakeYear,
      intakeWave: studentProfiles.intakeWave,
      angkatan: studentProfiles.angkatan,
      level: studentProfiles.level,
      jurusan: { id: jurusan.id, code: jurusan.code, name: jurusan.name },
      status: currentPeriods.status,
      statusSince: currentPeriods.since,
      statusReason: currentPeriods.reason,
      totalFee: students.totalFee,
      paidAmount: students.paidAmount,
      outstandingBalance: students.outstandingBalance,
      balanceUpdatedAt: students.balanceUpdatedAt,
      email: users.email,
      phone: users.phone,
      cohort: { id: cohorts.id, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label },
      ojtPartner: { id: partners.id, name: partners.name },
      supervisor: { id: supervisorUser.id, name: supervisorUser.name },
      isActive: users.isActive,
      loginState: loginStateOf,
      cameFromLevel: studentProfiles.cameFromLevel,
      previous: { id: previousProfile.id, level: previousProfile.level, status: previousStatus },
      hasLaterProgram: hasLaterEntry,
      certificateGiven: sql<boolean>`${studentProfiles.certificateNumber} is not null`,
      lunasConfirmedAt: studentProfiles.lunasConfirmedAt,
      lunasConfirmedBy: sql<string | null>`(select u.name from ${users} u where u.id = ${studentProfiles.lunasConfirmedBy})`,
      alumniStatus: studentProfiles.alumniStatus,
      alumniSince: studentProfiles.alumniSince,
      workplace: studentProfiles.workplace,
      magangState: magangStateSql,
      magangStartedOn: latestMagang.startedOn,
      magangEndedOn: latestMagang.endedOn,
      magangEndedAs: latestMagang.endedAs,
      placeSince: latestMagang.placeSince,
      laporan: { driveId: latestMagang.laporanDriveId, name: latestMagang.laporanName, receivedOn: latestMagang.laporanReceivedOn },
      ujianLaporanAverage: examAverageSql('ujian_laporan', latestMagang.magangId),
      ujianLaporanDone: examDoneSql('ujian_laporan', latestMagang.magangId),
      tugasAkhirIn: tugasAkhirInSql,
      magangCarried: latestMagang.carried,
      laporanBeforeEntry: sql<boolean>`coalesce(${latestMagang.carried} and exists (select 1 from magang m where m.id = ${latestMagang.magangId} and m.laporan_received_at < ${studentProfiles.createdAt}), false)`,
      tugasAkhirAverage: tugasAkhirAverageSql,
      tugasAkhirDone: tugasAkhirDoneSql,
      graduation: {
        word: wisudaStatus.word,
        roundName: graduationRounds.name,
        lastRoundName: wisudaStatus.lastRoundName,
        waitingBecause: wisudaStatus.waitingBecause,
        tidakIkutReason: wisudaStatus.tidakIkutReason,
        batalReason: wisudaRecords.batalReason,
        feePaidAt: wisudaStatus.feePaidAt,
        lulusVia: wisudaRecords.lulusVia,
        recordId: wisudaRecords.id,
      },
    })
    .from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(previousProfile, eq(previousProfile.id, studentProfiles.previousProfileId))
    .leftJoin(cohortMemberships, openMembership)
    .leftJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .leftJoin(partners, eq(partners.id, latestMagang.partnerId))
    .leftJoin(supervisorUser, eq(supervisorUser.id, latestMagang.supervisorId))
    .leftJoin(wisudaStatus, eq(wisudaStatus.studentProfileId, studentProfiles.id))
    .leftJoin(wisudaRecords, eq(wisudaRecords.id, wisudaStatus.recordId))
    .leftJoin(graduationRounds, eq(graduationRounds.id, wisudaStatus.roundId))

type SummaryRow = Awaited<ReturnType<typeof selectSummaries>>[number]

// A membership's cohort always matches the profile's jurusan, program and intake year: every membership is checked against them
const view = ({ cohort, cameFromLevel, previous, balanceUpdatedAt, lunasConfirmedAt, ojtPartner, supervisor, graduation: g, alumniStatus, alumniSince, workplace, magangState, magangStartedOn, magangEndedOn, magangEndedAs, placeSince, laporan: l, ujianLaporanAverage, ujianLaporanDone, tugasAkhirIn, magangCarried, laporanBeforeEntry, tugasAkhirAverage, tugasAkhirDone, ...r }: SummaryRow): StudentSummary => ({
  ...r,
  magang: {
    state: magangState as MagangState | null, startedOn: magangStartedOn, endedOn: magangEndedOn, endedAs: magangEndedAs, placeSince,
    laporan: l?.driveId && l.name && l.receivedOn ? { name: l.name, url: studentDocumentUrl(r.id, 'laporan'), receivedOn: l.receivedOn } : null,
    ujianLaporan: { average: ujianLaporanAverage === null ? null : Number(ujianLaporanAverage), done: ujianLaporanDone },
    tugasAkhir: tugasAkhirIn ? { average: tugasAkhirAverage === null ? null : Number(tugasAkhirAverage), done: tugasAkhirDone } : null,
    // lulus as the API refuses it (assertCarriedOpen): carried and the earlier entry Lulus, whenever the file came in
    laporanLock: !l?.driveId ? null : magangCarried && previous?.status === 'lulus' ? 'lulus' : laporanBeforeEntry ? 'lanjut' : null,
  },
  origin: previous?.id
    ? { kind: 'lanjut', fromLevel: previous.level, fromStatus: previous.status as 'lulus' | 'naik_program', fromProfileId: previous.id }
    : { kind: cameFromLevel ? 'sebelum_sistem' : 'baru', fromLevel: cameFromLevel, fromStatus: null, fromProfileId: null },
  alumni: alumniStatus ? { status: alumniStatus, since: alumniSince, workplace } : null,
  graduation: g?.word && g.lulusVia && g.recordId
    ? {
      recordId: g.recordId, word: g.word, roundName: g.roundName ?? g.lastRoundName, lastRoundName: g.lastRoundName, reason: g.word === 'batal' ? null : g.tidakIkutReason,
      batalReason: g.word === 'batal' ? g.batalReason : null, waitingBecause: g.waitingBecause, feePaid: g.feePaidAt !== null, lulusVia: g.lulusVia }
    : null,
  ojtPartner: ojtPartner?.id ? { id: ojtPartner.id, name: ojtPartner.name } : null,
  supervisor: supervisor?.id ? { id: supervisor.id, name: supervisor.name } : null,
  balanceUpdatedAt: balanceUpdatedAt?.toISOString() ?? null,
  lunasConfirmedAt: lunasConfirmedAt?.toISOString() ?? null,
  kasirSyncedAt: kasirSyncedAtIso(),
  cohort: cohort?.id ? { id: cohort.id, name: cohort.label } : null,
})

/** The rows as StudentSummary */
export const summaries = (rows: SummaryRow[]): StudentSummary[] => rows.map(view)

export async function getStudent(id: string, tx: DbOrTx = db): Promise<StudentSummary> {
  const s = await load(id, tx)
  if (!s) throw studentNotFound()
  return s
}

async function load(id: string, tx: DbOrTx = db): Promise<StudentSummary | undefined> {
  const [row] = await selectSummaries(tx).where(eq(studentProfiles.id, id))
  if (!row) return undefined
  const { newest } = firstRow(await tx.select({ newest: max(auditLogs.id) }).from(auditLogs).where(and(eq(auditLogs.entityType, 'student'), sameStudent(id))))
  const [left] = row.status === 'lulus' && !row.cohort?.id
    ? await tx.select({ id: cohorts.id, name: cohorts.label }).from(cohortMemberships).innerJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
      .where(and(eq(cohortMemberships.studentProfileId, id), isNotNull(cohortMemberships.endedAt))).orderBy(desc(cohortMemberships.endedAt)).limit(1)
    : []
  return { ...view(row), version: String(newest ?? 0), missingClasses: await missingOwnClasses(tx, id), courseGaps: await courseGaps(tx, id),
    kurikulumGaps: await missingKurikulumSemesters(tx, id),
    tugasAkhir: hasTugasAkhir(row.level) ? await tugasAkhirOf(tx, id) : null, ...(row.status === 'lulus' && { leftCohort: left ?? null }),
    cancelContinueBlocked: row.previous?.id ? await continueUsed(tx, id) : false, kasirSkipped: kasirSkipped(row.nim) }
}

// Audit rows about any program entry of the student that `profileId` belongs to
const sameStudent = (profileId: string) =>
  sql`${auditLogs.entityId} in (select p.id::text from student_profiles p where p.student_id = (select q.student_id from student_profiles q where q.id = ${profileId}))`

type StudentFields = {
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

const cohortColumns = { id: cohorts.id, jurusanId: cohorts.jurusanId, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label, jurusanCode: jurusan.code }

type ProgramKey = { jurusanId: string; level: Level; intakeYear: number; intakeWave: IntakeWave }
// A kelas is one jurusan and one intake; its students may be of any program (SPI, 2026-11-27)
const matchesCohort = (c: Omit<ProgramKey, 'level'>, s: ProgramKey) =>
  c.jurusanId === s.jurusanId && c.intakeYear === s.intakeYear && c.intakeWave === s.intakeWave

// Every kelas a change needs, share-locked in one statement in id order, the order Buat kelas kuliah locks its kelas in
// (for update), so the two never wait on each other in a cycle. A caller takes all its kelas here, before anything else
// locks one: a later lock on a lower id would break the order. Shared is enough for every caller (none changes the kelas
// row), and unlike for update it doesn't block the key lock a membership insert takes on the kelas.
async function lockKelas(tx: DbOrTx, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((c): c is string => !!c))].sort()
  const rows = wanted.length
    ? await tx.select({ id: cohorts.id, jurusanId: cohorts.jurusanId, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave }).from(cohorts).where(inArray(cohorts.id, wanted)).orderBy(asc(cohorts.id)).for('share')
    : []
  return new Map(rows.map((r) => [r.id, r]))
}

// Only the Excel import places a new student, mid-magang or back from it: its Mulai may be unknown
type Placement = { ojtPartnerId: string; supervisorId: string; startedOn: string | null; endedOn?: string }

// The account, its student row, its profile, its first status period, a magang with a placement and, with a kelas, an
// open membership, inside the caller's transaction; returns the profile ID and how many kelas kuliah it joined. The
// password is random and never shown: staff hand out accounts later, so no one knows it.
async function insertStudent(tx: DbOrTx, s: StudentFields & Figures & { passwordHash: string; placement: Placement | null; fromImport?: boolean }, actor: Actor): Promise<{ id: string; classesJoined: number }> {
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
async function lockProgram(tx: DbOrTx, s: ProgramKey & { cohortId: string | null }): Promise<void> {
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
const continueInUse = () => new AppError(409, 'CONTINUE_IN_USE', 'Program baru ini sudah dipakai (bukan In house lagi, atau sudah punya nilai, absensi, kelas kuliah yang ditambahkan sendiri atau di semester yang sudah ditutup, catatan magang atau data kelulusan), jadi lanjut programnya tidak bisa diurungkan.')

/**
 * The entry's class rows are someone's work: a nilai, an absensi, a class added by hand, or a row in a closed semester (its
 * list never changes, even in its nilai days). Rows it joined by itself and nobody touched can go with a change of program.
 */
async function classesInUse(tx: DbOrTx, id: string): Promise<boolean> {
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
async function lockEntryClasses(tx: DbOrTx, id: string): Promise<void> {
  await tx.execute(sql`select o.id from ${classOfferings} o where o.id in (select e.offering_id from ${enrollments} e where e.student_profile_id = ${id}) order by o.id for share`)
}

/** The continued entry `id` is in use, so Urungkan lanjut program refuses it (CONTINUE_IN_USE); the student page reads it too */
async function continueUsed(tx: DbOrTx, id: string): Promise<boolean> {
  const newerPeriods = await periodsOf(tx, id)
  return newerPeriods.length > 1 || firstRow(newerPeriods, 'status period').status !== 'in_house'
    // The classes it joined by itself (its kelas's, or Buat kelas kuliah's) go with it (owner, 2026-12-01)
    || await classesInUse(tx, id)
    || !!(await tx.select({ id: wisudaRecords.id }).from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, id)).limit(1)).length
    || !!(await tx.select({ id: priorCourseGrades.id }).from(priorCourseGrades).where(eq(priorCourseGrades.studentProfileId, id)).limit(1)).length
    // Any magang, ended too: one made by mistake goes first with Urungkan mulai magang
    || !!(await tx.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, id)).limit(1)).length
}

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

export const notInHouseMessage = (status: StudentStatus) => status === 'training'
  ? 'Statusnya Magang. Catat Kembali dari tempat magang dulu, lalu tambahkan ke kelas kuliah.'
  : `Statusnya ${STUDENT_STATUS_LABELS[status]}. Hanya mahasiswa In house yang ikut kelas kuliah; ubah statusnya dulu bila sudah kembali kuliah.`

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

/** Kontak darurat (SAK-10) is the three together or none: a name, how they are related and a No HP */
function assertEmergencyComplete(s: Pick<StudentFields, 'emergencyName' | 'emergencyRelation' | 'emergencyPhone'>) {
  const filled = [s.emergencyName, s.emergencyRelation, s.emergencyPhone].filter((v) => v !== null && v !== undefined).length
  if (filled !== 0 && filled !== 3) throw new AppError(422, 'KONTAK_DARURAT_TIDAK_LENGKAP', 'Isi nama, hubungan dan No HP kontak darurat, atau kosongkan ketiganya.')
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

      if (keys.includes('email')) {
        const [pegawai] = await tx.select({ role: userRoles.role }).from(userRoles).where(and(eq(userRoles.userId, user.id), inArray(userRoles.role, [...EMPLOYEE_ROLES]))).limit(1)
        if (pegawai) throw emailAdminOnly()
      }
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

export const STUDENT_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '1001.26.09.2026', text: true, note: 'Wajib. NIM dari kasir, tidak boleh sama dengan NIM lain.' },
  { key: 'nik', header: 'NIK', example: '5171014501070001', text: true, note: 'Boleh kosong. 16 angka sesuai KTP.' },
  { key: 'name', header: 'Nama', example: 'Ayu Lestari' },
  { key: 'gender', header: 'Gender', example: 'Perempuan', options: Object.values(GENDER_LABELS) },
  { key: 'birthPlace', header: 'Tempat lahir', example: 'Denpasar', note: 'Wajib. Kota atau kabupaten kelahiran.' },
  { key: 'birthDate', header: 'Tanggal lahir', example: '2005-07-16', text: true, note: 'Wajib. Ditulis TTTT-BB-HH, contoh 2005-07-16; paling awal 1950, tidak boleh melewati hari ini.' },
  { key: 'intakeYear', header: 'Tahun masuk', example: '2026' },
  { key: 'intakeWave', header: 'Gelombang masuk', example: 'Reguler', options: Object.values(INTAKE_WAVE_LABELS), note: 'Boleh kosong (sama dengan Reguler). Harus sama dengan gelombang masuk kelasnya.', optional: true },
  { key: 'angkatan', header: 'Angkatan', example: '26', note: 'Wajib. Nomor angkatan, contoh 26.' },
  { key: 'level', header: 'Program', example: 'D1', options: ['D1', 'D2', 'D3'] },
  { key: 'jurusan', header: 'Jurusan', example: 'FBS', note: 'Kode jurusan seperti di halaman Jurusan, contoh FBS.' },
  { key: 'cameFrom', header: 'Asal', example: 'Baru', options: ASAL_OPTIONS, note: 'Boleh kosong (sama dengan Baru). Lanjut dari D1 atau D2 untuk mahasiswa yang masuk langsung ke program yang lebih tinggi; harus di bawah Program.' },
  { key: 'status', header: 'Status perkuliahan', example: 'In house', options: MANUAL_STATUSES.map((k) => STUDENT_STATUS_LABELS[k]), note: 'Magang perlu Tempat magang dan Dosen pembimbing.' },
  { key: 'statusReason', header: 'Alasan', example: '', note: 'Wajib untuk status Cuti dan Keluar; kosongkan untuk status lain.' },
  { key: 'statusSince', header: 'Sejak', example: '', text: true, note: 'Boleh kosong. Tanggal status itu mulai berlaku, ditulis TTTT-BB-HH, contoh 2026-08-01; tidak boleh melewati hari ini.' },
  { key: 'email', header: 'Email', example: '', note: 'Boleh kosong' },
  { key: 'phone', header: 'No HP', example: '081234567890', text: true, note: 'Wajib' },
  { key: 'address', header: 'Alamat', example: '', note: 'Boleh kosong. Alamat lengkap, paling panjang 500 karakter.', optional: true },
  { key: 'label', header: 'Kelas', example: '', note: 'Boleh kosong. Kode kelas seperti di halaman Kelas, contoh FBS-26A; kelasnya harus sudah ada dan cocok dengan Jurusan, Tahun masuk dan Gelombang masuk. Satu kelas boleh berisi mahasiswa D1, D2 dan D3.' },
  { key: 'ojtPartner', header: 'Tempat magang', example: '', note: 'Untuk status Magang, atau In house yang sudah kembali. Nama Mitra persis seperti di halaman Mitra.' },
  { key: 'supervisor', header: 'Dosen pembimbing', example: '', note: 'Bersama Tempat magang. Nama dosen aktif persis seperti di halaman Pegawai.' },
  { key: 'magangStart', header: 'Mulai magang', example: '', text: true, note: 'Boleh kosong. Hari pertama di Tempat magang, ditulis TTTT-BB-HH, contoh 2026-08-01. Untuk status Magang menjadi Sejak-nya.' },
  { key: 'magangEnd', header: 'Kembali dari tempat magang', example: '', text: true, note: 'Untuk In house yang sudah kembali, ditulis TTTT-BB-HH, contoh 2026-10-20. Menjadi Sejak-nya.' },
]

const RowSchema = z.object({
  nim: Nim,
  nik: Nik.optional(),
  name: Name,
  gender: GenderCell,
  birthPlace: BirthPlace,
  birthDate: BirthDate,
  address: Address.optional(),
  intakeYear: YearCell,
  intakeWave: WaveCell,
  angkatan: AngkatanCell,
  level: ProgramCell,
  cameFrom: AsalCell.optional(),
  jurusan: CodeCell,
  status: StatusCell,
  statusReason: Reason.optional(),
  statusSince: StatusSince.optional(),
  email: Email.transform(normalizeEmail).optional(),
  phone: Phone,
  label: z.string().transform((v) => v.trim().replace(/\s+/g, ' ').toUpperCase()).pipe(z.string().min(1)).optional(),
  ojtPartner: Name.optional(),
  supervisor: Name.optional(),
  magangStart: StatusSince.optional(),
  magangEnd: StatusSince.optional(),
})

// A typed name finds its record when exactly one has it, whatever the casing and spacing
const idsByName = (rows: { id: string; name: string }[]): Map<string, string[]> => {
  const map = new Map<string, string[]>()
  for (const r of rows) map.set(nameKey(r.name), [...(map.get(nameKey(r.name)) ?? []), r.id])
  return map
}

export async function importStudents(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, STUDENT_COLUMNS, RowSchema)
  const header = (key: string) => STUDENT_COLUMNS.find((c) => c.key === key)!.header
  const extra: ImportError[] = []

  // NIM, email and NIK are checked on every row, even one with other errors, so one upload lists them all. A value
  // that fails its format already has that error, so it is not also called a repeat.
  const nimOf = (values: Record<string, string>) => Nim.safeParse(values.nim).data ?? ''
  // readSheet gives every column, '' when empty
  const emailOf = (values: Record<string, string>) => (Email.safeParse(values.email).success ? normalizeEmail(values.email ?? '') : '')
  const nikOf = (values: Record<string, string>) => Nik.safeParse(values.nik ?? '').data ?? ''
  const nims = rows.map((r) => nimOf(r.values)).filter(Boolean)
  const emails = rows.map((r) => emailOf(r.values)).filter(Boolean)
  const takenEmails = new Set(emails.length ? (await db.select({ email: users.email }).from(users).where(inArray(users.email, emails))).map((r) => r.email) : [])
  const niks = rows.map((r) => nikOf(r.values)).filter(Boolean)
  const holders = (col: typeof students.nim | typeof students.nik, vals: string[]) =>
    vals.length ? db.select({ v: col, name: users.name }).from(students).innerJoin(users, eq(users.id, students.userId)).where(inArray(col, vals)) : []
  const takenNims = new Map((await holders(students.nim, nims)).map((r) => [r.v, r.name]))
  const takenNiks = new Map((await holders(students.nik, niks)).map((r) => [r.v, r.name]))
  const seenNiks = new Set<string>()
  const seenNims = new Set<string>()
  const seenEmails = new Set<string>()
  for (const { row, values } of rows) {
    const nim = nimOf(values)
    const email = emailOf(values)
    if (nim && seenNims.has(nim)) extra.push({ row, column: header('nim'), message: `NIM ${nim} muncul lebih dari sekali` })
    else if (nim && takenNims.has(nim)) extra.push({ row, column: header('nim'), message: nimTaken(takenNims.get(nim)).message })
    if (email && seenEmails.has(email)) extra.push({ row, column: header('email'), message: `Email ${email} muncul lebih dari sekali` })
    else if (email && takenEmails.has(email)) extra.push({ row, column: header('email'), message: 'Email sudah digunakan' })
    const nik = nikOf(values)
    if (nik && seenNiks.has(nik)) extra.push({ row, column: header('nik'), message: `NIK ${nik} muncul lebih dari sekali` })
    else if (nik && takenNiks.has(nik)) extra.push({ row, column: header('nik'), message: nikTaken(takenNiks.get(nik)).message })
    if (nik) seenNiks.add(nik)
    seenNims.add(nim)
    seenEmails.add(email)
  }

  const jurusanByCode = await jurusanIdsByCode(valid.map((v) => v.data.jurusan))
  const labels = [...new Set(valid.flatMap((v) => v.data.label ?? []))]
  const cohortByLabel = new Map((labels.length ? await db.select(cohortColumns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(inArray(cohorts.label, labels)) : []).map((c) => [c.label, c]))
  // Every dosen, switched off too, so a name that only matches one switched off is told apart from a typo
  const dosen = valid.some((v) => v.data.supervisor) ? await db.select({ id: users.id, name: users.name, isActive: users.isActive }).from(users).where(hasDosenRole) : []
  const dosenIdsByName = idsByName(dosen.filter((d) => d.isActive))
  const inactiveDosen = new Set(dosen.filter((d) => !d.isActive).map((d) => nameKey(d.name)))
  const partnerIdsByName = idsByName(valid.some((v) => v.data.ojtPartner) ? await db.select({ id: partners.id, name: partners.name }).from(partners) : [])
  // Asked once, before the rows, on a check too: staff see which NIMs kasir doesn't know before they confirm
  const kasir = await kasirAccounts()
  const targets: (StudentFields & Figures & { placement: Placement | null })[] = []
  for (const { row, data } of valid) {
    if (data.cameFrom && LEVELS.indexOf(data.cameFrom) >= LEVELS.indexOf(data.level)) {
      extra.push({ row, column: header('cameFrom'), message: cameFromNotLower().message })
      continue
    }
    const jurusanId = jurusanByCode.get(data.jurusan)
    if (!jurusanId) {
      extra.push({ row, column: header('jurusan'), message: `Jurusan ${data.jurusan} tidak ditemukan. Pakai kode jurusan seperti di halaman Jurusan, lalu impor lagi.` })
      continue
    }
    let cohortId: string | null = null
    if (data.label) {
      const c = cohortByLabel.get(data.label)
      if (!c) {
        extra.push({ row, column: header('label'), message: `Kelas ${data.label} tidak ditemukan. Buat kelasnya di halaman Kelas, atau kosongkan kolom ${header('label')}, lalu impor lagi.` })
        continue
      }
      if (c.jurusanId !== jurusanId || c.intakeYear !== data.intakeYear || c.intakeWave !== data.intakeWave) {
        extra.push({ row, column: header('label'), message: `Kelas ${data.label} adalah kelas ${c.jurusanCode} ${c.intakeYear} ${INTAKE_WAVE_LABELS[c.intakeWave]}, tidak cocok dengan Jurusan, Tahun masuk atau Gelombang masuk di baris ini.` })
        continue
      }
      cohortId = c.id
    }
    // A Cuti or Keluar row's place and dosen would be dropped, so the row is refused before they are looked up (S-1)
    if (isAway(data.status) && (data.ojtPartner || data.supervisor)) {
      extra.push({ row, column: header('status'), message: 'Tempat magang hanya untuk status Magang, atau In house yang sudah kembali.' })
      continue
    }
    let ojtPartnerId: string | null = null
    if (data.ojtPartner) {
      // Mitra names are unique, so a name is one partner or none
      const [id] = partnerIdsByName.get(nameKey(data.ojtPartner)) ?? []
      if (!id) {
        extra.push({ row, column: header('ojtPartner'), message: `Mitra ${data.ojtPartner} belum ada. Tambahkan di halaman Mitra dulu, tulis namanya sama persis.` })
        continue
      }
      ojtPartnerId = id
    }
    let supervisorId: string | null = null
    if (data.supervisor) {
      const ids = dosenIdsByName.get(nameKey(data.supervisor)) ?? []
      const [only] = ids
      if (!only || ids.length > 1) {
        // Only Admin Sistem edits the Pegawai page (ruling R17)
        const message = ids.length
          ? `Ada dua dosen bernama ${data.supervisor}. Minta Admin Sistem mengubah nama salah satunya di halaman Pegawai, lalu impor lagi.`
          : inactiveDosen.has(nameKey(data.supervisor))
            ? `Dosen ${data.supervisor} tidak aktif. Minta Admin Sistem mengaktifkannya, atau tulis dosen pembimbing lain di file, lalu impor lagi.`
            : `Tidak ada dosen bernama ${data.supervisor} di halaman Pegawai. Tulis namanya sama persis, lalu impor lagi.`
        extra.push({ row, column: header('supervisor'), message })
        continue
      }
      supervisorId = only
    }
    if (data.status === 'training' && !(ojtPartnerId && supervisorId)) {
      extra.push({ row, column: header('status'), message: 'Status Magang perlu Tempat magang dan Dosen pembimbing. Isi keduanya, lalu impor lagi.' })
      continue
    }
    // An In house student's placement is a magang that already ended: it needs its Kembali, which is its Sejak
    const back = header('magangEnd')
    if (data.magangEnd && data.status !== 'in_house') {
      extra.push({ row, column: back, message: `${back} hanya untuk status In house. Kosongkan tanggalnya, atau ubah statusnya.` })
      continue
    }
    if (data.status === 'in_house' && (ojtPartnerId || supervisorId) && !data.magangEnd) {
      extra.push({ row, column: header('status'), message: `In house dengan ${[ojtPartnerId && 'Tempat magang', supervisorId && 'Dosen pembimbing'].filter(Boolean).join(' dan ')} perlu tanggal ${back}. Isi tanggalnya, atau kosongkan Tempat magang dan Dosen pembimbing.` })
      continue
    }
    if (data.magangEnd && !(ojtPartnerId && supervisorId)) {
      extra.push({ row, column: back, message: `${back} perlu Tempat magang dan Dosen pembimbing. Isi keduanya, lalu impor lagi.` })
      continue
    }
    if (data.magangEnd && data.statusSince && data.statusSince !== data.magangEnd) {
      extra.push({ row, column: header('statusSince'), message: `Sejak harus sama dengan ${back}, atau dikosongkan.` })
      continue
    }
    if (data.magangStart && data.status !== 'training' && !data.magangEnd) {
      extra.push({ row, column: header('magangStart'), message: `Mulai magang hanya untuk status Magang, atau In house yang sudah kembali (isi juga ${back}).` })
      continue
    }
    if (data.magangStart && data.magangEnd && data.magangStart > data.magangEnd) {
      extra.push({ row, column: header('magangStart'), message: `Mulai magang tidak boleh setelah ${back}. Periksa kedua tanggalnya, lalu impor lagi.` })
      continue
    }
    // A Training row's Sejak is its magang's Mulai: one of the two may be left out
    if (data.magangStart && data.status === 'training' && data.statusSince && data.statusSince !== data.magangStart) {
      extra.push({ row, column: header('statusSince'), message: 'Sejak harus sama dengan Mulai magang, atau dikosongkan.' })
      continue
    }
    if (isAway(data.status) && !data.statusReason) {
      extra.push({ row, column: header('statusReason'), message: STATUS_REASON_REQUIRED })
      continue
    }
    // A blank Sejak stays empty: the first period of an imported entry may have no day until Staf Akademik know it (spec §4)
    targets.push({ ...data, cameFromLevel: data.cameFrom ?? null, ...storable(kasir?.get(data.nim)), statusSince: data.magangEnd ?? data.magangStart ?? data.statusSince ?? null, statusReason: isAway(data.status) ? data.statusReason! : null, jurusanId, cohortId, nik: data.nik ?? null, address: data.address ?? null, emergencyName: null, emergencyRelation: null, emergencyPhone: null, email: data.email ?? null,
      // Training keeps them on its ongoing magang, an In house row back from it on one that ended as Kembali; Cuti and
      // Keluar rows have none (refused above)
      placement: data.status === 'training' ? { ojtPartnerId: ojtPartnerId!, supervisorId: supervisorId!, startedOn: data.magangStart ?? data.statusSince ?? null } : data.magangEnd ? { ojtPartnerId: ojtPartnerId!, supervisorId: supervisorId!, startedOn: data.magangStart ?? null, endedOn: data.magangEnd } : null })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], STUDENT_COLUMNS)
  const warnings = kasir
    ? targets.filter((t) => t.paidAmount === null).map((t) => `NIM ${t.nim} belum ada di kasir; data pembayarannya belum bisa ditampilkan`)
    : ['Kasir tidak bisa dihubungi, jadi NIM belum dicek ke kasir']
  const warned = warnings.length ? { warnings } : {}
  if (dryRun) return { imported: targets.length, preview: targets.map((t) => `${t.nim} · ${t.name}`), ...warned }

  try {
    await db.transaction(async (tx) => {
      // The dosen were looked up before this transaction: one switched off since then must not get a student
      for (const id of [...new Set(targets.flatMap((t) => (t.placement ? [t.placement.supervisorId] : [])))].sort()) await assertLecturer(tx, id)
      // The kelas were matched by name before this transaction; one whose gelombang changed since (it was empty) no longer fits
      const kelas = await lockKelas(tx, targets.map((t) => t.cohortId))
      for (const t of targets) if (t.cohortId && !(kelas.get(t.cohortId) && matchesCohort(kelas.get(t.cohortId)!, t))) throw cohortMismatch()
      // Mulai is the row's Mulai magang, or Sejak for Training; unknown when the sheet has neither
      // One row per student, so each one's Riwayat perubahan names who imported it; kasir's figures are left out, as on create
      for (const t of targets) {
        const { id, classesJoined } = await insertStudent(tx, { ...t, passwordHash: UNUSABLE_PASSWORD_HASH, fromImport: true }, actor)
        // The row already names the Tempat magang and Dosen pembimbing as the sheet typed them
        const { totalFee: _, paidAmount: __, placement: ___, ...fields } = t
        await recordAudit({ actorId: actor.id, action: 'student.imported', entityType: 'student', entityId: id, after: { ...fields, ...(classesJoined && { classesJoined }) }, ip: actor.ip }, tx)
      }
    })
  } catch (err) {
    throw mapPgError(err)
  }
  return { imported: targets.length, ...warned }
}
