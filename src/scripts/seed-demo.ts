import { and, eq, inArray, isNull, like, not, or } from 'drizzle-orm'
import { connectOwner, db as appDb } from '../db/client.ts'
import type { DbOrTx } from '../db/client.ts'
import { hashPassword, newTemporaryPassword } from '../lib/passwords.ts'
import { auditLogs } from '../modules/audit/schema.ts'
import { cohorts } from '../modules/cohorts/schema.ts'
import { kelasCode } from '../modules/cohorts/service.ts'
import { users } from '../modules/auth/schema.ts'
import { jurusan } from '../modules/jurusan/schema.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../modules/graduation/schema.ts'
import { examGrades, magang, tugasAkhir } from '../modules/magang/schema.ts'
import { startMagang } from '../modules/magang/service.ts'
import { enrollments, meetingAttendance, meetingLecturers, offeringLecturers } from '../modules/offerings/schema.ts'
import { partners } from '../modules/partners/schema.ts'
import { DEFAULT_COURSE_WEIGHTS, courses } from '../modules/courses/schema.ts'
import { cohortMemberships, currentPeriods, priorCourseGrades, statusPeriods, studentProfiles, students } from '../modules/students/schema.ts'
import { firstPeriod } from '../modules/students/periods.ts'
import type { AlumniStatus, Gender, StudentStatus } from '../modules/students/schema.ts'
import { continueStudent } from '../modules/students/continue.ts'
import { insertAccount } from '../modules/users/service.ts'
import { witaDate } from '../lib/time.ts'
import { INTAKE_WAVES, SEMESTER_KINDS, semesterKind } from '../types.ts'
import type { IntakeWave, Level } from '../types.ts'
import { seedGraduate, seedLaporan } from './seed-graduate.ts'
import { firstRow } from '../lib/rows.ts'
import { defined } from '../lib/test-support.ts'

export const DEMO_EMAIL_DOMAIN = 'demo.local'
export const DEMO_ROUND = 'Gelombang Demo'

