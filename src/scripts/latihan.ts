// The practice ("latihan") copy of the system, for usability sessions with staff on this laptop. Its own database,
// academic_latihan; Gmail and Sentry off; laporan and MoU uploads go to the real Drive account but into practice
// folders, so practice files never mix with real ones (the owner's choice, 2026-11-14).
//   pnpm latihan:reset   (re)create the database with the same starting data, before each participant
//   pnpm latihan:api     the API on :3100 (with a fake kasir on :3199), for the web's `pnpm dev:latihan` on :5174
// Participants sign in as peserta1@latihan.local, peserta2@… and peserta3@… with LATIHAN_PASSWORD below.
import { spawn } from 'node:child_process'
import { sql } from 'drizzle-orm'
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
import { insertMagang, syncMirror } from '../modules/magang/service.ts'
import type { Role } from '../types.ts'

export const LATIHAN_PASSWORD = 'Latihan-SPI-2026'
// Made up, for the fake kasir the practice API talks to (port 3199)
const KASIR_PORT = 3199
const KASIR_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const NAME = 'academic_latihan'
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
    const [{ name }] = await client`select current_database() as name`
    assertPracticeDatabase(String(name))
    await migrate(db, { migrationsFolder: './drizzle' })
    await setupAppRole(db, u.app)
    const tables = await client`select tablename from pg_tables where schemaname = 'public'`
    await client.unsafe(`truncate ${tables.map((t) => `"public"."${t.tablename}"`).join(', ')} restart identity cascade`)
    await seedReferenceData(db)
    await seedScenario(db)
    await selfCheck(db)
    console.log(`Latihan siap. Masuk sebagai peserta1@latihan.local (atau peserta2, peserta3) dengan kata sandi di src/scripts/latihan.ts.`)
  } finally {
    await client.end()
  }
}

type Db = ReturnType<typeof drizzle<typeof schema>>

