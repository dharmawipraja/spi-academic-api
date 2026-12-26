import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { and, eq, sql } from 'drizzle-orm'
import ExcelJS from 'exceljs'
import { db } from '../src/db/client.ts'
import { DEFAULT_COURSE_WEIGHTS, courses } from '../src/modules/courses/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { kelasCode } from '../src/modules/cohorts/service.ts'
import { curriculumPackageCourses, curriculumPackages } from '../src/modules/curriculum/schema.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { termStartedSql, terms } from '../src/modules/terms/schema.ts'
import { usualTermDates } from '../src/modules/terms/service.ts'
import { jurusan } from '../src/modules/jurusan/schema.ts'
import { aspectScoreKey, aspectsOf } from '../src/modules/magang/exam-sql.ts'
import type { GraderRole } from '../src/modules/magang/exam-sql.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { partners } from '../src/modules/partners/schema.ts'
import { addStep, firstPeriod } from '../src/modules/students/periods.ts'
import { cohortMemberships, currentPeriods, studentProfiles, students } from '../src/modules/students/schema.ts'
import type { AlumniStatus, Gender, StudentStatus } from '../src/modules/students/schema.ts'
import { hashPassword } from '../src/lib/passwords.ts'
import { witaDate } from '../src/lib/time.ts'
import { userRoles, users } from '../src/modules/auth/schema.ts'
import { hasTugasAkhir } from '../src/types.ts'
import type { AppEnv, IntakeWave, Level, Role } from '../src/types.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

import { checkData } from '../src/db/invariants.ts'
import { ownerDb } from './owner-db.ts'

export { ownerDb }

export async function createUser(opts: { name?: string; email?: string; password?: string; roles?: Role[]; mustChangePassword?: boolean; isActive?: boolean } = {}) {
  const email = opts.email ?? `${randomUUID()}@test.local`
  const password = opts.password ?? 'rahasia-123'
  const u = firstRow(await db
    .insert(users)
    .values({
      name: opts.name ?? 'Test User',
      email,
      passwordHash: await hashPassword(password),
      mustChangePassword: opts.mustChangePassword ?? false,
      isActive: opts.isActive ?? true,
    })
    .returning({ id: users.id }))
  const roles = opts.roles ?? []
  if (roles.length) await db.insert(userRoles).values(roles.map((role) => ({ userId: u.id, role })))
  return { id: u.id, email, password }
}

export function call(
  app: OpenAPIHono<AppEnv>,
  method: string,
  path: string,
  opts: { cookie?: string; json?: unknown; origin?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.origin !== null) headers.Origin = opts.origin ?? 'http://localhost:5173'
  if (opts.cookie) headers.Cookie = opts.cookie
  if (opts.json !== undefined) headers['Content-Type'] = 'application/json'
  return Promise.resolve(app.request(path, { method, headers, body: opts.json === undefined ? undefined : JSON.stringify(opts.json) }))
}

export async function loginAs(app: OpenAPIHono<AppEnv>, user: { email: string; password: string }): Promise<string> {
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: user.email, password: user.password } })
  if (res.status !== 200) throw new Error(`loginAs failed: ${res.status}`)
  return defined(res.headers.get('set-cookie')!.split(';')[0], 'session cookie')
}

export async function cookieFor(app: OpenAPIHono<AppEnv>, role: Role = 'staf_akademik'): Promise<string> {
  return loginAs(app, await createUser({ roles: [role] }))
}

// The first row is the header
/** `percent`: cells as [row, column], counted from 1 with the header as row 1, formatted as Excel's 0%, as when 85% is typed */
export async function sheetFile(rows: ExcelJS.CellValue[][], name = 'data.xlsx', percent: [number, number][] = []): Promise<File> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  rows.forEach((r) => ws.addRow(r))
  for (const [r, c] of percent) ws.getCell(r, c).numFmt = '0%'
  return new File([await wb.xlsx.writeBuffer()], name)
}

