import { and, desc, eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { students } from '../src/modules/students/schema.ts'
import { call, cookieFor, loginAs, makeCohort, makeStudent, readXlsx } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

// Data diri (SAK-10): a student keeps their own No HP, Alamat and kontak darurat; the rest is Bagian Akademik's (SAK-9)

const app = createApp()

const KONTAK = { emergencyName: 'Made Sari', emergencyRelation: 'Ibu', emergencyPhone: '0813 3333 4444' }

async function setup() {
  const s = await makeStudent({ nim: '26FBS3001', name: 'Ayu Lestari', jurusan: 'FBS', level: 'd1' })
  return { s, cookie: await loginAs(app, s), staf: await cookieFor(app) }
}
const get = async (cookie: string) => {
  const res = await call(app, 'GET', '/api/me/data-diri', { cookie })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.json()
}
const save = (cookie: string, json: Record<string, unknown>) => call(app, 'PATCH', '/api/me/data-diri', { cookie, json })
const row = async (nim: string) => firstRow(await db.select().from(students).where(eq(students.nim, nim)), 'student')

test('a student sees their data diri and saves No HP, Alamat and kontak darurat at once, audit-logged with before and after (SAK-10)', async () => {
  const { s, cookie, staf } = await setup()
  const mine = await get(cookie)
  expect(mine).toMatchObject({
    name: 'Ayu Lestari', nim: '26FBS3001', email: s.email, phone: '081234567890', address: null,
    emergencyName: null, emergencyRelation: null, emergencyPhone: null, level: 'd1', version: expect.any(String),
  })
  const res = await save(cookie, { phone: '0812 9999 0000', address: ' Jl. Kenanga 3 ', ...KONTAK, version: mine.version })
  expect(res.status, await res.clone().text()).toBe(200)
  // Normalized as the staff form does
  expect(await res.json()).toMatchObject({ phone: '081299990000', address: 'Jl. Kenanga 3', emergencyName: 'Made Sari', emergencyRelation: 'Ibu', emergencyPhone: '081333334444' })
  // Staff see it on the student page
  expect(await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: staf })).json()).toMatchObject({ phone: '081299990000', emergencyName: 'Made Sari', emergencyPhone: '081333334444' })
  const [log] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.updated'), eq(auditLogs.entityId, s.profileId))).orderBy(desc(auditLogs.id)).limit(1)
  expect(log).toMatchObject({ actorId: s.userId, before: { phone: '081234567890', address: null, emergencyName: null }, after: { phone: '081299990000', address: 'Jl. Kenanga 3', emergencyName: 'Made Sari' } })
  // Kontak darurat is optional: all three blank clears it
  expect((await save(cookie, { emergencyName: '', emergencyRelation: ' ', emergencyPhone: '', version: (await get(cookie)).version })).status).toBe(200)
  expect(await row('26FBS3001')).toMatchObject({ emergencyName: null, emergencyRelation: null, emergencyPhone: null })
})

test('a student can\'t change what is Bagian Akademik\'s, nor leave No HP empty or kontak darurat half filled (SAK-10)', async () => {
  const { cookie } = await setup()
  const version = (await get(cookie)).version
  for (const extra of [{ name: 'Ayu L' }, { nim: '26FBS3999' }, { email: 'baru@example.com' }, { nik: '5171014501070001' }, { birthDate: '2005-01-01' }, { level: 'd2' }, { cohortId: null }]) {
    expect((await save(cookie, { phone: '081200001111', ...extra, version })).status).toBe(422)
  }
  expect((await save(cookie, { phone: '', version })).status).toBe(422)
  expect((await save(cookie, { phone: '12345', version })).status).toBe(422)
  const half = await save(cookie, { emergencyName: 'Made Sari', emergencyRelation: '', emergencyPhone: '', version })
  expect(half.status).toBe(422)
  expect((await half.json()).error.code).toBe('KONTAK_DARURAT_TIDAK_LENGKAP')
  expect((await save(cookie, { ...KONTAK, emergencyPhone: '12', version })).status).toBe(422)
  expect(await row('26FBS3001')).toMatchObject({ emergencyName: null })
  expect(defined((await db.select({ phone: users.phone }).from(users).innerJoin(students, eq(students.userId, users.id)).where(eq(students.nim, '26FBS3001')))[0]).phone).toBe('081234567890')
})

