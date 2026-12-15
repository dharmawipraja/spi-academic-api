// The API for academic-web's end-to-end test (SAK-12, `pnpm test:e2e` in academic-web), run as
//   node --env-file=.env test/e2e-server.ts
// It points both database URLs at a throwaway academic_e2e (the .env's server, users and passwords), drops and makes that
// database, migrates it, seeds what the test starts from with test accounts of its own, writes those accounts to
// E2E_ACCOUNTS (mode 600), then serves the API on PORT. Google, Gmail and Sentry are switched off. `down` drops the database.
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'

const DB = 'academic_e2e'
const toE2e = (url: string) => {
  const u = new URL(url)
  u.pathname = `/${DB}`
  return u.toString()
}
const ownerUrl = toE2e(process.env.DATABASE_OWNER_URL!)
const appUrl = toE2e(process.env.DATABASE_URL!)
const maintenanceUrl = (() => {
  const u = new URL(ownerUrl)
  u.pathname = '/postgres'
  return u.toString()
})()

async function dropDatabase() {
  const sql = postgres(maintenanceUrl, { onnotice: () => {}, max: 1 })
  try {
    await sql`drop database if exists ${sql(DB)} with (force)`
  } finally {
    await sql.end()
  }
}

if (process.argv[2] === 'down') {
  await dropDatabase()
  console.log(`${DB} dropped`)
  process.exit(0)
}

// Before anything imports src/db/client.ts or src/env.ts, which read these
// Uploads go to a folder of their own, never the dev one in .env
Object.assign(process.env, { DATABASE_URL: appUrl, DATABASE_OWNER_URL: ownerUrl, UPLOAD_DIR: join(tmpdir(), 'academic-e2e-uploads') })
for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_DRIVE_FOLDER', 'GMAIL_REFRESH_TOKEN', 'SENTRY_DSN', 'KASIR_URL', 'KASIR_API_KEY'])
  delete process.env[key]

await dropDatabase()
{
  const sql = postgres(maintenanceUrl, { onnotice: () => {}, max: 1 })
  await sql`create database ${sql(DB)}`
  await sql.end()
  const owner = postgres(ownerUrl, { onnotice: () => {}, max: 1 })
  const ownerDb = drizzle(owner)
  await migrate(ownerDb, { migrationsFolder: './drizzle' })
  const { setupAppRole } = await import('../src/db/roles.ts')
  await setupAppRole(ownerDb, appUrl)
  await owner.end()
}

// The semester running today (WITA): ganjil from August to January, genap from February to July
const { witaDate } = await import('../src/lib/time.ts')
const { defined } = await import('../src/lib/test-support.ts')
const today = witaDate(new Date())
const dateParts = today.split('-').map(Number)
const year = defined(dateParts[0], 'year')
const month = defined(dateParts[1], 'month')
const kind = month >= 8 || month === 1 ? 'ganjil' : 'genap'
const academicYear = month >= 8 ? year : year - 1

const { eq } = await import('drizzle-orm')
const { db } = await import('../src/db/client.ts')
const { seedReferenceData } = await import('../src/db/seed.ts')
mkdirSync(process.env.UPLOAD_DIR!, { recursive: true })
// The jurusan and the rest every fresh database starts with, as the tests and seed:demo have them
await seedReferenceData(db)
const { hashPassword } = await import('../src/lib/passwords.ts')
const { users } = await import('../src/modules/auth/schema.ts')
const { rooms } = await import('../src/modules/rooms/schema.ts')
const { kelasCode } = await import('../src/modules/cohorts/service.ts')
const { createUser, makeCohort, makeCourse, makePackage, makeStudent } = await import('./helpers.ts')

const password = () => randomBytes(12).toString('base64url')
const account = async (name: string, email: string, roles: ('staf_akademik' | 'dosen')[]) => {
  const pw = password()
  await createUser({ name, email, password: pw, roles })
  return { email, password: pw, name }
}
const staf = await account('E2E Staf Akademik', 'staf@e2e.test', ['staf_akademik'])
const dosen = await account('E2E Dosen', 'dosen@e2e.test', ['dosen'])
// A kelas in its first semester, with a mata kuliah in its kurikulum and one student
const course = await makeCourse('E2E101', 2)
const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: academicYear, intakeWave: 'reguler', label: 'A', currentSemester: 1 })
await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [course.id] })
const s = await makeStudent({ nim: `${String(academicYear % 100).padStart(2, '0')}FBS9901`, cohortId: kelas.id, name: 'E2E Mahasiswa', email: 'mahasiswa@e2e.test', statusSince: `${academicYear}-08-01` })
const studentPassword = password()
await db.update(users).set({ passwordHash: await hashPassword(studentPassword) }).where(eq(users.id, s.userId))
await db.insert(rooms).values({ name: 'Ruang E2E' })

writeFileSync(process.env.E2E_ACCOUNTS!, JSON.stringify({
  staf, dosen, mahasiswa: { email: s.email, password: studentPassword, name: 'E2E Mahasiswa' },
  term: { academicYear, kind }, today, course: { code: 'E2E101', name: 'Mata Kuliah E2E101' },
  kelas: kelasCode({ jurusanCode: 'FBS', level: 'd1', intakeYear: academicYear, intakeWave: 'reguler', letter: 'A' }),
}), { mode: 0o600 })

await import('../src/index.ts')