export function upload(app: OpenAPIHono<AppEnv>, path: string, opts: { cookie: string; file: File }): Promise<Response> {
  const body = new FormData()
  body.set('file', opts.file)
  return Promise.resolve(app.request(path, { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: opts.cookie }, body }))
}

// First sheet as text, header row included
export async function readXlsx(res: Response): Promise<string[][]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await res.arrayBuffer())
  const out: string[][] = []
  defined(wb.worksheets[0]).eachRow({ includeEmpty: false }, (row) => {
    out.push(Array.from({ length: row.cellCount }, (_, i) => row.getCell(i + 1).text))
  })
  return out
}

export async function jurusanId(code: string): Promise<string> {
  const row = firstRow(await db.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.code, code)))
  return row.id
}

export async function makeCourse(code: string, sks = 3): Promise<{ id: string }> {
  const w = DEFAULT_COURSE_WEIGHTS
  return firstRow(await db
    .insert(courses)
    .values({ code, name: `Mata Kuliah ${code}`, sks, weightKehadiran: w.kehadiran, weightTugas: w.tugas, weightSikap: w.sikap, weightPraktik: w.praktik, weightUjian: w.ujian })
    .returning({ id: courses.id }))
}

// The program each kelas made here was made for, which makeStudent gives a member when the test names none. cohorts has
// no level any more (a kelas mixes programs); a kelas made another way, such as through the API, counts as D3, as its
// level column's default used to give it.
const kelasLevel = new Map<string, Level>()

// `label` is the kelas letter within its group, turned into a system-wide code (FBS2-26A); `code` is used as typed
export async function makeCohort(opts: { jurusan?: string; level?: Level; intakeYear?: number; intakeWave?: IntakeWave; label?: string; code?: string; currentSemester?: number } = {}): Promise<{ id: string }> {
  const g = { jurusanCode: opts.jurusan ?? 'FBS', level: opts.level ?? 'd2', intakeYear: opts.intakeYear ?? 2026, intakeWave: opts.intakeWave ?? 'reguler' } as const
  const row = firstRow(await db
    .insert(cohorts)
    .values({ jurusanId: await jurusanId(g.jurusanCode), intakeYear: g.intakeYear, intakeWave: g.intakeWave, label: opts.code ?? kelasCode({ ...g, letter: opts.label ?? 'A' }), currentSemester: opts.currentSemester ?? 1 })
    .returning({ id: cohorts.id }))
  kelasLevel.set(row.id, g.level)
  return row
}

// The kelas of that jurusan, program and tahun masuk with this letter, made when missing: a student needs one to be added.
// An unknown jurusan gets a made-up id, so the API's own 404 for the jurusan still answers first.
export async function kelasFor(s: { jurusanId: string; level: Level; intakeYear: number; intakeWave?: IntakeWave }, letter = 'A'): Promise<string> {
  const [j] = await db.select({ code: jurusan.code }).from(jurusan).where(eq(jurusan.id, s.jurusanId))
  if (!j) return randomUUID()
  const label = kelasCode({ jurusanCode: j.code, level: s.level, intakeYear: s.intakeYear, intakeWave: s.intakeWave ?? 'reguler', letter })
  const where = and(eq(cohorts.jurusanId, s.jurusanId), eq(cohorts.intakeYear, s.intakeYear), eq(cohorts.intakeWave, s.intakeWave ?? 'reguler'), eq(cohorts.label, label))
  const [found] = await db.select({ id: cohorts.id }).from(cohorts).where(where)
  if (found) return found.id
  const { id } = firstRow(await db.insert(cohorts).values({ jurusanId: s.jurusanId, intakeYear: s.intakeYear, intakeWave: s.intakeWave ?? 'reguler', label, currentSemester: 1 }).returning({ id: cohorts.id }))
  kelasLevel.set(id, s.level)
  return id
}

// A Lanjut program body, with the new program's Angkatan, which the API requires
export async function lanjutBody(o: { level: Level; jurusan?: string; intakeYear?: number }) {
  const intakeYear = o.intakeYear ?? 2027
  return { level: o.level, jurusanId: await jurusanId(o.jurusan ?? 'FBS'), intakeYear, angkatan: intakeYear % 100 }
}