const PROGRAM_MONTHS: Record<Level, number> = { d1: 12, d2: 24, d3: 36 }
const MONTH = 30.44 * 86_400_000
const addMonths = (d: Date, n: number) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + n); return x }
// When an intake began: Reguler in September of its tahun masuk, Non-reguler the February after (owner, 2026-11-22)
export const entryOf = (intakeYear: number, wave: IntakeWave) => wave === 'reguler' ? new Date(Date.UTC(intakeYear, 8, 1)) : new Date(Date.UTC(intakeYear + 1, 1, 1))
const semesterAt = (level: Level, monthsIn: number) => Math.min(Math.max(Math.floor(monthsIn / 6) + 1, 1), PROGRAM_MONTHS[level] / 6)
// The program's magang semesters (SPI, 2026-12-01): when the first begins and the last ends, counted from the entry
const magangStart = (level: Level, entry: Date) => addMonths(entry, 6 * SEMESTER_KINDS[level].indexOf('magang'))
const magangEnd = (level: Level, entry: Date) => addMonths(entry, 6 * (SEMESTER_KINDS[level].lastIndexOf('magang') + 1))
// Made-up fees: a whole program's total for the 2022 angkatan, rising each year after
const PROGRAM_FEE: Record<Level, number> = { d1: 25_000_000, d2: 45_000_000, d3: 65_000_000 }
const FEE_RISE_PER_YEAR = 1_500_000
const FIRST_L = ['Putu', 'Made', 'Nyoman', 'Ketut', 'Komang', 'Kadek', 'Wayan', 'Gede', 'Agus', 'Budi', 'Rizky', 'Fajar', 'Andi', 'Bayu', 'Yoga', 'Dimas']
const FIRST_P = ['Putu', 'Made', 'Nyoman', 'Ketut', 'Komang', 'Kadek', 'Ayu', 'Dewi', 'Siti', 'Rina', 'Dian', 'Eka', 'Wulan', 'Intan', 'Nur', 'Sari']
// Made-up names and places
const LECTURERS = ['I Made Sudarma', 'Ni Ketut Ariani', 'I Wayan Gunawan', 'Ni Luh Putu Sartika', 'Gede Arya Pratama']
// The partners (mitra), each with an MoU term and most with a made-up Alamat and PIC; a Training student's Tempat magang is one of them
export const DEMO_PARTNERS: (typeof partners.$inferInsert)[] = [
  { name: 'Hotel Nusa Dua Indah', type: 'hotel', startDate: '2024-01-15', endDate: '2027-01-14', address: 'Jl. Pratama No. 18, Nusa Dua, Badung', picName: 'Ni Kadek Ayu Lestari' },
  { name: 'Ubud Garden Resort', type: 'hotel', startDate: '2024-07-01', endDate: '2027-06-30', address: 'Jl. Raya Sanggingan No. 7, Ubud, Gianyar', picName: 'I Gusti Ngurah Putra' },
  { name: 'Seminyak Beach Villa', type: 'hotel', startDate: '2025-03-01', endDate: '2028-02-28', address: 'Jl. Kayu Aya No. 21, Seminyak, Badung', picName: 'Putu Diah Pradnyani' },
  { name: 'Jimbaran Bay Hotel', type: 'hotel', startDate: '2025-08-18', endDate: '2027-08-17', address: 'Jl. Uluwatu No. 45, Jimbaran, Badung', picName: 'Komang Adi Wiguna' },
  { name: 'Sanur Sunrise Resort', type: 'hotel', startDate: '2026-02-02', endDate: '2029-02-01', address: 'Jl. Danau Tamblingan No. 12, Sanur, Denpasar' },
  { name: 'Kuta Harbour Hotel', type: 'hotel', startDate: '2026-09-01', endDate: '2028-08-31' },
  { name: 'Restoran Teras Sanur', type: 'restaurant', startDate: '2024-11-01', endDate: '2026-12-31', address: 'Jl. Danau Poso No. 3, Sanur, Denpasar', picName: 'Made Wirawan' },
  { name: 'Dapur Pantai Jimbaran', type: 'restaurant', startDate: '2025-05-12', endDate: '2027-05-11', picName: 'Ni Luh Sukmawati' },
  { name: 'Warung Bukit Ubud', type: 'restaurant', startDate: '2026-01-05', endDate: '2028-01-04', address: 'Jl. Bisma No. 9, Ubud, Gianyar', picName: 'Wayan Sudiarta' },
  { name: 'Kedai Laut Canggu', type: 'restaurant', startDate: '2026-06-15', endDate: '2027-06-14' },
]
// Made-up ships for Onboard alumni
export const DEMO_SHIPS = ['MV Samudra Indah', 'MS Bali Princess', 'MV Pacific Voyager', 'MS Nusantara Star', 'MV Aurora Seas']
// Made-up streets for the Alamat (SAK-63)
const STREETS = ['Jl. Gatot Subroto', 'Jl. Teuku Umar', 'Jl. Hayam Wuruk', 'Jl. Diponegoro', 'Jl. Sudirman', 'Jl. Kenanga', 'Jl. Pulau Bali', 'Jl. Raya Kuta']
const BIRTH_PLACES = ['Denpasar', 'Singaraja', 'Tabanan', 'Gianyar', 'Klungkung', 'Negara', 'Mataram', 'Surabaya', 'Banyuwangi', 'Jakarta']
const LAST = ['Suartika', 'Wirawan', 'Pratama', 'Saputra', 'Mahendra', 'Kusuma', 'Santoso', 'Wijaya', 'Lestari', 'Permana', 'Darmawan', 'Sari', 'Hidayat', 'Adnyana', 'Puspita', 'Nugraha', 'Anggraini', 'Susanto', 'Ariani', 'Purnama']

// Small seeded PRNG so every run produces the same students
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const demoEmail = like(users.email, `%@${DEMO_EMAIL_DOMAIN}`)
// Demo student emails start with the NIM's digits, so this only ever matches the demo dosen
const demoLecturerEmail = like(users.email, `dosen%@${DEMO_EMAIL_DOMAIN}`)