// The starting situation every task in the session kit needs (docs/usability/kit.md)
async function seedScenario(db: Db) {
  const { users, userRoles, students, studentProfiles, cohortMemberships, cohorts, partners, terms, courses, curriculumPackages, curriculumPackageCourses, classOfferings, enrollments, graduationRounds, graduationCandidates, graduationResults, jurusan } = schema
  const staffHash = await hashPassword(LATIHAN_PASSWORD)
  const account = async (name: string, email: string, roles: Role[]) => {
    const [u] = await db.insert(users).values({ name, email, passwordHash: staffHash, mustChangePassword: false }).returning({ id: users.id })
    await db.insert(userRoles).values(roles.map((role) => ({ userId: u.id, role })))
    return u.id
  }
  for (const n of [1, 2, 3]) await account(`Peserta ${n}`, `peserta${n}@latihan.local`, ['staf_akademik'])
  await account('Fasilitator', 'fasilitator@latihan.local', ['staf_akademik', 'admin_sistem'])
  const dosen = [await account('Ibu Made Sari', 'dosen1@latihan.local', ['dosen']), await account('Bapak Ketut Arya', 'dosen2@latihan.local', ['dosen']), await account('Ibu Ni Luh Dewi', 'dosen3@latihan.local', ['dosen'])]

  const mitra = await db.insert(partners).values([
    { name: 'Hotel Segara Nusa Dua', type: 'hotel', startDate: '2025-01-01', endDate: '2027-12-31' },
    { name: 'Ubud Wana Resort', type: 'hotel', startDate: '2025-07-01', endDate: '2027-06-30' },
    { name: 'Warung Rempah Seminyak', type: 'restaurant', startDate: '2025-03-01', endDate: '2027-02-28' },
    { name: 'Jimbaran Seafood Terrace', type: 'restaurant', startDate: '2026-06-01', endDate: '2028-05-31' },
  ]).returning({ id: partners.id })

  await db.insert(terms).values({ academicYear: 2025, kind: 'genap' })
  const [term] = await db.insert(terms).values({ academicYear: 2026, kind: 'ganjil', isActive: true }).returning({ id: terms.id })
  const j = Object.fromEntries((await db.select({ id: jurusan.id, code: jurusan.code }).from(jurusan)).map((r) => [r.code, r.id]))
  const mk = await db.insert(courses).values([
    { code: 'MK101', name: 'Pengantar Hospitality', sks: 2 },
    { code: 'MK102', name: 'Bahasa Inggris Hotel', sks: 2 },
    { code: 'MK103', name: 'Dasar Food & Beverage', sks: 3 },
  ].map((c) => ({ ...c, weightKehadiran: DEFAULT_COURSE_WEIGHTS.kehadiran, weightTugas: DEFAULT_COURSE_WEIGHTS.tugas, weightPraktik: DEFAULT_COURSE_WEIGHTS.praktik, weightUjian: DEFAULT_COURSE_WEIGHTS.ujian }))).returning({ id: courses.id })
  for (const code of ['FBS', 'FBP', 'HK']) {
    const [pkg] = await db.insert(curriculumPackages).values({ jurusanId: j[code], level: 'd1', semester: 1 }).returning({ id: curriculumPackages.id })
    await db.insert(curriculumPackageCourses).values(mk.map((c) => ({ packageId: pkg.id, courseId: c.id })))
  }
  const kelas = Object.fromEntries(await Promise.all(([['FBS', 'A'], ['FBS', 'B'], ['FBP', 'A'], ['HK', 'A']] as const).map(async ([code, label]) =>
    [`${code}${label}`, (await db.insert(cohorts).values({ jurusanId: j[code], level: 'd1', intakeYear: 2026, label, currentSemester: 1 }).returning({ id: cohorts.id }))[0].id])))

  // Every student sits in a kelas: those of other years in kelas A of their year, which has no classes this semester.
  // Tugas 12 needs a D2 kelas for Gede's Lanjut program.
  const lama = new Map<string, string>()
  const kelasLama = async (code: string, year: number, level: 'd1' | 'd2' = 'd1') => {
    const key = `${code} ${level} ${year}`
    if (!lama.has(key)) lama.set(key, (await db.insert(cohorts).values({ jurusanId: j[code], level, intakeYear: year, label: 'A', currentSemester: year === 2026 ? 1 : 2 }).returning({ id: cohorts.id }))[0].id)
    return lama.get(key)!
  }
  await kelasLama('FBS', 2026, 'd2')
  let phones = 0

  type S = { nim: string; name: string; gender: 'l' | 'p'; code: string; year: number; kelas?: string; status?: 'in_house' | 'training' | 'cuti' | 'lulus'; reason?: string; paid?: number; place?: number; since?: string; alumniSince?: string; ended?: boolean; movedTo?: { place: number; on: string } }
  const student = async (s: S) => {
    // Made-up numbers, one per student
    const [u] = await db.insert(users).values({ name: s.name, email: null, phone: `0812000${String(++phones).padStart(5, '0')}`, passwordHash: UNUSABLE_PASSWORD_HASH }).returning({ id: users.id })
    const [st] = await db.insert(students).values({ userId: u.id, nim: s.nim, gender: s.gender, totalFee: 20_000_000, paidAmount: s.paid ?? 20_000_000 }).returning({ id: students.id })
    const [p] = await db.insert(studentProfiles).values({
      studentId: st.id, jurusanId: j[s.code], level: 'd1', intakeYear: s.year, angkatan: s.year - 2000,
      status: s.status ?? 'in_house', statusReason: s.reason ?? null, statusSince: s.since ?? null,
      // Set here, not by a later update: a changed row with no audit row would break a rule
      ...(s.alumniSince ? { alumniStatus: 'alumni' as const, alumniSince: s.alumniSince } : {}),
    }).returning({ id: studentProfiles.id })
    await db.insert(cohortMemberships).values({ studentProfileId: p.id, cohortId: s.kelas ? kelas[s.kelas] : await kelasLama(s.code, s.year) })
    // A Training student is out on a magang since their Sejak; a graduate's magang ended as Selesai on their Lulus day
    // An In house student back from the hotel (ended) is in Menunggu laporan; their Sejak is the day it ended
    if (s.place !== undefined) {
      const done = s.status === 'lulus' || s.ended
      const magangId = await insertMagang(db, { profileId: p.id, supervisorId: dosen[s.place % dosen.length], partnerId: mitra[s.place].id, startedOn: done ? null : s.since ?? null, ...(done && { endedOn: s.since!, endedAs: 'selesai' as const }) })
      // Moved once: a second place from that day
      if (s.movedTo) {
        await db.insert(schema.magangPlaces).values({ magangId, partnerId: mitra[s.movedTo.place].id, since: s.movedTo.on })
        await syncMirror(db, [p.id])
      }
    }
    return p.id
  }

  // In house, this year's intake, in kelas: start magang, Cuti or Keluar, kelas moves
  const inHouse = [
    ['26FBS1001', 'Ayu Lestari', 'p', 'FBSA'], ['26FBS1002', 'I Made Wirawan', 'l', 'FBSA'], ['26FBS1003', 'Ni Luh Putu Sari', 'p', 'FBSA'],
    ['26FBS1004', 'Komang Adi Saputra', 'l', 'FBSA'], ['26FBS1005', 'Kadek Dewi Anggreni', 'p', 'FBSA'], ['26FBS1006', 'Gede Surya Pratama', 'l', 'FBSA'],
    ['26FBS1007', 'Putu Rina Wulandari', 'p', 'FBSB'], ['26FBS1008', 'Wayan Agus Setiawan', 'l', 'FBSB'],
    ['26FBP1001', 'Desak Made Purnami', 'p', 'FBPA'], ['26FBP1002', 'Ketut Bayu Mahendra', 'l', 'FBPA'],
    ['26HK1001', 'Siti Nurhaliza', 'p', 'HKA'], ['26HK1002', 'Andi Pratama', 'l', 'HKA'], ['26HK1003', 'Dewi Kartika', 'p', 'HKA'],
  ] as const
  const inHouseIds: [string, string][] = []
  for (const [nim, name, gender, k] of inHouse) inHouseIds.push([await student({ nim, name, gender, code: nim.slice(2, -4), year: 2026, kelas: k, paid: nim.endsWith('5') ? 12_000_000 : 20_000_000 }), k])
  await student({ nim: '26HK1004', name: 'Bagus Wicaksono', gender: 'l', code: 'HK', year: 2026, kelas: 'HKA', status: 'cuti', reason: 'Sakit, istirahat satu semester', since: '2026-10-01' })

  // Their classes this semester, so a kelas move has classes to move
  for (const k of Object.keys(kelas)) {
    const made = await db.insert(classOfferings).values(mk.map((c) => ({ termId: term.id, cohortId: kelas[k], courseId: c.id, semester: 1 }))).returning({ id: classOfferings.id })
    const members = inHouseIds.filter(([, kk]) => kk === k).map(([id]) => id)
    if (members.length) await db.insert(enrollments).values(members.flatMap((studentProfileId) => made.map((o) => ({ studentProfileId, offeringId: o.id }))))
  }

  // Training, last year's intake: the laporan akhir (one still owes biaya kuliah)
  await student({ nim: '25FBS1001', name: 'Rizky Ramadhan', gender: 'l', code: 'FBS', year: 2025, status: 'training', place: 0, since: '2026-08-01' })
  await student({ nim: '25FBS1002', name: 'Intan Ayu Lestari', gender: 'p', code: 'FBS', year: 2025, status: 'training', place: 1, since: '2026-08-01' })
  await student({ nim: '25HK1001', name: 'Fajar Nugroho', gender: 'l', code: 'HK', year: 2025, status: 'training', place: 2, since: '2026-08-01' })
  await student({ nim: '25HK1002', name: 'Maria Fransiska', gender: 'p', code: 'HK', year: 2025, status: 'training', place: 3, paid: 15_000_000, since: '2026-08-01' })

  // Training that has moved once, and two In house students back from the hotel (Menunggu laporan; one still owes biaya kuliah)
  await student({ nim: '25FBS1003', name: 'Laksmi Pertiwi', gender: 'p', code: 'FBS', year: 2025, status: 'training', place: 0, since: '2026-08-01', movedTo: { place: 1, on: '2026-09-15' } })
  await student({ nim: '25FBS1004', name: 'Oka Mahardika', gender: 'l', code: 'FBS', year: 2025, place: 2, since: '2026-11-03', ended: true })
  await student({ nim: '25HK1003', name: 'Tari Handayani', gender: 'p', code: 'HK', year: 2025, place: 3, paid: 15_000_000, since: '2026-11-10', ended: true })

  // A gelombang whose ceremony has passed: settle everyone, then close it
  const [round] = await db.insert(graduationRounds).values({ name: 'Gelombang Latihan 2026', paymentDeadline: '2026-11-05', paymentInstructions: 'Transfer Rp 1.500.000 ke rekening BCA SPI', ceremonyAt: new Date('2026-11-12T02:00:00Z'), location: 'Aula SPI' }).returning({ id: graduationRounds.id })
  const graduate = async (s: S, wisuda: { fee?: boolean; status?: 'calon' | 'wisuda' | 'sudah_diwisuda'; roundId: string; alumni?: boolean }) => {
    const id = await student({ ...s, status: 'lulus', place: 0, since: s.since ?? '2026-10-20', alumniSince: wisuda.alumni ? '2025-12-11' : undefined })
    // A made-up Drive file: "Buka di Drive" won't open for these seeded graduates. The laporan ended their magang, as an
    // upload does, so Batalkan lulus takes them back to Training.
    await db.insert(graduationCandidates).values({ studentProfileId: id, magangEndedId: sql`(select id from magang where student_profile_id = ${id})`, laporanDriveId: `latihan-${s.nim}`, laporanName: `${s.nim} - ${s.name} - D1 ${s.code} - Laporan akhir.pdf`, laporanUploadedAt: new Date(`${s.since ?? '2026-10-20'}T02:00:00Z`), roundId: wisuda.roundId, status: wisuda.status ?? 'calon', feePaidAt: wisuda.fee || wisuda.status ? new Date('2026-11-01T02:00:00Z') : null })
    if (wisuda.alumni) await db.insert(graduationResults).values({ roundId: wisuda.roundId, studentProfileId: id, outcome: 'sudah_diwisuda' })
  }
  await graduate({ nim: '25FBP1001', name: 'Yoga Pradana', gender: 'l', code: 'FBP', year: 2025 }, { roundId: round.id })
  await graduate({ nim: '25FBP1002', name: 'Nanda Permata', gender: 'p', code: 'FBP', year: 2025 }, { roundId: round.id })
  await graduate({ nim: '25FBP1003', name: 'Agung Prasetya', gender: 'l', code: 'FBP', year: 2025 }, { roundId: round.id, fee: true })
  await graduate({ nim: '25FBP1004', name: 'Citra Maharani', gender: 'p', code: 'FBP', year: 2025 }, { roundId: round.id, fee: true })
  await graduate({ nim: '25FBP1005', name: 'Dimas Saputra', gender: 'l', code: 'FBP', year: 2025 }, { roundId: round.id, status: 'wisuda' })

  // Last year's graduates, already Alumni: one gets a job on land
  const [old] = await db.insert(graduationRounds).values({ name: 'Gelombang 2025', paymentDeadline: '2025-11-05', paymentInstructions: 'Transfer ke rekening BCA SPI', ceremonyAt: new Date('2025-12-10T02:00:00Z'), location: 'Aula SPI', closedAt: new Date('2025-12-11T02:00:00Z') }).returning({ id: graduationRounds.id })
  await graduate({ nim: '24FBS1001', name: 'Sari Wulandari', gender: 'p', code: 'FBS', year: 2024, since: '2025-10-15' }, { roundId: old.id, status: 'sudah_diwisuda', alumni: true })
  await graduate({ nim: '24HK1001', name: 'Bayu Nugraha', gender: 'l', code: 'HK', year: 2024, since: '2025-10-15' }, { roundId: old.id, status: 'sudah_diwisuda', alumni: true })
}