// outstandingBalance is what's left to pay; without a total, the student owes all of it. totalFee null means belum diisi.
const paymentOf = (o: { totalFee?: number | null; outstandingBalance?: number }) => {
  const totalFee = o.totalFee === undefined ? (o.outstandingBalance ?? 0) : o.totalFee
  return { totalFee, paidAmount: totalFee === null ? null : totalFee - (o.outstandingBalance ?? 0) }
}

export async function makePartner(name = 'Hotel A', type: 'hotel' | 'restaurant' = 'hotel'): Promise<{ id: string; name: string }> {
  // Mitra names are unique, so a second call with the same name (a default Hotel A) is the same partner
  const [existing] = await db.select({ id: partners.id, name: partners.name }).from(partners).where(eq(partners.name, name))
  if (existing) return existing
  return firstRow(await db.insert(partners).values({ name, type, startDate: '2026-01-01', endDate: '2027-12-31' }).returning({ id: partners.id, name: partners.name }))
}

// A mahasiswa user with a known password, unless userId is given (then email and password are empty).
// With a cohortId the student joins that kelas and takes its jurusan and intake year, and the program the kelas was made
// for (kelasLevel) unless one is given; without one, jurusan and level are required.
// With userId, the user's student row is reused when it exists (another program of the same person, so its NIM, gender and
// payment stay as they are), and made from these options the first time. Birth place and date are Denpasar, 2005-07-16
// unless given; null makes a student from before they were required.
// A Training student given both ojtPartnerId and supervisorId gets a running magang from statusSince, made as the import
// makes it (fromImport: its Mulai may be unknown, and Urungkan never deletes it); otherwise the two are ignored.
// The entry gets one status period, from statusSince (unknown when left out, as an imported one's may be: such an entry is
// marked as made by the import); a Cuti or
// Keluar one gets a reason.
export async function makeStudent(opts: {
  nim: string; cohortId?: string; jurusan?: string; level?: Level; email?: string; name?: string; status?: StudentStatus; userId?: string
  gender?: Gender; birthPlace?: string | null; birthDate?: string | null; intakeYear?: number; intakeWave?: IntakeWave; outstandingBalance?: number; totalFee?: number | null
  ojtPartnerId?: string; supervisorId?: string
  statusSince?: string; alumniStatus?: AlumniStatus; alumniSince?: string; workplace?: string
}): Promise<{ userId: string; studentId: string; profileId: string; email: string; password: string }> {
  const user = opts.userId ? { id: opts.userId, email: '', password: '' } : await createUser({ name: opts.name, email: opts.email, roles: ['mahasiswa'] })
  // Every student has a No HP and an Angkatan, as the API and the database require
  if (!opts.userId) await db.update(users).set({ phone: '081234567890' }).where(eq(users.id, user.id))
  const [cohort] = opts.cohortId ? await db.select().from(cohorts).where(eq(cohorts.id, opts.cohortId)) : [undefined]
  const [student] = (opts.userId ? await db.select({ id: students.id, nim: students.nim }).from(students).where(eq(students.userId, opts.userId)) : [])
  // One NIM per person: a test that passes another would pass for the wrong reason
  if (student && student.nim !== opts.nim) throw new Error(`makeStudent: user ${opts.userId} already has NIM ${student.nim}, not ${opts.nim}`)
  const studentId = student?.id ?? defined((await db
    .insert(students)
    .values({ userId: user.id, nim: opts.nim, gender: opts.gender ?? 'l', birthPlace: opts.birthPlace === undefined ? 'Denpasar' : opts.birthPlace, birthDate: opts.birthDate === undefined ? '2005-07-16' : opts.birthDate, ...paymentOf(opts) })
    .returning({ id: students.id }))[0]).id
  const profile = firstRow(await db
    .insert(studentProfiles)
    .values({
      studentId,
      jurusanId: cohort?.jurusanId ?? (await jurusanId(opts.jurusan!)),
      // A kelas mixes programs: a level passed in wins over the one the kelas was made with
      level: opts.level ?? (cohort ? kelasLevel.get(cohort.id) ?? 'd3' : undefined)!,
      intakeYear: opts.intakeYear ?? cohort?.intakeYear ?? 2026,
      // A kelas member shares its gelombang (the nightly check's rule)
      intakeWave: opts.intakeWave ?? cohort?.intakeWave ?? 'reguler',
      angkatan: (opts.intakeYear ?? cohort?.intakeYear ?? 2026) % 100,
      // No statusSince is an unknown Sejak, which only an entry the import made may have
      fromImport: opts.statusSince === undefined,
    })
    .returning({ id: studentProfiles.id }))
  const status = opts.status ?? 'in_house'
  // Lulus ends the kelas membership (students/classes.ts followStatus): a Lulus entry made here was in the kelas, and left it
  if (opts.cohortId) await db.insert(cohortMemberships).values({ studentProfileId: profile.id, cohortId: opts.cohortId, ...(status === 'lulus' && { endedAt: new Date() }) })
  const magangId = status === 'training' && opts.ojtPartnerId && opts.supervisorId
    ? await insertMagang(db, { profileId: profile.id, supervisorId: opts.supervisorId, partnerId: opts.ojtPartnerId, startedOn: opts.statusSince ?? null, fromImport: true })
    : null
  await firstPeriod(db, profile.id, studentId, { status, startedOn: opts.statusSince ?? null, reason: status === 'cuti' || status === 'keluar' ? 'Alasan awal' : null, magangId })
  // After the period: a Status alumni needs a Lulus one (a trigger). It always has a day, and Landbase and Onboard a workplace.
  if (opts.alumniStatus) {
    await db.update(studentProfiles).set({
      alumniStatus: opts.alumniStatus,
      alumniSince: opts.alumniSince ?? '2026-01-01',
      workplace: opts.workplace ?? (opts.alumniStatus === 'landbase' || opts.alumniStatus === 'on_board' ? 'Hotel A' : undefined),
    }).where(eq(studentProfiles.id, profile.id))
  }
  return { userId: user.id, studentId, profileId: profile.id, email: user.email, password: user.password }
}