export async function resetDemo(db: DbOrTx, opts: { nodeEnv?: string } = {}): Promise<{ removed: number }> {
  return db.transaction(async (tx) => {
    const demo = await tx
      .select({ profileId: studentProfiles.id, studentId: students.id, userId: users.id })
      .from(studentProfiles)
      .innerJoin(students, eq(students.id, studentProfiles.studentId))
      .innerJoin(users, eq(users.id, students.userId))
      .where(demoEmail)
    const lecturerIds = (await tx.select({ id: users.id }).from(users).where(demoLecturerEmail)).map((u) => u.id)
    const profileIds = demo.map((d) => d.profileId)
    const userIds = [...demo.map((d) => d.userId), ...lecturerIds]
    if (profileIds.length) {
      // The audit rows of Lanjut program, which the service writes
      await tx.delete(auditLogs).where(and(eq(auditLogs.entityType, 'student'), inArray(auditLogs.entityId, profileIds)))
      // Absensi staff gave demo students while practising
      await tx.delete(meetingAttendance).where(inArray(meetingAttendance.studentProfileId, profileIds))
      await tx.delete(enrollments).where(inArray(enrollments.studentProfileId, profileIds))
      await tx.delete(cohortMemberships).where(inArray(cohortMemberships.studentProfileId, profileIds))
      await tx.delete(wisudaEntries).where(inArray(wisudaEntries.studentProfileId, profileIds))
      // The wisuda actions' audit rows, which name the wisuda record
      const recordIds = (await tx.select({ id: wisudaRecords.id }).from(wisudaRecords).where(inArray(wisudaRecords.studentProfileId, profileIds))).map((c) => c.id)
      if (recordIds.length) await tx.delete(auditLogs).where(and(eq(auditLogs.entityType, 'wisuda_record'), inArray(auditLogs.entityId, recordIds)))
      await tx.delete(wisudaRecords).where(inArray(wisudaRecords.studentProfileId, profileIds))
      // A Status alumni keeps its Lulus period (a trigger), and a period names the magang that began it
      await tx.update(studentProfiles).set({ alumniStatus: null, alumniSince: null, workplace: null }).where(inArray(studentProfiles.id, profileIds))
      await tx.delete(statusPeriods).where(inArray(statusPeriods.studentProfileId, profileIds))
      // exam_grades restrict their magang and tugas akhir
      const magangIds = tx.select({ id: magang.id }).from(magang).where(inArray(magang.studentProfileId, profileIds))
      const taIds = tx.select({ id: tugasAkhir.id }).from(tugasAkhir).where(inArray(tugasAkhir.studentProfileId, profileIds))
      await tx.delete(examGrades).where(or(inArray(examGrades.magangId, magangIds), inArray(examGrades.tugasAkhirId, taIds)))
      await tx.delete(tugasAkhir).where(inArray(tugasAkhir.studentProfileId, profileIds))
      await tx.delete(magang).where(inArray(magang.studentProfileId, profileIds)) // their places go with them
      await tx.delete(priorCourseGrades).where(inArray(priorCourseGrades.studentProfileId, profileIds))
      await tx.delete(studentProfiles).where(inArray(studentProfiles.id, profileIds))
      await tx.delete(students).where(inArray(students.id, demo.map((d) => d.studentId)))
    }
    // Only after the demo students' magang, records and results that point at them. Demo partners have no email to mark
    // them, only their names; neither they nor the round are in production (seedDemo refuses there), so a real one that
    // happens to share a name is left alone.
    if (opts.nodeEnv !== 'production') {
      await tx.delete(partners).where(inArray(partners.name, DEMO_PARTNERS.map((p) => p.name)))
      await tx.delete(graduationRounds).where(eq(graduationRounds.name, DEMO_ROUND))
    }
    if (!userIds.length) return { removed: 0 }
    // A demo dosen someone put on a class would otherwise block the delete
    if (lecturerIds.length) {
      await tx.delete(offeringLecturers).where(inArray(offeringLecturers.userId, lecturerIds))
      await tx.delete(meetingLecturers).where(inArray(meetingLecturers.userId, lecturerIds))
    }
    await tx.delete(auditLogs).where(and(eq(auditLogs.entityType, 'user'), inArray(auditLogs.entityId, userIds)))
    await tx.delete(users).where(inArray(users.id, userIds)) // sessions and roles cascade; a real magang under a demo dosen stops the reset
    return { removed: new Set(demo.map((d) => d.studentId)).size } // students, not program entries
  })
}