test('a save over a staff change made since the page opened is refused; a student made before birth fields were required can still save (SAK-10)', async () => {
  const { s, cookie, staf } = await setup()
  const mine = await get(cookie)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { phone: '081277778888' } })).status).toBe(200)
  const res = await save(cookie, { phone: '081200001111', version: mine.version })
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('STUDENT_CHANGED')
  // No tempat and tanggal lahir: the student can't fill them, so their own save doesn't ask for them
  await db.update(students).set({ birthPlace: null, birthDate: null }).where(eq(students.id, s.studentId))
  expect((await save(cookie, { phone: '081200001111', ...KONTAK, version: (await get(cookie)).version })).status).toBe(200)
})

test('staff edit kontak darurat on the student (optional, all or none) and get it in the Excel export; only students call the student route (SAK-10)', async () => {
  const { s, staf } = await setup()
  const patch = (json: Record<string, unknown>) => call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json })
  expect((await patch(KONTAK)).status).toBe(200)
  expect((await patch({ emergencyRelation: null })).status).toBe(422)
  const rows = await readXlsx(await call(app, 'GET', '/api/students/export', { cookie: staf }))
  const at = defined(rows[0]).indexOf('Kontak darurat')
  expect(defined(rows[0]).slice(at, at + 3)).toEqual(['Kontak darurat', 'Hubungan kontak darurat', 'No HP kontak darurat'])
  expect(defined(rows[1]).slice(at, at + 3)).toEqual(['Made Sari', 'Ibu', '081333334444'])
  for (const cookie of [staf, await cookieFor(app, 'dosen'), await cookieFor(app, 'pimpinan')]) {
    expect((await call(app, 'GET', '/api/me/data-diri', { cookie })).status).toBe(403)
    expect((await call(app, 'PATCH', '/api/me/data-diri', { cookie, json: { phone: '081200001111' } })).status).toBe(403)
  }
  expect((await call(app, 'GET', '/api/me/data-diri')).status).toBe(401)
})

test('a save names the version it opened with, lands only on the signed-in student, and a part of kontak darurat keeps the rest (SAK-10)', async () => {
  const { cookie } = await setup()
  const other = await makeStudent({ nim: '26FBS3002', name: 'Putu Ari', jurusan: 'FBS', level: 'd1' })
  // Without a version the overwrite check can't run, so the route asks for it
  expect((await save(cookie, { phone: '081200001111' })).status).toBe(422)
  let v = (await get(cookie)).version
  const saved = await save(cookie, { ...KONTAK, version: v })
  expect(saved.status).toBe(200)
  v = (await saved.json()).version
  // One part changed, the other two kept; one part emptied leaves it half filled, refused
  const ayah = await save(cookie, { emergencyRelation: 'Ayah', version: v })
  expect(ayah.status).toBe(200)
  const now = await ayah.json()
  expect(now).toMatchObject({ emergencyName: 'Made Sari', emergencyRelation: 'Ayah', emergencyPhone: '081333334444' })
  const gap = await save(cookie, { emergencyPhone: '', version: now.version })
  expect(gap.status).toBe(422)
  expect((await gap.json()).error.code).toBe('KONTAK_DARURAT_TIDAK_LENGKAP')
  // The other student is untouched, and has no audit row from it
  expect(await row('26FBS3002')).toMatchObject({ emergencyName: null, emergencyRelation: null })
  expect(await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.updated'), eq(auditLogs.entityId, other.profileId)))).toHaveLength(0)
})

// SAK-90: the student's save reads an Alamat sent as null as no Alamat, as the staff edit does
test('a student can clear their Alamat by sending null, as staff can (SAK-90)', async () => {
  const { cookie } = await setup()
  const mine = await get(cookie)
  expect((await save(cookie, { address: 'Jl. Kenanga 3', version: mine.version })).status).toBe(200)
  const res = await save(cookie, { address: null, version: (await get(cookie)).version })
  expect(res.status, await res.clone().text()).toBe(200)
  expect((await row('26FBS3001')).address).toBeNull()
})

// SAK-87: Lulus ends the kelas membership; the student still sees the kelas they graduated from, as staff do
test('a Lulus student sees the kelas they graduated from (SAK-87)', async () => {
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2024, code: 'FBS-24A' })
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd1', status: 'lulus', cohortId: kelas.id })
  expect((await get(await loginAs(app, s))).kelas).toBe('FBS-24A (sampai Lulus)')
})
