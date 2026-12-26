// The practice ("latihan") copy of the system, for usability sessions with staff on this laptop. Its own database,
// academic_latihan; Gmail and Sentry off; laporan and MoU uploads go to the real Drive account but into practice
// folders, so practice files never mix with real ones (the owner's choice, 2026-11-14).
//   pnpm latihan:reset   (re)create the database with the same starting data, before each participant, in the semester
//                        running that day, and write the session kit filled in for it (latihan-calendar.ts)
//   pnpm latihan:api     the API on :3100 (with a fake kasir on :3199), for the web's `pnpm dev:latihan` on :5174
// Participants sign in as peserta1@latihan.local, peserta2@… and peserta3@… with LATIHAN_PASSWORD below.
import { spawn, spawnSync } from 'node:child_process'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import * as schema from '../db/schema.ts'
import { checkData } from '../db/invariants.ts'
import { setupAppRole } from '../db/roles.ts'
import { seedReferenceData } from '../db/seed.ts'
import { env } from '../env.ts'
import { UNUSABLE_PASSWORD_HASH, hashPassword } from '../lib/passwords.ts'
import { startFakeKasir } from './fake-kasir.ts'
import { DEFAULT_COURSE_WEIGHTS } from '../modules/courses/schema.ts'
import { kelasCode } from '../modules/cohorts/service.ts'
import { syncMeetings } from '../modules/offerings/meetings.ts'
import { kurikulumMissingSql } from '../modules/offerings/nilai-math.ts'
import { applyAction } from '../modules/graduation/actions.ts'
import { closeRound } from '../modules/graduation/attendance.ts'
import { createRound } from '../modules/graduation/rounds.ts'
import { WISUDA_WORDS } from '../modules/graduation/words.ts'
import { insertMagang, moveMagang, returnMagang, startMagang } from '../modules/magang/service.ts'
import type { MagangBulkResult } from '../modules/magang/service.ts'
import { witaDate } from '../lib/time.ts'
import { GRADUATED_DAYS, daysBefore, nimOf, practiceCalendar, termName, writeKit } from './latihan-calendar.ts'
import type { Intake } from './latihan-calendar.ts'
import { seedGraduate, seedLaporan } from './seed-graduate.ts'
import { firstPeriod } from '../modules/students/periods.ts'
import { getSettings, updateSettings } from '../modules/settings/service.ts'
import { transkripOf } from '../modules/students/transkrip.ts'
import type { Level, Role } from '../types.ts'
import { firstRow } from '../lib/rows.ts'
import { defined } from '../lib/test-support.ts'

export const LATIHAN_PASSWORD = 'Latihan-SPI-2026'
// Made up, for the fake kasir the practice API talks to (port 3199)
const KASIR_PORT = 3199
const KASIR_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const NAME = 'academic_latihan'
const KIT_FOLDER = '.tmp/latihan'
const named = (url: string, db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).toString()

// The reset empties every table, so it must never reach a database other than the practice one
export function assertPracticeDatabase(name: string): void {
  if (!name.endsWith('_latihan')) throw new Error(`Only a *_latihan database is reset, not ${name}`)
}

function urls() {
  if (!env.DATABASE_OWNER_URL) throw new Error('DATABASE_OWNER_URL is not set')
  return { owner: named(env.DATABASE_OWNER_URL, NAME), app: named(env.DATABASE_URL, NAME), maintenance: named(env.DATABASE_OWNER_URL, 'postgres') }
}

async function reset() {
  const u = urls()
  const admin = postgres(u.maintenance, { onnotice: () => {} })
  if (!(await admin`select 1 from pg_database where datname = ${NAME}`).length) await admin.unsafe(`create database ${NAME}`)
  await admin.end()

  const client = postgres(u.owner, { onnotice: () => {} })
  const db = drizzle(client, { schema, casing: 'snake_case' })
  try {
    const { name } = firstRow(await client`select current_database() as name`)
    assertPracticeDatabase(String(name))
    await migrate(db, { migrationsFolder: './drizzle' })
    await setupAppRole(db, u.app)
    const tables = await client`select tablename from pg_tables where schemaname = 'public'`
    await client.unsafe(`truncate ${tables.map((t) => `"public"."${t.tablename}"`).join(', ')} restart identity cascade`)
    await seedReferenceData(db)
    // The magang states are made by the magang service, which talks to the database in DATABASE_URL: a child process
    // pointed at the practice database, so the service and these inserts meet in one place
    const child = spawnSync(process.execPath, ['--env-file=.env', 'src/scripts/latihan.ts', 'scenario'], { stdio: 'inherit', env: { ...process.env, DATABASE_URL: u.app, KASIR_URL: '', KASIR_API_KEY: '' } })
    if (child.status !== 0) throw new Error('Latihan data could not be made')
    await writeKit(witaDate(new Date()), KIT_FOLDER)
    console.log(`Kartu tugas untuk semester ini: ${KIT_FOLDER}/kit.md, dengan file Excel-nya di folder yang sama.`)
    console.log(`Latihan siap. Masuk sebagai peserta1@latihan.local (atau peserta2, peserta3) dengan kata sandi di src/scripts/latihan.ts.`)
  } finally {
    await client.end()
  }
}

type Db = ReturnType<typeof drizzle<typeof schema>>

// The scenario, in the process whose DATABASE_URL is the practice database (see reset)
async function scenario() {
  const u = urls()
  const client = postgres(u.owner, { onnotice: () => {} })
  const db = drizzle(client, { schema, casing: 'snake_case' })
  try {
    assertPracticeDatabase(String(firstRow(await client`select current_database() as name`).name))
    // The magang service writes where DATABASE_URL points
    assertPracticeDatabase(new URL(env.DATABASE_URL).pathname.slice(1))
    await seedScenario(db)
    for (const line of await selfCheck(db)) console.log(line)
  } finally {
    await client.end()
    await (await import('../db/client.ts')).db.$client.end() // the app pool the magang service used
  }
}

