import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq, gte, isNull, lte } from 'drizzle-orm'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { formatTanggal } from '../src/lib/time.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { createTerm, usualTermDates } from '../src/modules/terms/service.ts'
import { classMeetings, offeringSlots } from '../src/modules/offerings/schema.ts'
import { generateClasses, planClasses } from '../src/modules/offerings/generation.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { graduationRounds } from '../src/modules/graduation/schema.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { KIT, LEAVE_DAYS, daysBefore, fillKit, kitWords, writeKit } from '../src/scripts/latihan-calendar.ts'
import { assertPracticeDatabase, seedScenario, selfCheck } from '../src/scripts/latihan.ts'
import { call, cookieFor, ownerDb, upload } from './helpers.ts'

afterEach(() => { vi.useRealTimers() })

// The practice copy empties its database on every reset, so the reset must never reach another one
test('the practice reset only ever empties a *_latihan database', () => {
  expect(() => assertPracticeDatabase('academic_dev')).toThrow('Only a *_latihan database is reset, not academic_dev')
  expect(() => assertPracticeDatabase('academic_latihan_old')).toThrow()
  expect(() => assertPracticeDatabase('academic_latihan')).not.toThrow()
})

// The first and the last day of each kind of semester. Days gone by, as the database's own clock can't be moved and the
// data check refuses a status that begins after it.
test.each([
  ['2025-08-01', { academicYear: 2025, kind: 'ganjil' }, { academicYear: 2025, kind: 'genap' }],
  ['2026-01-31', { academicYear: 2025, kind: 'ganjil' }, { academicYear: 2025, kind: 'genap' }],
  ['2026-02-01', { academicYear: 2025, kind: 'genap' }, { academicYear: 2026, kind: 'ganjil' }],
  ['2026-07-31', { academicYear: 2025, kind: 'genap' }, { academicYear: 2026, kind: 'ganjil' }],
] as const)('a practice copy reset on %s runs in that day\'s semester, with what every task needs', { timeout: 60_000 }, async (today, running, next) => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T10:00:00+08:00`) })
  await seedScenario(ownerDb)
  // Stops at a data rule broken or a task without its data
  await selfCheck(ownerDb)

  const [active] = await ownerDb.select().from(terms).where(eq(terms.isActive, true))
  expect(active).toMatchObject(running)
  expect(active!.startsOn! < today && active!.endsOn! >= today).toBe(true)
  // The Kalender opens on this week (Tugas 16): every class with a jadwal met in the last seven days
  const weekAgo = new Date(Date.parse(today) - 6 * 86_400_000).toISOString().slice(0, 10)
  const met = await ownerDb.selectDistinct({ id: classMeetings.offeringId }).from(classMeetings).where(and(gte(classMeetings.date, weekAgo), lte(classMeetings.date, today)))
  expect(met).toHaveLength((await ownerDb.selectDistinct({ id: offeringSlots.offeringId }).from(offeringSlots)).length)

  // The kit filled in for that day names what the copy holds: its kelas, its gelombang, Gede's NIM (Tugas 12)
  const kit = fillKit(readFileSync(KIT, 'utf8'), kitWords(today))
  const labels = (await ownerDb.select({ label: cohorts.label }).from(cohorts)).map((c) => c.label)
  expect([...new Set(kit.match(/\b(FBS|FBP|HK)\d-\w+/g))].filter((label) => !labels.includes(label))).toEqual([])
  const [open] = await ownerDb.select().from(graduationRounds).where(isNull(graduationRounds.closedAt))
  expect(kit).toContain(`Upacara ${open!.name} sudah selesai`)
  const [gede] = await ownerDb.select({ nim: students.nim }).from(students).innerJoin(users, eq(users.id, students.userId)).where(eq(users.name, 'Gede Surya Pratama'))
  expect(kit).toContain(`Gede Surya Pratama (NIM ${gede!.nim})`)

  // Tugas 3's leave, from the day on its card, and Tugas 11's file go into the app as they are
  const app = createApp()
  const cookie = await cookieFor(app)
  const [dewi] = await ownerDb.select({ id: studentProfiles.id }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId)).where(eq(users.name, 'Kadek Dewi Anggreni'))
  const leave = daysBefore(today, LEAVE_DAYS)
  expect(kit).toContain(`cuti satu semester mulai ${formatTanggal(leave)}`)
  expect((await call(app, 'PATCH', `/api/students/${dewi!.id}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit', statusSince: leave } })).status).toBe(200)
  const folder = mkdtempSync(join(tmpdir(), 'latihan-'))
  onTestFinished(() => { rmSync(folder, { recursive: true }) })
  await writeKit(today, folder)
  expect(readFileSync(join(folder, 'kit.md'), 'utf8')).toBe(kit)
  const file = new File([readFileSync(join(folder, 'mahasiswa-baru.xlsx'))], 'mahasiswa-baru.xlsx')
  expect(await (await upload(app, '/api/students/import', { cookie, file })).json()).toMatchObject({ imported: 2 })

  // Tugas 13: the next semester takes its usual days, and Buat kelas kuliah makes three classes for each of three kelas
  const actor = { id: null, ip: null }
  const made = await createTerm({ ...next, ...usualTermDates(next.academicYear, next.kind) }, actor)
  const rows = (await planClasses(made.id)).items.filter((k) => k.activeStudents > 0)
  // No kurikulum empty, so making those classes finishes the first step; the D3 kelas is in its tugas akhir semester
  expect(rows.filter((k) => k.emptyPrograms.length).map((k) => [k.cohort.name, k.proposedSemester])).toEqual([])
  expect(rows.filter((k) => k.programs.includes('d3')).map((k) => [k.cohort.name, k.proposedSemester])).toEqual([[kitWords(today).fbs_lama_d3, 6]])
  const plan = rows.filter((k) => k.packageCourses > 0)
  const { items } = await generateClasses({ termId: made.id, cohorts: plan.map((k) => ({ cohortId: k.cohort.id, semester: k.proposedSemester })) }, actor)
  expect(items.map((k) => [k.offeringsCreated, k.enrollmentsCreated])).toEqual([[3, 3], [3, 3], [3, 3]])
})

test('the kit is filled in for the day of the reset', () => {
  const kit = readFileSync(KIT, 'utf8')
  expect(fillKit(kit, kitWords('2026-12-25'))).toContain('Semester Ganjil 2026/2027 masih berjalan. Siapkan semester berikutnya, Genap 2026/2027, untuk kelas FBS1-26A dan FBP1-26A saja.')
  const genap = fillKit(kit, kitWords('2027-02-01'))
  expect(genap).toContain('Semester Genap 2026/2027 masih berjalan. Siapkan semester berikutnya, Ganjil 2027/2028, untuk kelas FBS1-26NA dan FBP1-26NA saja.')
  expect(genap).toContain('F&B Service, D1, masuk 2026 (Non-reguler), angkatan 26, kelas FBS1-26NA')
  expect(genap).not.toMatch(/[{}]/)
  expect(() => fillKit('{kelas_baru}', kitWords('2027-02-01'))).toThrow('The kit has {kelas_baru}')
})