const KELAS_LABELS = ['A', 'B', 'C']
// The five newest intakes on that day, counted by their Reguler (September), so there is always one just begun
const intakeYears = (now: number) => {
  const year = Number(witaDate(new Date(now)).slice(0, 4))
  const last = entryOf(year, 'reguler').getTime() <= now ? year : year - 1
  return [last - 4, last - 3, last - 2, last - 1, last]
}

// Kelas A, B and C (as codes such as FBS2-26A) of one jurusan, program and tahun masuk, oldest label first. Made only when missing, so a re-seed (or a
// real kelas of the same name) keeps them. The reset leaves them too, like the jurusan: they carry no demo mark, and
// staff may have put classes in them.
// A Non-reguler intake, smaller, has one kelas (FBS2-25NA).
async function demoKelas(tx: DbOrTx, jurusanId: string, level: Level, intakeYear: number, now: number, intakeWave: IntakeWave = 'reguler'): Promise<string[]> {
  // The semester the kelas is in now, counted from its intake's start, within the program's length
  const currentSemester = semesterAt(level, Math.floor((now - entryOf(intakeYear, intakeWave).getTime()) / MONTH))
  const { code } = firstRow(await tx.select({ code: jurusan.code }).from(jurusan).where(eq(jurusan.id, jurusanId)))
  const labels = (intakeWave === 'reguler' ? KELAS_LABELS : ['A']).map((letter) => kelasCode({ jurusanCode: code, level, intakeYear, intakeWave, letter }))
  await tx.insert(cohorts).values(labels.map((label) => ({ jurusanId, intakeYear, intakeWave, label, currentSemester }))).onConflictDoNothing()
  const rows = await tx.select({ id: cohorts.id }).from(cohorts)
    .where(and(eq(cohorts.jurusanId, jurusanId), eq(cohorts.intakeYear, intakeYear), eq(cohorts.intakeWave, intakeWave), inArray(cohorts.label, labels))).orderBy(cohorts.label)
  return rows.map((r) => r.id)
}

// By the semester the student is in (SPI, 2026-12-01): kuliah, magang (most at their Tempat magang, a few not yet
// started), or, for a D3 past its magang (semester 5 and the tugas akhir), In house with the magang done
function pickStatus(rng: () => number, level: Level, monthsIn: number): StudentStatus {
  const r = rng()
  if (monthsIn >= PROGRAM_MONTHS[level]) return r < 0.95 ? 'lulus' : 'keluar'
  const kind = semesterKind(level, semesterAt(level, monthsIn))
  if (kind === 'magang') return r < 0.85 ? 'training' : 'in_house'
  if (pastMagang(level, monthsIn)) return 'in_house'
  return r < 0.06 ? 'cuti' : r < 0.1 ? 'keluar' : 'in_house'
}
const pastMagang = (level: Level, monthsIn: number) => monthsIn >= 6 * (SEMESTER_KINDS[level].lastIndexOf('magang') + 1)

