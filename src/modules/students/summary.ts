import { and, desc, eq, isNotNull, isNull, max, sql } from 'drizzle-orm'
import { IsoDay, IsoInstant } from '../../lib/openapi.ts'
import { alias } from 'drizzle-orm/pg-core'
import { LOGIN_STATES, hasLaterEntry, loginStateOf } from './filter.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { INTAKE_WAVES, LEVELS, hasTugasAkhir } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { graduationRounds, lulusViaEnum, wisudaRecords } from '../graduation/schema.ts'
import { WaitingBecause, WisudaWord, wisudaStatus } from '../graduation/words.ts'
import { jurusan } from '../jurusan/schema.ts'
import { courseGaps, missingKurikulumSemesters } from '../offerings/nilai-math.ts'
import { partners } from '../partners/schema.ts'
import { KASIR_SKIPS, kasirSkipped, kasirSyncedAtIso } from '../kasir/service.ts'
import { latestMagang, magangEndEnum, tugasAkhir } from '../magang/schema.ts'
import { ExamNilai, examAverageSql, examDoneSql } from '../magang/exam-sql.ts'
import { examNilaiOf } from '../magang/grades.ts'
import { MagangState, magangStateSql, tugasAkhirAverageSql, tugasAkhirDoneSql, tugasAkhirInSql } from '../magang/state.ts'
import { missingOwnClasses } from './classes.ts'
import { alumniStatusEnum, cohortMemberships, currentPeriods, genderEnum, statusPeriods, studentProfiles, studentStatusEnum, students } from './schema.ts'
import type { StudentStatus } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'
import { continueUsed, studentDocumentUrl, studentNotFound } from './service.ts'

// StudentSummary: one student entry as every student screen reads it, and the reads that build it

// D3's tugas akhir (magang/tugas-akhir.ts): its document in Google Drive and the nilai of its three dosen (magang/
// grades.ts), each null until there. Here, not in the magang module, so the student schema needs no import back from it.
const TugasAkhir = z.object({
  document: z.object({ name: z.string(), url: z.string(), receivedOn: IsoDay }).nullable(),
  nilai: z.union([ExamNilai, z.null()]),
}).openapi('TugasAkhir')
type TugasAkhir = z.infer<typeof TugasAkhir>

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

export async function load(id: string, tx: DbOrTx = db): Promise<StudentSummary | undefined> {
  const [row] = await selectSummaries(tx).where(eq(studentProfiles.id, id))
  if (!row) return undefined
  const { newest } = firstRow(await tx.select({ newest: max(auditLogs.id) }).from(auditLogs).where(aboutStudent(id)))
  const [left] = row.status === 'lulus' && !row.cohort?.id
    ? await tx.select({ id: cohorts.id, name: cohorts.label }).from(cohortMemberships).innerJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
      .where(and(eq(cohortMemberships.studentProfileId, id), isNotNull(cohortMemberships.endedAt))).orderBy(desc(cohortMemberships.endedAt)).limit(1)
    : []
  return { ...view(row), version: String(newest ?? 0), missingClasses: await missingOwnClasses(tx, id), courseGaps: await courseGaps(tx, id),
    kurikulumGaps: await missingKurikulumSemesters(tx, id),
    tugasAkhir: hasTugasAkhir(row.level) ? await tugasAkhirOf(tx, id) : null, ...(row.status === 'lulus' && { leftCohort: left ?? null }),
    cancelContinueBlocked: row.previous?.id ? await continueUsed(tx, id) : false, kasirSkipped: kasirSkipped(row.nim) }
}

/**
 * Audit rows that may have changed the data of the student `profileId` belongs to: those about any of their program entries,
 * and an edit of their account in Pengguna or Pegawai (name, email, No HP). Only an edit: a login sent to them (student.login_activated)
 * names the address it went to and changes nothing here. The ids are arrays, not `in (select …)`: with the `or` Postgres
 * then uses an index for each half, where it would read the whole audit log on every student page.
 */
export const aboutStudent = (profileId: string) => sql`(
  (${auditLogs.entityType} = 'student' and ${auditLogs.entityId} = any(array(select p.id::text from student_profiles p where p.student_id = (select q.student_id from student_profiles q where q.id = ${profileId}))))
  or (${auditLogs.action} in ('user.updated', 'employee.updated') and ${auditLogs.entityId} = (select s.user_id::text from students s join student_profiles q on q.student_id = s.id where q.id = ${profileId})))`