/**
 * The running term switched off without closing, as Nonaktifkan semester (removed 2026-11-29) left it. Only data from before
 * that, or a rollback to v1.2.1, can hold it: classes exist with no active term, nothing moves, and Mulai catches up.
 */
export const switchOffTerm = (termId: string) => db.update(terms).set({ isActive: false }).where(eq(terms.id, termId))

export async function makeTerm(opts: { academicYear?: number; kind?: 'ganjil' | 'genap'; isActive?: boolean; closed?: boolean } = {}): Promise<{ id: string }> {
  const academicYear = opts.academicYear ?? 2027
  const kind = opts.kind ?? 'ganjil'
  // An active or closed term has started (Mulai semester), as the migration that added started_at marks them
  const startedAt = opts.isActive || opts.closed ? new Date() : null
  return firstRow(await db.insert(terms).values({ academicYear, kind, isActive: opts.isActive ?? false, ...usualTermDates(academicYear, kind), closedAt: opts.closed ? new Date() : null, startedAt }).returning({ id: terms.id }))
}

// The term runs from 60 days ago to 60 days ahead by the database's clock. For a test on what happens while a semester
// runs: on the usual days of its year it would pass in those months only.
export const runsToday = (termId: string) => ownerDb.execute(sql`update terms set starts_on = (now() at time zone 'Asia/Makassar')::date - 60,
  ends_on = (now() at time zone 'Asia/Makassar')::date + 60 where id = ${termId}`)

export async function makePackage(opts: { jurusan?: string; level?: Level; semester: number; courseIds: string[] }): Promise<{ id: string }> {
  const row = firstRow(await db.insert(curriculumPackages).values({ jurusanId: await jurusanId(opts.jurusan ?? 'FBS'), level: opts.level ?? 'd2', semester: opts.semester }).returning({ id: curriculumPackages.id }))
  if (opts.courseIds.length) await db.insert(curriculumPackageCourses).values(opts.courseIds.map((courseId) => ({ packageId: row.id, courseId })))
  return row
}