// studentPassword (DEMO_STUDENT_PASSWORD in .env): every demo student gets it as an already-changed password, so a demo
// sign-in by NIM works across reseeds and never expires after 7 days. Demo dosen keep a temporary one.
// scale multiplies the students of each intake (1 by default), for the performance seed (test/perf/seed.ts).
export async function seedDemo(db: DbOrTx, opts: { nodeEnv?: string; now?: Date; studentPassword?: string; scale?: number } = {}): Promise<{ created: number }> {
  if (opts.nodeEnv === 'production') throw new Error('seed:demo tidak boleh dijalankan di production')
  const { passwordHash } = await newTemporaryPassword() // one hash for every demo user; argon2 per user is too slow
  const studentHash = opts.studentPassword ? await hashPassword(opts.studentPassword) : null
  // Made after the transaction commits: the magang service opens its own, and can't see these students before then
  const magangLater: (() => Promise<void>)[] = []
  const began = async (profileId: string, input: { ojtPartnerId: string; supervisorId: string; since: string }) => {
    const r = await startMagang({ ids: [profileId] }, input, { id: null, ip: null })
    if (r.changed !== 1) throw new Error(`Mulai magang contoh dilewati: ${JSON.stringify(r.skipped)}`)
  }
  const created = await db.transaction(async (tx) => {
    const [real] = await tx
      .select({ id: students.id })
      .from(students)
      .innerJoin(users, eq(users.id, students.userId))
      .where(or(isNull(users.email), not(demoEmail)))
      .limit(1)
    if (real) throw new Error('Database sudah berisi mahasiswa asli; seed:demo dibatalkan')
    await resetDemo(tx)
    const now = (opts.now ?? new Date()).getTime()
    const years = intakeYears(now)
    // The MoU terms are written for the 2026 intake and move along with the newest one, so they don't all end
    const moved = (day: string) => `${Number(day.slice(0, 4)) + defined(years.at(-1)) - 2026}${day.slice(4)}`
    const partnerIds = (await tx.insert(partners).values(DEMO_PARTNERS.map((p) => ({ ...p, startDate: moved(p.startDate), endDate: moved(p.endDate) }))).returning({ id: partners.id })).map((p) => p.id)

    const jurusanRows = await tx.select({ id: jurusan.id, code: jurusan.code }).from(jurusan).orderBy(jurusan.code)
    const wanted = ['FBP', 'FBS', 'HK'].map((code) => jurusanRows.find((j) => j.code === code))
    if (wanted.some((j) => !j)) throw new Error('Jurusan FBP, FBS dan HK belum ada; jalankan seed data acuan dulu')
    const rng = mulberry32(20261105)
    const int = (n: number) => Math.floor(rng() * n)
    const sequence = new Map<string, number>()
    let created = 0

    const lecturerIds: string[] = []
    for (const [i, name] of LECTURERS.entries()) {
      const email = `dosen${String(i + 1).padStart(2, '0')}@${DEMO_EMAIL_DOMAIN}`
      lecturerIds.push(await insertAccount(tx, { name, email, roles: ['dosen'], passwordHash }, { id: null, ip: null }))
    }
    // Its own sequence, so adding placements left every demo student's other values unchanged
    const placementRng = mulberry32(20261106)
    const pick = <T>(xs: readonly T[]): T => defined(xs[Math.floor(placementRng() * xs.length)])
    // Its own sequence too, for the same reason
    const feeRng = mulberry32(20261107)
    // And its own for the graduates, so every other value stays as it was
    const gradRng = mulberry32(20261112)
    const gradPick = <T>(xs: readonly T[]): T => defined(xs[Math.floor(gradRng() * xs.length)])
    // And its own for the graduates' magang
    const magangRng = mulberry32(20261117)
    const magangPick = <T>(xs: readonly T[]): T => defined(xs[Math.floor(magangRng() * xs.length)])
    const today = witaDate(new Date(now))
    // Birth place and date, from one more
    const birthRng = mulberry32(20261206)
    // Its own stream, so the earlier streams draw as before; about a third have no Alamat, as it is optional
    const addressRng = mulberry32(20261212)
    // Mulai magang and its days, from yet another sequence
    const dateRng = mulberry32(20261118)

    // A day after today would break the rule that a Sejak is never in the future
    const notAfterToday = (d: Date) => { const day = witaDate(d); return day > today ? today : day }
    // And its own for the kelas and No HP every student has
    const kelasRng = mulberry32(20261116)
    const kelas = new Map<string, string[]>()
    // An intake that hasn't started yet (Non-reguler of this year, before February) has no kelas and no students
    const started = (year: number, wave: IntakeWave) => entryOf(year, wave).getTime() <= now
    for (const year of years) for (const wave of INTAKE_WAVES) for (const j of wanted) for (const level of ['d1', 'd2', 'd3'] as const) {
      if (started(year, wave)) kelas.set(`${j!.id} ${level} ${year} ${wave}`, await demoKelas(tx, j!.id, level, year, now, wave))
    }
    const roundDeadline = witaDate(new Date(now - 120 * 86_400_000))
    const round = firstRow(await tx
      .insert(graduationRounds)
      .values({
        name: DEMO_ROUND, registrationClosesOn: roundDeadline, paymentInstructions: 'Contoh: transfer ke rekening demo',
        ceremonyAt: new Date(now - 60 * 86_400_000), location: 'Aula Kampus (demo)', closedAt: new Date(now - 45 * 86_400_000),
      })
      .returning({ id: graduationRounds.id }))

    for (const year of years) {
      for (const wave of INTAKE_WAVES) {
        if (!started(year, wave)) continue
        const entry = entryOf(year, wave)
        const monthsIn = Math.floor((now - entry.getTime()) / MONTH)
        const count = (11 + int(10)) * (opts.scale ?? 1)
        for (let i = 0; i < count; i++) {
          const level: Level = rng() < 0.5 ? 'd1' : rng() < 0.7 ? 'd2' : 'd3' // 50% / 35% / 15%
          const j = wanted[int(3)]!
          const gender: Gender = rng() < 0.5 ? 'l' : 'p'
          const status = pickStatus(rng, level, monthsIn)
          // SPI's NIM: number (from 1001 within the intake), angkatan, the month the intake began, intake year
          const key = `${year} ${wave}`
          const seq = (sequence.get(key) ?? 1000) + 1
          sequence.set(key, seq)
          const nim = `${seq}.${String(year).slice(2)}.${String(entry.getUTCMonth() + 1).padStart(2, '0')}.${year}`
          const owing = ['in_house', 'training', 'cuti'].includes(status)
          const balance = owing ? (rng() < 0.45 ? 500_000 + 250_000 * int(35) : 0) : rng() < 0.08 ? 500_000 + 250_000 * int(7) : 0
          const balanceUpdatedAt = balance > 0 ? new Date(now - int(150) * 86_400_000) : null
          // One in five has a 10% or 25% discount; the largest balance (9 million) is below the smallest total
          const discount = feeRng() < 0.2 ? (feeRng() < 0.5 ? 0.1 : 0.25) : 0
          const totalFee = Math.round(((PROGRAM_FEE[level] + FEE_RISE_PER_YEAR * (year - 2022)) * (1 - discount)) / 50_000) * 50_000
          const name = `${(gender === 'l' ? FIRST_L : FIRST_P)[int(16)]} ${LAST[int(LAST.length)]}`
          const phone = `0812${String(Math.floor(kelasRng() * 1e8)).padStart(8, '0')}`
          const options = kelas.get(`${j.id} ${level} ${year} ${wave}`)!
          const cohortId = defined(options[Math.floor(kelasRng() * options.length)], 'kelas')
          const userId = await insertAccount(tx, { name, email: `${nim.toLowerCase()}@${DEMO_EMAIL_DOMAIN}`, phone, roles: ['mahasiswa'], passwordHash: studentHash ?? passwordHash }, { id: null, ip: null })
          const lulus = status === 'lulus'
          const endDate = addMonths(entry, PROGRAM_MONTHS[level])
          const draw = lulus ? gradRng() * 0.95 : 1
          const alumniStatus: AlumniStatus | null = !lulus ? null : draw < 0.4 ? 'on_board' : draw < 0.65 ? 'landbase' : 'alumni'
          // Made-up birth data (mandatory), from its own sequence: 17 to 24 years before the intake
          const birthDate = `${year - 17 - Math.floor(birthRng() * 8)}-${String(1 + Math.floor(birthRng() * 12)).padStart(2, '0')}-${String(1 + Math.floor(birthRng() * 28)).padStart(2, '0')}`
          const student = firstRow(await tx.insert(students).values({ userId, nim, gender, birthPlace: BIRTH_PLACES[Math.floor(birthRng() * BIRTH_PLACES.length)], birthDate, address: addressRng() < 0.35 ? null : `${STREETS[Math.floor(addressRng() * STREETS.length)]} No. ${1 + Math.floor(addressRng() * 120)}, ${BIRTH_PLACES[Math.floor(addressRng() * 5)]}`, totalFee, paidAmount: totalFee - balance, balanceUpdatedAt }).returning({ id: students.id }))
          // Training and Lulus students start In house: their magang is made below, by the service
          const profile = firstRow(await tx.insert(studentProfiles).values({ studentId: student.id, jurusanId: j.id, level, intakeYear: year, intakeWave: wave, angkatan: year - 2000 }).returning({ id: studentProfiles.id }))
          const first = status === 'training' || lulus ? 'in_house' : status
          // From the day their intake began: every row the app makes has a day (only the import may leave one unknown)
          await firstPeriod(tx, profile.id, student.id, { status: first, startedOn: notAfterToday(entry), reason: first === 'cuti' ? 'Sakit' : first === 'keluar' ? 'Mengundurkan diri' : null })
          await tx.insert(cohortMemberships).values({ studentProfileId: profile.id, cohortId })
          // Mulai in the first weeks of the program's first magang semester
          const magangSince = notAfterToday(new Date(magangStart(level, entry).getTime() + (dateRng() * 30 | 0) * 86_400_000))
          if (status === 'training') {
            const input = { ojtPartnerId: pick(partnerIds), supervisorId: pick(lecturerIds), since: magangSince }
            magangLater.push(() => began(profile.id, input))
          }
          // A D3 studying on after its magang: the laporan came in, both nilai passed, at the end of semester 4
          if (status === 'in_house' && pastMagang(level, monthsIn)) {
            const input = { ojtPartnerId: pick(partnerIds), supervisorId: pick(lecturerIds), since: magangSince }
            magangLater.push(async () => {
              await began(profile.id, input)
              await seedLaporan(db, { profileId: profile.id, uploadedOn: notAfterToday(magangEnd(level, entry)), laporanName: `Laporan ${nim}.pdf`, passed: true })
            })
          }
          if (lulus) {
            const input = { ojtPartnerId: magangPick(partnerIds), supervisorId: magangPick(lecturerIds) }
            // Lulus on the end of their program, or the day the gelombang stopped taking laporan if that came first
            const lulusOn = notAfterToday(endDate) < roundDeadline ? notAfterToday(endDate) : roundDeadline
            const alumni = {
              status: alumniStatus!, since: notAfterToday(new Date(endDate.getTime() + (30 + Math.floor(gradRng() * 150)) * 86_400_000)),
              workplace: alumniStatus === 'on_board' ? gradPick(DEMO_SHIPS) : alumniStatus === 'landbase' ? gradPick(DEMO_PARTNERS).name : null,
            }
            magangLater.push(async () => {
              await began(profile.id, { ...input, since: magangSince })
              // A D3's laporan at the end of its magang semesters; its tugas akhir and Lulus at the end of the program
              const laporanOn = SEMESTER_KINDS[level].includes('tugas_akhir') ? witaDate(magangEnd(level, entry)) : undefined
              await seedGraduate(db, { profileId: profile.id, uploadedOn: lulusOn, laporanOn, round: { id: round.id, registrationClosesOn: roundDeadline }, laporanName: `Laporan ${nim}.pdf`, feePaidAt: new Date(`${lulusOn}T04:00:00Z`), alumni })
            })
          }
          created++
        }
      }
    }
    // insertAccount makes every account change its password at first sign-in; the known demo one is already changed
    if (studentHash) {
      await tx.update(users).set({ mustChangePassword: false })
        .where(inArray(users.id, tx.select({ id: students.userId }).from(students).innerJoin(users, eq(users.id, students.userId)).where(demoEmail)))
    }
    return created
  })
  for (const make of magangLater) await make()
  await seedPriorGrade(db)
  await seedUpgraders(db, opts.now ?? new Date())
  return { created }
}