// The starting situation every task in the session kit needs (docs/usability/kit.md)
export async function seedScenario(db: Db) {
  const { users, userRoles, students, studentProfiles, cohortMemberships, cohorts, partners, terms, courses, curriculumPackages, curriculumPackageCourses, classOfferings, enrollments, graduationRounds, jurusan, wisudaRecords, rooms, offeringLecturers, offeringSlots, employeeCourses, priorCourseGrades } = schema
  const staffHash = await hashPassword(LATIHAN_PASSWORD)
  const account = async (name: string, email: string, roles: Role[]) => {
    const u = firstRow(await db.insert(users).values({ name, email, passwordHash: staffHash, mustChangePassword: false }).returning({ id: users.id }))
    await db.insert(userRoles).values(roles.map((role) => ({ userId: u.id, role })))
    return u.id
  }
  for (const n of [1, 2, 3]) await account(`Peserta ${n}`, `peserta${n}@latihan.local`, ['staf_akademik'])
  await account('Fasilitator', 'fasilitator@latihan.local', ['staf_akademik', 'admin_sistem'])
  const dosen = [await account('Ibu Made Sari', 'dosen1@latihan.local', ['dosen']), await account('Bapak Ketut Arya', 'dosen2@latihan.local', ['dosen']), await account('Ibu Ni Luh Dewi', 'dosen3@latihan.local', ['dosen'])]

  // Dates are counted back from today, so the scenario reads the same whenever the copy is reset
  const today = witaDate(new Date())
  const ago = (days: number) => daysBefore(today, days)
  const calendar = practiceCalendar(today)
  const { newest, semesterBefore, yearBefore, twoYearsBefore } = calendar

  // MoU that began before this year and end after it
  const inYear = (from: number, day: string) => `${Number(today.slice(0, 4)) + from}-${day}`
  const mitra = await db.insert(partners).values([
    { name: 'Hotel Segara Nusa Dua', type: 'hotel', startDate: inYear(-1, '01-01'), endDate: inYear(1, '12-31'), address: 'Jl. Nusa Dua Selatan No. 5, Badung', picName: 'Ni Made Rahayu' },
    { name: 'Ubud Wana Resort', type: 'hotel', startDate: inYear(-1, '07-01'), endDate: inYear(1, '06-30'), address: 'Jl. Raya Kedewatan No. 22, Ubud, Gianyar', picName: 'I Ketut Suardana' },
    { name: 'Warung Rempah Seminyak', type: 'restaurant', startDate: inYear(-1, '03-01'), endDate: inYear(1, '02-28'), address: 'Jl. Petitenget No. 14, Seminyak, Badung', picName: 'Kadek Widiastuti' },
    { name: 'Jimbaran Seafood Terrace', type: 'restaurant', startDate: inYear(-1, '06-01'), endDate: inYear(2, '05-31') },
    // More mitra, so the Tempat magang picker has a long list to scroll
    ...['Kuta Bay Hotel', 'Sanur Sunrise Resort', 'Legian Palm Hotel', 'Canggu Surf Lodge', 'Uluwatu Cliff Resort', 'Nusa Dua Grand Suites'].map((name) => ({ name, type: 'hotel' as const, startDate: inYear(-1, '05-01'), endDate: inYear(2, '04-30') })),
    ...['Dapur Bali Kita', 'Warung Sari Rasa', 'Kedai Kopi Ubud', 'Restoran Pantai Melasti', 'Bakso & Mie Denpasar', 'Cafe Tepi Sawah'].map((name) => ({ name, type: 'restaurant' as const, startDate: inYear(-1, '05-01'), endDate: inYear(2, '04-30') })),
    // 25 or more in all (a real list is longer than a screen, and the picker searches on the server)
    ...['Tanjung Benoa Beach Hotel', 'Ubud Sawah Villas', 'Pecatu Hills Resort', 'Seminyak Square Hotel', 'Kintamani View Lodge', 'Lovina Sunset Hotel', 'Amed Dive Resort', 'Candidasa Bay Hotel'].map((name) => ({ name, type: 'hotel' as const, startDate: inYear(-1, '06-01'), endDate: inYear(2, '05-31') })),
    ...['Warung Nasi Bu Dewi', 'Restoran Teras Kuta', 'Kopi Kintamani Sanur', 'Dapur Laut Tuban', 'Cafe Pasar Sukawati', 'Kedai Jaja Bali'].map((name) => ({ name, type: 'restaurant' as const, startDate: inYear(-1, '06-01'), endDate: inYear(2, '05-31') })),
  ]).returning({ id: partners.id })

  await db.insert(terms).values({ ...calendar.previous, closedAt: new Date(), startedAt: new Date() })
  const term = firstRow(await db.insert(terms).values({ ...calendar.running, isActive: true, startedAt: new Date() }).returning({ id: terms.id }))
  const j = Object.fromEntries((await db.select({ id: jurusan.id, code: jurusan.code }).from(jurusan)).map((r) => [r.code, r.id]))
  const jurusanOf = (code: string) => defined(j[code], `jurusan ${code}`)
  const dosenAt = (i: number) => defined(dosen[i], `dosen ${i}`)
  const mitraAt = (i: number) => defined(mitra[i], `mitra ${i}`)
  const mk = await db.insert(courses).values([
    // Each has its Indonesian name too, as Ubah mata kuliah asks for one
    { code: 'MK101', name: 'Pengantar Hospitality', nameIndonesian: 'Pengantar Perhotelan', sks: 2 },
    { code: 'MK102', name: 'Bahasa Inggris Hotel', nameIndonesian: 'Bahasa Inggris Perhotelan', sks: 2 },
    { code: 'MK103', name: 'Dasar Food & Beverage', nameIndonesian: 'Dasar Makanan dan Minuman', sks: 3 },
  ].map((c) => ({ ...c, weightKehadiran: DEFAULT_COURSE_WEIGHTS.kehadiran, weightTugas: DEFAULT_COURSE_WEIGHTS.tugas, weightSikap: DEFAULT_COURSE_WEIGHTS.sikap, weightPraktik: DEFAULT_COURSE_WEIGHTS.praktik, weightUjian: DEFAULT_COURSE_WEIGHTS.ujian }))).returning({ id: courses.id })
  const mkAt = (i: number) => defined(mk[i], `mata kuliah ${i}`)
  // Semester 1 is the same for D1, D2 and D3; the D2 students in the newest kelas carry Tugas 13 (D1's semester 2 is magang)
  for (const code of ['FBS', 'FBP', 'HK']) for (const level of ['d1', 'd2', 'd3'] as const) {
    const pkg = firstRow(await db.insert(curriculumPackages).values({ jurusanId: jurusanOf(code), level, semester: 1 }).returning({ id: curriculumPackages.id }))
    await db.insert(curriculumPackageCourses).values(mk.map((c) => ({ packageId: pkg.id, courseId: c.id })))
  }
  const cohortIntake = (i: Intake) => ({ intakeYear: i.year, intakeWave: i.wave })
  const kelasLabel = (jurusanCode: string, i: Intake, letter = 'A', level: Level = 'd1') => kelasCode({ jurusanCode, level, ...cohortIntake(i), letter })
  const kelas = Object.fromEntries(await Promise.all(([['FBS', 'A'], ['FBS', 'B'], ['FBP', 'A'], ['HK', 'A']] as const).map(async ([code, label]) =>
    [`${code}${label}`, firstRow(await db.insert(cohorts).values({ jurusanId: jurusanOf(code), ...cohortIntake(newest), label: kelasLabel(code, newest, label), currentSemester: 1 }).returning({ id: cohorts.id })).id])))

  // Every student sits in a kelas: those of other intakes in kelas A of theirs, which has no classes this semester.
  // Tugas 12 needs a D2 kelas for Gede's Lanjut program.
  const lama = new Map<string, string>()
  const kelasLama = async (code: string, intake: Intake, level: Level = 'd1', currentSemester = intake === newest ? 1 : 2) => {
    const key = kelasLabel(code, intake, 'A', level)
    if (!lama.has(key)) lama.set(key, firstRow(await db.insert(cohorts).values({ jurusanId: jurusanOf(code), ...cohortIntake(intake), label: key, currentSemester }).returning({ id: cohorts.id })).id)
    return lama.get(key)!
  }
  await kelasLama('FBS', newest, 'd2')
  let phones = 0

  // Birth data is mandatory: made-up places, and dates 17 to 22 years before the intake
  const BIRTH_PLACES = ['Denpasar', 'Singaraja', 'Tabanan', 'Gianyar', 'Klungkung', 'Negara', 'Mataram', 'Surabaya']
  const actor = { id: null, ip: null }
  type S = { no: number; name: string; gender: 'l' | 'p'; code: string; intake: Intake; level?: Level; kelas?: string; kelasId?: string; status?: 'in_house' | 'cuti'; reason?: string; paid?: number; total?: null; since?: string }
  // Every student starts In house (or Cuti); magang and graduation go through the services below
  const student = async (s: S, imported?: { place: number; dosen: number }) => {
    // Made-up numbers, one per student
    const u = firstRow(await db.insert(users).values({ name: s.name, email: null, phone: `0812000${String(++phones).padStart(5, '0')}`, passwordHash: UNUSABLE_PASSWORD_HASH }).returning({ id: users.id }))
    await db.insert(userRoles).values({ userId: u.id, role: 'mahasiswa' })
    const st = firstRow(await db.insert(students).values({ userId: u.id, nim: nimOf(s.no, s.intake), gender: s.gender, birthPlace: BIRTH_PLACES[phones % BIRTH_PLACES.length], birthDate: `${s.intake.year - 17 - (phones % 6)}-${String(1 + (phones % 12)).padStart(2, '0')}-${String(1 + ((phones * 7) % 28)).padStart(2, '0')}`, totalFee: s.total === null ? null : 20_000_000, paidAmount: s.paid ?? 20_000_000 }).returning({ id: students.id }))
    const p = firstRow(await db.insert(studentProfiles).values({
      studentId: st.id, jurusanId: jurusanOf(s.code), level: s.level ?? 'd1', ...cohortIntake(s.intake), angkatan: s.intake.year - 2000, fromImport: !!imported,
    }).returning({ id: studentProfiles.id }))
    // The one entry the Excel import made mid-magang: Training from its first status, with a first place and no Mulai known
    if (imported) {
      const magangId = await insertMagang(db, { profileId: p.id, supervisorId: dosenAt(imported.dosen), partnerId: mitraAt(imported.place).id, startedOn: null, fromImport: true })
      await firstPeriod(db, p.id, st.id, { status: 'training', startedOn: null, magangId })
    } else await firstPeriod(db, p.id, st.id, { status: s.status ?? 'in_house', startedOn: s.since ?? calendar.entryDay(s.intake), reason: s.reason ?? null })
    await db.insert(cohortMemberships).values({ studentProfileId: p.id, cohortId: s.kelasId ?? (s.kelas ? kelas[s.kelas] : await kelasLama(s.code, s.intake)) })
    return p.id
  }
  // One student at a time, through the service the screens use; one it skips stops the seed
  const once = async (done: Promise<MagangBulkResult>) => {
    const r = await done
    if (r.changed !== 1) throw new Error(`Latihan magang step skipped: ${JSON.stringify(r.skipped)}`)
  }
  const mulai = (id: string, place: number, daysAgo: number) => once(startMagang({ ids: [id] }, { ojtPartnerId: mitraAt(place).id, supervisorId: dosenAt(place % dosen.length), since: ago(daysAgo) }, actor))
  const pindah = (id: string, place: number, daysAgo: number) => once(moveMagang({ ids: [id] }, { ojtPartnerId: mitraAt(place).id, on: ago(daysAgo) }, actor))
  const kembali = (id: string, daysAgo: number) => once(returnMagang({ ids: [id] }, { on: ago(daysAgo) }, actor))

  // In house, the newest intake, in kelas: start magang, Cuti or Keluar, kelas moves
  // [number in the NIM, name, gender, kelas, program]
  const inHouse = [
    [1001, 'Ayu Lestari', 'p', 'FBSA'], [1002, 'I Made Wirawan', 'l', 'FBSA'], [1003, 'Ni Luh Putu Sari', 'p', 'FBSA'],
    [1004, 'Komang Adi Saputra', 'l', 'FBSA'], [1005, 'Kadek Dewi Anggreni', 'p', 'FBSA'], [1006, 'Gede Surya Pratama', 'l', 'FBSA'],
    [1007, 'Putu Rina Wulandari', 'p', 'FBSB'], [1008, 'Wayan Agus Setiawan', 'l', 'FBSB'],
    [1009, 'Desak Made Purnami', 'p', 'FBPA'], [1010, 'Ketut Bayu Mahendra', 'l', 'FBPA'],
    [1011, 'Siti Nurhaliza', 'p', 'HKA'], [1012, 'Andi Pratama', 'l', 'HKA'], [1013, 'Dewi Kartika', 'p', 'HKA'],
    // D2 in the same kelas (a kelas mixes programs): semester 2 is kuliah for them, magang for D1, so they get the next semester's classes
    [1014, 'Ni Komang Sri Wahyuni', 'p', 'FBSA', 'd2'], [1015, 'I Nyoman Darma Putra', 'l', 'FBSB', 'd2'], [1016, 'Luh Gede Ariani', 'p', 'FBPA', 'd2'],
  ] as const
  const inHouseIds: [string, string][] = []
  for (const [no, name, gender, k, level] of inHouse) inHouseIds.push([await student({ no, name, gender, code: k.slice(0, -1), intake: newest, level: level ?? 'd1', kelas: k, paid: no === 1005 ? 12_000_000 : 20_000_000 }), k])
  // The other Gelombang masuk: the intake of the semester before, now in its semester 2 with no classes here. D1's
  // semester 2 is magang, so Siapkan semester gives this kelas no classes
  const waveKelas = firstRow(await db.insert(cohorts).values({ jurusanId: jurusanOf('HK'), ...cohortIntake(semesterBefore), label: kelasLabel('HK', semesterBefore), currentSemester: 2 }).returning({ id: cohorts.id }))
  for (const [no, name, gender] of [[1001, 'Ni Kadek Ayu Lestari', 'p'], [1002, 'I Gede Arya Wiguna', 'l'], [1003, 'Putu Eka Pradnyani', 'p']] as const) {
    await student({ no, name, gender, code: 'HK', intake: semesterBefore, kelasId: waveKelas.id })
  }
  await student({ no: 1017, name: 'Bagus Wicaksono', gender: 'l', code: 'HK', intake: newest, kelas: 'HKA', status: 'cuti', reason: 'Sakit, istirahat satu semester', since: ago(21) })

  // Their classes this semester, so a kelas move has classes to move
  for (const k of Object.keys(kelas)) {
    const made = await db.insert(classOfferings).values(mk.map((c) => ({ termId: term.id, cohortId: kelas[k], courseId: c.id, semester: 1 }))).returning({ id: classOfferings.id })
    const members = inHouseIds.filter(([, kk]) => kk === k).map(([id]) => id)
    if (members.length) await db.insert(enrollments).values(members.flatMap((studentProfileId) => made.map((o) => ({ studentProfileId, offeringId: o.id }))))
  }

  // Mata kuliah tasks 13-16: rooms, and a dosen and jadwal on every class but FBS B's MK103, which Tugas 14 sets (and
  // which then clashes with FBS A's MK103: same dosen, same room, same morning)
  const room = Object.fromEntries((await db.insert(rooms).values(['Ruang 101', 'Ruang 102', 'Mock-up Restaurant', 'Main Kitchen', 'Front Office Lab'].map((name) => ({ name }))).returning()).map((r) => [r.name, r.id]))
  // [kelas, course (index into mk), day, starts, ends, room, dosen (index)]
  const week: [string, number, number, string, string, string, number][] = [
    ['FBSA', 0, 1, '08:00', '10:00', 'Ruang 101', 0], ['FBSA', 1, 2, '08:00', '10:00', 'Ruang 101', 1], ['FBSA', 2, 3, '08:00', '12:00', 'Mock-up Restaurant', 2],
    ['FBSB', 0, 1, '10:00', '12:00', 'Ruang 101', 0], ['FBSB', 1, 2, '10:00', '12:00', 'Ruang 102', 1],
    ['FBPA', 0, 4, '08:00', '10:00', 'Ruang 102', 0], ['FBPA', 1, 4, '10:00', '12:00', 'Ruang 102', 1], ['FBPA', 2, 5, '08:00', '12:00', 'Main Kitchen', 2],
    ['HKA', 0, 1, '13:00', '15:00', 'Ruang 101', 0], ['HKA', 1, 2, '13:00', '15:00', 'Ruang 102', 1], ['HKA', 2, 3, '13:00', '15:00', 'Front Office Lab', 2],
  ]
  for (const [k, c, day, startsAt, endsAt, name, d] of week) {
    const o = firstRow(await db.select({ id: classOfferings.id }).from(classOfferings).where(sql`${classOfferings.cohortId} = ${kelas[k]} and ${classOfferings.courseId} = ${mkAt(c).id}`))
    await db.insert(offeringLecturers).values({ offeringId: o.id, userId: dosenAt(d) })
    // What a dosen teaches is on their mata kuliah list too, which Isi dosen otomatis reads
    await db.insert(employeeCourses).values({ userId: dosenAt(d), courseId: mkAt(c).id }).onConflictDoNothing()
    await db.insert(offeringSlots).values({ offeringId: o.id, day, startsAt, endsAt, room: name, roomId: room[name] })
  }
  // Every class with a jadwal gets its meetings (pertemuan), as saving a jadwal in the app does
  for (const o of await db.select({ id: classOfferings.id }).from(classOfferings)) await syncMeetings(db, o.id, actor)
  // Tugas 13 prepares the next semester: D2 (and D3, the same up to its magang) semester 2 has a paket for F&B Service and F&B Product, none for Housekeeping
  const mk2 = await db.insert(courses).values([
    { code: 'MK201', name: 'Bahasa Inggris Hotel II', nameIndonesian: 'Bahasa Inggris Perhotelan II', sks: 2 },
    { code: 'MK202', name: 'Restaurant Service', nameIndonesian: 'Pelayanan Restoran', sks: 3 },
  ].map((c) => ({ ...c, weightKehadiran: DEFAULT_COURSE_WEIGHTS.kehadiran, weightTugas: DEFAULT_COURSE_WEIGHTS.tugas, weightSikap: DEFAULT_COURSE_WEIGHTS.sikap, weightPraktik: DEFAULT_COURSE_WEIGHTS.praktik, weightUjian: DEFAULT_COURSE_WEIGHTS.ujian }))).returning({ id: courses.id })
  for (const code of ['FBS', 'FBP']) for (const level of ['d2', 'd3'] as const) {
    const pkg = firstRow(await db.insert(curriculumPackages).values({ jurusanId: jurusanOf(code), level, semester: 2 }).returning({ id: curriculumPackages.id }))
    // MK103 (Dasar Food & Beverage) is in semester 2 too, already taught by a dosen who has it on their list: "Isi dosen otomatis" has something to fill
    await db.insert(curriculumPackageCourses).values([...mk2, mkAt(2)].map((c) => ({ packageId: pkg.id, courseId: c.id })))
  }

  // Training, the intake of a year before: the laporan akhir (one still owes biaya kuliah)
  await mulai(await student({ no: 1001, name: 'Rizky Ramadhan', gender: 'l', code: 'FBS', intake: yearBefore }), 0, 110)
  await mulai(await student({ no: 1002, name: 'Intan Ayu Lestari', gender: 'p', code: 'FBS', intake: yearBefore }), 1, 110)
  await mulai(await student({ no: 1003, name: 'Fajar Nugroho', gender: 'l', code: 'HK', intake: yearBefore }), 2, 110)
  await mulai(await student({ no: 1004, name: 'Maria Fransiska', gender: 'p', code: 'HK', intake: yearBefore, paid: 15_000_000 }), 3, 110)

  // Training that has moved once, and two In house students back from the hotel (Menunggu laporan; one still owes biaya kuliah)
  const laksmi = await student({ no: 1005, name: 'Laksmi Pertiwi', gender: 'p', code: 'FBS', intake: yearBefore })
  await mulai(laksmi, 0, 110)
  await pindah(laksmi, 1, 63)
  const oka = await student({ no: 1006, name: 'Oka Mahardika', gender: 'l', code: 'FBS', intake: yearBefore })
  await mulai(oka, 2, 110)
  await kembali(oka, 14)
  const tari = await student({ no: 1007, name: 'Tari Handayani', gender: 'p', code: 'HK', intake: yearBefore, paid: 15_000_000 })
  await mulai(tari, 3, 110)
  await kembali(tari, 7)

  // Laporan in with its nilai passed, biaya kuliah not lunas (Laporan diterima); and the one student the Excel import made mid-magang, no Mulai known
  const wulan = await student({ no: 1008, name: 'Wulan Sari', gender: 'p', code: 'HK', intake: yearBefore, paid: 15_000_000 })
  await mulai(wulan, 1, 120)
  await seedLaporan(db, { profileId: wulan, uploadedOn: ago(10), laporanName: `${nimOf(1008, yearBefore)} - Wulan Sari - D1 HK - Laporan akhir.pdf`, passed: true })
  // Her nilai ujian laporan magang is graded by three dosen. Her intake began before the first semester run here (the
  // closed one), so the kurikulum isn't checked and Luluskan stops only at biaya kuliah
  await student({ no: 1009, name: 'Surya Dharma', gender: 'l', code: 'FBS', intake: yearBefore }, { place: 2, dosen: 1 })
  // Laporan in with its nilai passed, and kasir has her row but no Total bayar yet: Luluskan waits until Staf Akademik
  // ticks Lunas, dikonfirmasi keuangan (Tandai lunas) on her page
  const kirana = await student({ no: 1020, name: 'Putu Ayu Kirana', gender: 'p', code: 'FBS', intake: yearBefore, paid: 18_000_000, total: null })
  await mulai(kirana, 4, 120)
  await seedLaporan(db, { profileId: kirana, uploadedOn: ago(9), laporanName: `${nimOf(1020, yearBefore)} - Putu Ayu Kirana - D1 FBS - Laporan akhir.pdf`, passed: true })

  // Wisuda. A graduate: Training, then the laporan, the same placement an upload makes (the laporan ended their magang, so
  // Urungkan unggah laporan takes them back to Training). Not lunas when `paid` is below the total.
  const feeDay = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000)
  type G = { round: { id: string; registrationClosesOn: string }; uploadedAgo: number; feeAgo?: number; alumniSince?: string }
  // Each graduate studied semester 1 before the system: their nilai sebelum sistem, so the transkrip is complete and
  // Unduh transkrip gives a No Sertifikat
  let graduates = 0
  const graduate = async (s: S, g: G) => {
    const id = await student(s)
    const n = graduates++
    await db.insert(priorCourseGrades).values(mk.map((c, i) => ({ studentProfileId: id, courseId: c.id, semester: 1, sks: defined([2, 2, 3][i], 'sks'), score: String(78 + ((n * 5 + i * 7) % 15)) })))
    await mulai(id, 0, g.uploadedAgo + 120)
    await seedGraduate(db, {
      profileId: id, uploadedOn: ago(g.uploadedAgo), round: g.round, laporanName: `${nimOf(s.no, s.intake)} - ${s.name} - D1 ${s.code} - Laporan akhir.pdf`,
      feePaidAt: g.feeAgo !== undefined ? feeDay(g.feeAgo) : g.alumniSince ? feeDay(g.uploadedAgo - 1) : null,
      alumni: g.alumniSince ? { status: 'alumni', since: g.alumniSince, workplace: null } : undefined,
    })
    return id
  }
  const recordOf = async (profileId: string) => firstRow(await db.select({ id: wisudaRecords.id }).from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, profileId))).id

  // A D3 with one nilai sebelum sistem (MK101, semester 1), which no kelas kuliah here has graded. Its kelas is at its
  // tugas akhir, semester 6, so Tugas 13 makes it no classes
  const priorStudent = await student({ no: 1003, name: 'Made Darma Yasa', gender: 'l', code: 'FBS', intake: twoYearsBefore, level: 'd3', kelasId: await kelasLama('FBS', twoYearsBefore, 'd3', 6) })
  await db.insert(priorCourseGrades).values({ studentProfileId: priorStudent, courseId: mkAt(0).id, semester: 1, sks: 2, score: '84.5' })
  // Pengaturan dokumen saved as it is, so the practice app can print a transkrip (the other seeds leave it unconfirmed)
  await updateSettings(await getSettings(), actor)

  // Last year's graduates, already Alumni
  const oldDeadline = ago(377)
  const old = firstRow(await db.insert(graduationRounds).values({ name: `Gelombang ${calendar.graduatedYear}`, registrationClosesOn: oldDeadline, paymentInstructions: 'Transfer ke rekening BCA SPI', ceremonyAt: new Date(Date.now() - 342 * 86_400_000), location: 'Aula SPI', closedAt: new Date(Date.now() - 341 * 86_400_000) }).returning({ id: graduationRounds.id }))
  const closed = { round: { id: old.id, registrationClosesOn: oldDeadline }, uploadedAgo: GRADUATED_DAYS, alumniSince: ago(341) }
  await graduate({ no: 1001, name: 'Sari Wulandari', gender: 'p', code: 'FBS', intake: twoYearsBefore }, closed)
  await graduate({ no: 1002, name: 'Bayu Nugraha', gender: 'l', code: 'HK', intake: twoYearsBefore }, closed)

  // A gelombang closed by Catat kehadiran dan tutup, through the service: one student came (Sudah diwisuda), the other
  // was Terdaftar and did not (Tidak hadir, waiting for the next gelombang, which takes them in below)
  const earlyDeadline = ago(80)
  const early = firstRow(await db.insert(graduationRounds).values({ name: 'Gelombang Latihan Awal', registrationClosesOn: earlyDeadline, paymentInstructions: 'Transfer Rp 1.500.000 ke rekening BCA SPI', ceremonyAt: new Date(Date.now() - 70 * 86_400_000), location: 'Aula SPI' }).returning({ id: graduationRounds.id }))
  const earlyRound = { round: { id: early.id, registrationClosesOn: earlyDeadline }, uploadedAgo: 100, feeAgo: 75 }
  const came = await graduate({ no: 1010, name: 'Rama Wijaya', gender: 'l', code: 'FBP', intake: yearBefore }, earlyRound)
  await graduate({ no: 1011, name: 'Sinta Dewi', gender: 'p', code: 'FBP', intake: yearBefore }, earlyRound)
  const closing = await closeRound(early.id, { hadir: [await recordOf(came)] }, actor)
  if (closing.diwisuda !== 1 || closing.tidakHadir !== 1) throw new Error(`Latihan closing: ${JSON.stringify(closing)}`)

  // The open gelombang, whose ceremony has passed (Catat kehadiran dan tutup), made by the service, which takes in the
  // student who was Tidak hadir. Its words: Belum bayar, Terdaftar, Biaya kuliah belum lunas, Tidak ikut, Batal wisuda
  // and (laporan after Pendaftaran tutup) Menunggu.
  const openDeadline = ago(12)
  const open = await createRound({ name: calendar.openRound, registrationClosesOn: openDeadline, paymentInstructions: 'Transfer Rp 1.500.000 ke rekening BCA SPI', ceremonyAt: new Date(Date.now() - 5 * 86_400_000).toISOString(), location: 'Aula SPI' }, actor)
  const inOpen = { round: { id: open.id, registrationClosesOn: openDeadline }, uploadedAgo: 28 }
  await graduate({ no: 1012, name: 'Yoga Pradana', gender: 'l', code: 'FBP', intake: yearBefore }, inOpen)
  await graduate({ no: 1013, name: 'Nanda Permata', gender: 'p', code: 'FBP', intake: yearBefore }, inOpen)
  await graduate({ no: 1014, name: 'Agung Prasetya', gender: 'l', code: 'FBP', intake: yearBefore }, { ...inOpen, feeAgo: 16 })
  await graduate({ no: 1015, name: 'Citra Maharani', gender: 'p', code: 'FBP', intake: yearBefore }, { ...inOpen, feeAgo: 16 })
  await graduate({ no: 1016, name: 'Dimas Saputra', gender: 'l', code: 'FBP', intake: yearBefore, paid: 15_000_000 }, { ...inOpen, feeAgo: 16 })
  const eka = await graduate({ no: 1017, name: 'Eka Putra', gender: 'l', code: 'FBP', intake: yearBefore }, inOpen)
  const gita = await graduate({ no: 1018, name: 'Gita Lestari', gender: 'p', code: 'FBP', intake: yearBefore }, inOpen)
  await graduate({ no: 1019, name: 'Hendra Wijaya', gender: 'l', code: 'FBP', intake: yearBefore }, { ...inOpen, uploadedAgo: 5 })
  // Tidak ikut and Batal wisuda, through the wisuda actions the screens use
  for (const [profileId, body] of [
    [eka, { action: 'tidak_ikut' as const, reason: 'Bekerja di luar daerah' }],
    [gita, { action: 'batal' as const, reason: 'Pindah ke kampus lain' }],
  ] as const) {
    const r = await applyAction({ ...body, ids: [await recordOf(profileId)] }, actor)
    if (r.changed !== 1) throw new Error(`Latihan wisuda action skipped: ${JSON.stringify(r.skipped)}`)
  }

  // Absensi on the first held meetings of FBS A's classes, mixed statuses, a Materi Pokok and a Metode Pembelajaran, so
  // the Pertemuan list's fill states and the Rekap absensi have something to show
  const PATTERN = ['hadir', 'hadir', 'hadir', 'izin', 'hadir', 'sakit', 'hadir', 'alpa'] as const
  for (const o of await db.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.cohortId, kelas.FBSA))) {
    const held = (await db.select().from(schema.classMeetings).where(eq(schema.classMeetings.offeringId, o.id)).orderBy(schema.classMeetings.date)).filter((m) => m.date <= today).slice(0, 3)
    const listed = await db.select({ id: enrollments.studentProfileId }).from(enrollments).where(and(eq(enrollments.offeringId, o.id), isNull(enrollments.leftAt)))
    for (const [n, m] of held.entries()) {
      await db.update(schema.classMeetings).set({ materi: `Materi pertemuan ${n + 1}`, metode: 'Ceramah dan praktik' }).where(eq(schema.classMeetings.id, m.id))
      if (listed.length) await db.insert(schema.meetingAttendance).values(listed.map((s, i) => ({ meetingId: m.id, studentProfileId: s.id, status: defined(PATTERN[(i + n) % PATTERN.length], 'status') })))
    }
  }
}