export const makeDosen = (opts: { name?: string; isActive?: boolean } = {}): ReturnType<typeof createUser> => createUser({ ...opts, roles: ['dosen'] })

// A program entry's row with its current status, Sejak and reason, as they were stored on it before the status history
export async function profileOf(id: string) {
  const [row] = await db.select({ p: studentProfiles, status: currentPeriods.status, statusSince: currentPeriods.since, statusReason: currentPeriods.reason })
    .from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).where(eq(studentProfiles.id, id))
  return row && { ...row.p, status: row.status, statusSince: row.statusSince, statusReason: row.statusReason }
}

// Puts an entry into a status the way a test's setup used to write it on the entry: a step from today. Training starts a
// magang at a new place under a new dosen, as every Training has one.
export async function setStatus(profileId: string, status: StudentStatus, reason?: string) {
  const magang = status === 'training' ? { supervisorId: (await makeDosen()).id, partnerId: (await makePartner(`Hotel ${randomUUID().slice(0, 8)}`)).id } : undefined
  return db.transaction((tx) => addStep(tx, profileId, { status, startedOn: witaDate(new Date()), reason: reason ?? (status === 'cuti' || status === 'keluar' ? 'Alasan awal' : null), magang }))
}

/** Every aspect of the role at `v`, as PATCH /api/magang/nilai takes them: the pembimbing's three, a penguji's five */
export const aspects = (role: GraderRole, v: number | null): Record<string, number | null> => Object.fromEntries(aspectsOf(role).map((a) => [a, v]))
/** The same as exam_grades score columns, for a write straight to the database */
export const aspectColumns = (role: GraderRole, v: string | null): Record<string, string | null> => Object.fromEntries(aspectsOf(role).map((a) => [aspectScoreKey(a), v]))

/**
 * Every grader of the exam scored `score` on each aspect of their role through PATCH /api/magang/nilai: two new dosen as
 * penguji 1 and 2 (never the magang's dosen pembimbing), and for the tugas akhir a new dosen as its pembimbing too. Answers
 * the first refusal, else the last answer.
 */
export async function gradeExam(app: OpenAPIHono<AppEnv>, profileId: string, exam: 'ujian_laporan' | 'tugas_akhir', score = 80): Promise<Response> {
  const cookie = await cookieFor(app)
  let res!: Response
  for (const role of ['pembimbing', 'penguji_1', 'penguji_2'] as const) {
    // The ujian laporan pembimbing is the magang's dosen pembimbing: nothing to pick
    const dosenId = exam === 'ujian_laporan' && role === 'pembimbing' ? undefined : (await makeDosen({ name: `Dosen ${role.replace('_', ' ')}` })).id
    res = await call(app, 'PATCH', '/api/magang/nilai', { cookie, json: { studentProfileId: profileId, exam, role, ...(dosenId && { dosenId }), scores: aspects(role, score) } })
    if (res.status !== 200) return res
  }
  return res
}

/**
 * After the laporan is in: the nilai ujian laporan magang passed (three dosen, every aspect `scores.ujianLaporan`, 80 by
 * default), for D3 the tugas akhir uploaded and its three dosen passed the same way (`scores.tugasAkhir`), then Luluskan, the
 * one way to Lulus since 2026-11-28. Biaya kuliah must be lunas; the call fails the test when the student isn't made Lulus.
 */