// Nilai sebelum sistem for one D3 student still studying: one course, the first by code (made when the catalog is empty, as
// seed:kelas runs after this one and keeps it), in semester 1, where no kelas kuliah has a nilai yet
async function seedPriorGrade(db: DbOrTx): Promise<void> {
  const [student] = await db.select({ id: studentProfiles.id }).from(studentProfiles)
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .where(and(eq(studentProfiles.level, 'd3'), eq(currentPeriods.status, 'in_house'), isNull(studentProfiles.previousProfileId))).orderBy(students.nim).limit(1)
  if (!student) throw new Error('Mahasiswa D3 contoh tidak ada untuk nilai sebelum sistem')
  await db.insert(courses).values({ code: 'FBS101', name: 'Basic F&B Service', sks: 4, weightKehadiran: DEFAULT_COURSE_WEIGHTS.kehadiran, weightTugas: DEFAULT_COURSE_WEIGHTS.tugas, weightSikap: DEFAULT_COURSE_WEIGHTS.sikap, weightPraktik: DEFAULT_COURSE_WEIGHTS.praktik, weightUjian: DEFAULT_COURSE_WEIGHTS.ujian }).onConflictDoNothing()
  const course = firstRow(await db.select({ id: courses.id, sks: courses.sks }).from(courses).orderBy(courses.code).limit(1))
  await db.insert(priorCourseGrades).values({ studentProfileId: student.id, courseId: course.id, semester: 1, sks: course.sks, score: '84.5' })
}