// Every rule holds, and every task finds what it needs; a reset that can't promise both stops here
async function selfCheck(db: Db) {
  const broken = (await checkData(db)).filter((r) => r.status === 'broken')
  if (broken.length) throw new Error(`Latihan data breaks: ${broken.map((r) => r.name).join('; ')}`)
  const count = async (q: ReturnType<typeof sql>) => Number(([...(await db.execute(q))][0] as { n: unknown }).n)
  const needs: [string, ReturnType<typeof sql>, number][] = [
    ['In house in a kelas, no placement (mulai magang, Cuti/Keluar, pindah kelas)', sql`select count(*) as n from student_profiles p join cohort_memberships m on m.student_profile_id = p.id and m.ended_at is null where p.study_status = 'in_house' and p.ojt_partner_id is null`, 8],
    ['Training, biaya kuliah lunas (unggah laporan)', sql`select count(*) as n from student_profiles p join students s on s.id = p.student_id where p.study_status = 'training' and s.paid_amount = s.total_fee`, 2],
    ['Training, belum lunas', sql`select count(*) as n from student_profiles p join students s on s.id = p.student_id where p.study_status = 'training' and s.paid_amount < s.total_fee`, 1],
    ['Bisa wisuda, biaya wisuda belum dibayar, in the open gelombang', sql`select count(*) as n from graduation_candidates c join graduation_rounds r on r.id = c.round_id where r.closed_at is null and c.status = 'calon' and c.fee_paid_at is null`, 2],
    ['Bisa wisuda, biaya wisuda sudah dibayar', sql`select count(*) as n from graduation_candidates c join graduation_rounds r on r.id = c.round_id where r.closed_at is null and c.status = 'calon' and c.fee_paid_at is not null`, 2],
    ['Open gelombang whose ceremony has passed (Tutup gelombang)', sql`select count(*) as n from graduation_rounds where closed_at is null and ceremony_at < now()`, 1],
    ['Alumni from a closed gelombang (Landbase)', sql`select count(*) as n from student_profiles where alumni_status = 'alumni'`, 2],
    ['Belum magang (In house, no magang or an old one that was not Selesai)', sql`select count(*) as n from student_profiles p where p.study_status = 'in_house' and coalesce((select m.ended_as::text from magang m where m.student_profile_id = p.id order by m.created_at desc limit 1), '') <> 'selesai'`, 8],
    ['Sedang magang (Training)', sql`select count(*) as n from student_profiles p where p.study_status = 'training'`, 5],
    ['Menunggu laporan (In house, magang Selesai)', sql`select count(*) as n from student_profiles p where p.study_status = 'in_house' and (select m.ended_as::text from magang m where m.student_profile_id = p.id order by m.created_at desc limit 1) = 'selesai'`, 2],
    ['Training who has moved once (Pindah tempat done, Batalkan pindah)', sql`select count(*) as n from magang m where m.ended_as is null and (select count(*) from magang_places pl where pl.magang_id = m.id) = 2`, 1],
    ['Training with a known Mulai', sql`select count(*) as n from magang m where m.ended_as is null and m.started_on is not null`, 4],
    ['Mitra and dosen to pick', sql`select least((select count(*) from partners), (select count(*) from user_roles where role = 'dosen')) as n`, 3],
    ['An active semester with classes (pindah kelas moves classes)', sql`select count(*) as n from class_offerings o join terms t on t.id = o.term_id where t.is_active`, 12],
  ]
  for (const [task, q, min] of needs) {
    const n = await count(q)
    if (n < min) throw new Error(`Latihan task without its data: ${task} (${n} < ${min})`)
    console.log(`ok  ${task}: ${n}`)
  }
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
  else if (command === 'api') await api()
  else {
    console.error('Penggunaan: pnpm latihan:reset | pnpm latihan:api')
    process.exit(1)
  }
}