export async function graduateWithNilai(app: OpenAPIHono<AppEnv>, profileId: string, scores: { ujianLaporan?: number; tugasAkhir?: number } = {}): Promise<void> {
  const cookie = await cookieFor(app)
  const nilai = await gradeExam(app, profileId, 'ujian_laporan', scores.ujianLaporan)
  if (nilai.status !== 200) throw new Error(`Simpan nilai ujian laporan magang: ${nilai.status} ${await nilai.text()}`)
  if (hasTugasAkhir(defined(await profileOf(profileId)).level)) {
    // D3: Unggah tugas akhir, then its three dosen
    const body = new FormData()
    body.set('studentProfileId', profileId)
    body.set('file', new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])], 'tugas-akhir.pdf'))
    const ta = await app.request('/api/magang/tugas-akhir', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body })
    if (ta.status !== 200) throw new Error(`Unggah tugas akhir: ${ta.status} ${await ta.text()}`)
    const taNilai = await gradeExam(app, profileId, 'tugas_akhir', scores.tugasAkhir)
    if (taNilai.status !== 200) throw new Error(`Simpan nilai tugas akhir: ${taNilai.status} ${await taNilai.text()}`)
  }
  const res = await call(app, 'POST', '/api/magang/luluskan', { cookie, json: { target: { ids: [profileId] } } })
  const body = await res.json()
  if (res.status !== 200 || body.changed !== 1) throw new Error(`Luluskan: ${res.status} ${JSON.stringify(body)}`)
}

/**
 * A class row on the entry: `courseId` in a class of `cohortId` (a kelas of its own, made here, when left out), in `termId` (best a closed past term,
 * so no rule on the term under way applies), scored `score` on every component (null: nothing entered yet) and left for
 * `left` when given
 */
export async function tookCourse(profileId: string, o: { courseId: string; termId: string; score: number | null; left?: 'status' | 'moved' | 'removed' | 'cancelled'; cohortId?: string; semester?: number }): Promise<{ enrollmentId: string; offeringId: string }> {
  const cohortId = o.cohortId ?? (await makeCohort({ code: `K${randomUUID().slice(0, 8).toUpperCase()}` })).id
  const offering = firstRow(await db.insert(classOfferings).values({ termId: o.termId, cohortId, courseId: o.courseId, semester: o.semester ?? 1 }).returning({ id: classOfferings.id }))
  const s = o.score === null ? null : String(o.score)
  const row = firstRow(await db.insert(enrollments).values({
    studentProfileId: profileId, offeringId: offering.id, scoreKehadiran: s, scoreTugas: s, scoreSikap: s, scorePraktik: s, scoreUjian: s,
    ...(o.left && { leftAt: new Date(), leftReason: o.left }),
  }).returning({ id: enrollments.id }))
  return { enrollmentId: row.id, offeringId: offering.id }
}

// Every class row of the entry and of its earlier entries in a started semester (only those take nilai) scored 80 on every
// component: a passed final in each mata kuliah, as Luluskan needs
export async function passCourses(profileId: string): Promise<void> {
  await db.execute(sql`with recursive chain(id) as (
    select ${profileId}::uuid union all select p.previous_profile_id from student_profiles p join chain on p.id = chain.id where p.previous_profile_id is not null)
    update enrollments set score_kehadiran = 80, score_tugas = 80, score_sikap = 80, score_praktik = 80, score_ujian = 80 where student_profile_id in (select id from chain)
    and term_id in (select ${terms.id} from ${terms} where ${termStartedSql})`)
}

/**
 * What the Mahasiswa and Magang pages show for a query: the list's page, with the filter counts and the Lunas totals
 * that they load separately (GET /api/students/facets). `qs` is the query string, with or without its '?'.
 */
export async function studentView(app: OpenAPIHono<AppEnv>, qs: string, cookie: string) {
  const query = !qs || qs.startsWith('?') ? qs : `?${qs}`
  const [page, counts] = await Promise.all([call(app, 'GET', `/api/students${query}`, { cookie }), call(app, 'GET', `/api/students/facets${query}`, { cookie })])
  expect([page.status, counts.status]).toEqual([200, 200])
  return { ...(await page.json()), ...(await counts.json()) }
}

// A response's status and error code, to check a refusal in one line
export const statusAndCode = async (res: Response) => [res.status, (await res.json()).error?.code]

// The rules of src/db/invariants.ts the database breaks now, by name: [] while every rule holds
export const brokenRules = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)