// Four students who continue to a higher program, through the service so they follow its rules. It runs after the
// seed's transaction commits, because the service opens its own.
async function seedUpgraders(db: DbOrTx, now: Date): Promise<void> {
  const d1 = (status: StudentStatus) =>
    db.select({ id: studentProfiles.id, jurusanId: studentProfiles.jurusanId }).from(studentProfiles)
      .innerJoin(students, eq(students.id, studentProfiles.studentId))
      .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
      .where(and(eq(studentProfiles.level, 'd1'), eq(currentPeriods.status, status))).orderBy(students.nim)
  const [graduate, ...graduates] = await d1('lulus')
  // From August until the September intake every D1 is in its magang semester and few are In house: Lulus ones stand in
  const [inHouse, chain, skipper] = [...await d1('in_house'), ...graduates]
  if (!inHouse || !chain || !skipper || !graduate) throw new Error('Mahasiswa D1 contoh tidak cukup untuk yang lanjut program')
  const year = Number(witaDate(now).slice(0, 4))
  const actor = { id: null, ip: null }
  // Into kelas A of the new program and year, made when the year is past the demo's own
  const go = async (from: { id: string; jurusanId: string }, level: Level) => {
    const [cohortId] = await demoKelas(db, from.jurusanId, level, year, now.getTime())
    return (await continueStudent(from.id, { level, jurusanId: from.jurusanId, intakeYear: year, intakeWave: 'reguler', angkatan: year - 2000, cohortId }, actor)).id
  }
  await go(inHouse, 'd2') // D1 closes as Naik program, D2 is In house
  await go(graduate, 'd2') // the D1 stays Lulus
  const d2 = await go(chain, 'd2')
  await go({ id: d2, jurusanId: chain.jurusanId }, 'd3') // D1 -> D2 -> D3
  await go(skipper, 'd3') // D1 -> D3 directly, skipping D2
}

if (import.meta.main) {
  // The reset removes the demo users' audit rows, which only the owner may do
  const db = connectOwner()
  const nodeEnv = process.env.NODE_ENV
  try {
    if (process.argv.includes('--reset')) console.log(`Dihapus ${(await resetDemo(db, { nodeEnv })).removed} mahasiswa contoh`)
    else console.log(`Dibuat ${(await seedDemo(db, { nodeEnv, studentPassword: process.env.DEMO_STUDENT_PASSWORD || undefined })).created} mahasiswa contoh, ${LECTURERS.length} dosen contoh dan ${DEMO_PARTNERS.length} mitra contoh`)
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await db.$client.end()
    await appDb.$client.end() // the app pool Lanjut program used
  }
}