// Every rule holds, and every task finds what it needs; a reset that can't promise both stops here. Says what it found.
export async function selfCheck(db: Db): Promise<string[]> {
  const found: string[] = []
  const broken = (await checkData(db)).filter((r) => r.status === 'broken')
  if (broken.length) throw new Error(`Latihan data breaks: ${broken.map((r) => r.name).join('; ')}`)
  const { next } = practiceCalendar(witaDate(new Date()))
  const count = async (q: ReturnType<typeof sql>) => Number(([...(await db.execute(q))][0] as { n: unknown }).n)
  const needs: [string, ReturnType<typeof sql>, number][] = [
    ['Non-reguler kelas with its students (Gelombang masuk filter)', sql`select count(*) as n from student_profiles p join cohort_memberships m on m.student_profile_id = p.id and m.ended_at is null join cohorts c on c.id = m.cohort_id where p.intake_wave = 'non_reguler' and c.intake_wave = 'non_reguler'`, 3],
    ['In house in a kelas, no placement (mulai magang, Cuti/Keluar, pindah kelas)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id join cohort_memberships m on m.student_profile_id = p.id and m.ended_at is null where cp.status = 'in_house' and not exists (select 1 from magang g where g.student_profile_id = p.id)`, 8],
    ['Training, biaya kuliah lunas (unggah laporan)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id where cp.status = 'training' and s.paid_amount = s.total_fee`, 2],
    ['Training, belum lunas', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id where cp.status = 'training' and s.paid_amount < s.total_fee`, 1],
    ['Belum bayar, in the open gelombang', sql`select count(*) as n from wisuda_status where word = 'belum_bayar'`, 2],
    ['Terdaftar (biaya wisuda sudah dibayar, biaya kuliah lunas)', sql`select count(*) as n from wisuda_status where word = 'terdaftar'`, 2],
    ['Open gelombang whose ceremony has passed (Tutup gelombang)', sql`select count(*) as n from graduation_rounds where closed_at is null and ceremony_at < now()`, 1],
    ['Alumni from a closed gelombang (Landbase)', sql`select count(*) as n from student_profiles where alumni_status = 'alumni'`, 2],
    ['Belum magang (In house, no magang or the latest ended Berhenti)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id where cp.status = 'in_house' and coalesce((select m.ended_as::text from magang m where m.student_profile_id = p.id order by m.created_at desc limit 1), '') <> 'kembali'`, 8],
    ['Sedang magang (Training)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id where cp.status = 'training'`, 5],
    ['Menunggu laporan (In house, the latest magang ended Kembali)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id where cp.status = 'in_house' and (select m.ended_as::text from magang m where m.student_profile_id = p.id order by m.created_at desc limit 1) = 'kembali'`, 2],
    ['Training who has moved once (Pindah tempat done, Urungkan pindah)', sql`select count(*) as n from magang m where m.ended_as is null and (select count(*) from magang_places pl where pl.magang_id = m.id) = 2`, 1],
    ['Training with a known Mulai', sql`select count(*) as n from magang m where m.ended_as is null and not exists (select 1 from magang_places pl where pl.magang_id = m.id and pl.started_on is null)`, 4],
    ['Mitra to scroll in the Tempat magang picker', sql`select count(*) as n from partners`, 25],
    ['Students holding the mahasiswa role (all of them)', sql`select (not exists (select 1 from students s where not exists (select 1 from user_roles r where r.user_id = s.user_id and r.role = 'mahasiswa')))::int as n`, 1],
    ['Sedang magang with no Mulai known (an imported Training student)', sql`select count(*) as n from magang m join magang_places pl on pl.magang_id = m.id where m.from_import and m.ended_as is null and pl.started_on is null`, 1],
    ['Laporan diterima (laporan in, In house, biaya kuliah not lunas)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id join latest_magang lm on lm.student_profile_id = p.id join students s on s.id = p.student_id where cp.status = 'in_house' and lm.ended_as = 'kembali' and lm.laporan_drive_id is not null and s.paid_amount < s.total_fee`, 1],
    ['A closed gelombang with one Tidak hadir (Koreksi kehadiran)', sql`select count(*) as n from wisuda_entries e join graduation_rounds g on g.id = e.round_id where g.closed_at is not null and e.outcome = 'tidak_hadir'`, 1],
    ['Mitra and dosen to pick', sql`select least((select count(*) from partners), (select count(*) from user_roles where role = 'dosen')) as n`, 3],
    ['An active semester with classes (pindah kelas moves classes)', sql`select count(*) as n from class_offerings o join terms t on t.id = o.term_id where t.is_active`, 12],
    ['Laporan diterima, held up only by biaya kuliah (Luluskan)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id join latest_magang lm on lm.student_profile_id = p.id where cp.status = 'in_house' and lm.laporan_drive_id is not null and not ${kurikulumMissingSql(sql`p.id`)}`, 1],
    ['Rooms to pick in a jadwal (Tugas 14)', sql`select count(*) as n from rooms`, 5],
    ['FBS B\'s MK103 with no dosen and no jadwal (Tugas 14)', sql`select count(*) as n from class_offerings o join courses c on c.id = o.course_id where c.code = 'MK103' and not exists (select 1 from offering_lecturers l where l.offering_id = o.id) and not exists (select 1 from offering_slots s where s.offering_id = o.id)`, 1],
    ['Classes with a jadwal for the Kalender (Tugas 16)', sql`select count(*) as n from offering_slots`, 11],
    ['Meetings for the Kalender (pertemuan)', sql`select count(distinct offering_id) as n from class_meetings`, 11],
    ['Absensi filled on held meetings (Rekap absensi)', sql`select count(distinct meeting_id) as n from meeting_attendance`, 3],
    ['A paket for D2 semester 2 in two jurusan, none in HK (Tugas 13)', sql`select count(distinct jurusan_id) as n from curriculum_packages where level = 'd2' and semester = 2`, 2],
    ['No paket in a magang or tugas akhir semester', sql`select (not exists (select 1 from curriculum_packages where (level = 'd1' and semester = 2) or (level in ('d2', 'd3') and semester in (3, 4)) or (level = 'd3' and semester = 6)))::int as n`, 1],
    [`No later semester yet: Tugas 13 adds ${termName(next)}`, sql`select (not exists (select 1 from terms where academic_year = ${next.academicYear} and kind = ${next.kind}))::int as n`, 1],
    ['A semester 2 course already taught by a dosen who has it on their list (Isi dosen otomatis, Tugas 13)', sql`select count(distinct pc.course_id) as n from curriculum_package_courses pc join curriculum_packages p on p.id = pc.package_id join class_offerings o on o.course_id = pc.course_id join offering_lecturers l on l.offering_id = o.id join employee_courses ec on ec.user_id = l.user_id and ec.course_id = pc.course_id where p.semester = 2`, 1],
  ]
  // Kasir has a row but no Total bayar (a null total_fee with a paid_amount): Tandai lunas on the student page, then Luluskan
  needs.push(['Laporan diterima, kasir with no Total bayar (Tandai lunas, then Luluskan)', sql`select count(*) as n from student_profiles p join current_periods cp on cp.student_profile_id = p.id join latest_magang lm on lm.student_profile_id = p.id join students s on s.id = p.student_id where cp.status = 'in_house' and lm.laporan_drive_id is not null and s.total_fee is null and s.paid_amount is not null and p.lunas_confirmed_at is null`, 1])
  // Every graduate's transkrip can be downloaded: no nilai missing, none failed (No Sertifikat, Tarik kembali nomor)
  const lulus = await db.select({ id: schema.studentProfiles.id }).from(schema.studentProfiles).innerJoin(schema.currentPeriods, eq(schema.currentPeriods.studentProfileId, schema.studentProfiles.id)).where(eq(schema.currentPeriods.status, 'lulus'))
  let incomplete = 0
  for (const p of lulus) { const t = await transkripOf(db, p.id); if (t.missing || t.failed) incomplete++ }
  if (!lulus.length || incomplete) throw new Error(`Latihan task without its data: Lulus with a complete transkrip (${incomplete} of ${lulus.length} incomplete)`)
  found.push(`ok  Lulus with a complete transkrip (Unduh transkrip): ${lulus.length}`)
  // Every wisuda word has a student, and a task for it
  for (const w of WISUDA_WORDS) needs.push([`Wisuda: ${w}`, sql`select count(*) as n from wisuda_status where word = ${w}`, 1])
  for (const [task, q, min] of needs) {
    const n = await count(q)
    if (n < min) throw new Error(`Latihan task without its data: ${task} (${n} < ${min})`)
    found.push(`ok  ${task}: ${n}`)
  }
  return found
}

async function api() {
  const u = urls()
  const kasir = await startFakeKasir({ databaseUrl: u.app, port: KASIR_PORT, apiKey: KASIR_KEY })
  const child = spawn(process.execPath, ['--env-file=.env', '--import', './src/instrument.ts', 'src/index.ts'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      // This laptop only: the practice passwords are in the repo, and the sessions may run on campus Wi-Fi
      DATABASE_URL: u.app, DATABASE_OWNER_URL: '', PORT: '3100', LISTEN_HOST: '127.0.0.1', APP_ORIGIN: 'http://localhost:5174', COOKIE_SECURE: 'false',
      GMAIL_REFRESH_TOKEN: '', SENTRY_DSN: '', UPLOAD_DIR: './.tmp/uploads-latihan',
      KASIR_URL: `http://127.0.0.1:${KASIR_PORT}/`, KASIR_API_KEY: KASIR_KEY,
      GOOGLE_DRIVE_FOLDER: 'Akademik/Latihan-Laporan', GOOGLE_DRIVE_MOU_FOLDER: 'Akademik/Latihan-MoU',
    },
  })
  child.on('exit', (code) => void kasir.close().finally(() => process.exit(code ?? 0)))
}

if (import.meta.main) {
  const command = process.argv[2]
  if (command === 'reset') await reset().then(() => process.exit(0), (e: unknown) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
  else if (command === 'scenario') await scenario().then(() => process.exit(0), (e: unknown) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
  else if (command === 'api') await api()
  else {
    console.error('Penggunaan: pnpm latihan:reset | pnpm latihan:api')
    process.exit(1)
  }
}
