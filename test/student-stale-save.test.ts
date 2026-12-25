import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { firstRow } from '../src/lib/rows.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
import { users } from '../src/modules/auth/schema.ts'
import { call, createUser, lanjutBody, loginAs, makeStudent, setStatus } from './helpers.ts'

const app = createApp()

const staff = async (name: string) => {
  const user = await createUser({ name, roles: ['staf_akademik'] })
  return { id: user.id, cookie: await loginAs(app, user) }
}
const open = async (cookie: string, id: string) => (await (await call(app, 'GET', `/api/students/${id}`, { cookie })).json()).version as string
const save = (cookie: string, id: string, json: object) => call(app, 'PATCH', `/api/students/${id}`, { cookie, json })

test('a save of a field someone else changed since the form opened is refused, naming who', async () => {
  const [rina, andi] = [await staff('Rina'), await staff('Andi')]
  const s = await makeStudent({ nim: '26FBS2001', name: 'Ayu', jurusan: 'FBS', level: 'd1' })
  const version = await open(rina.cookie, s.profileId)
  expect(version).toMatch(/^\d+$/)
  expect((await save(andi.cookie, s.profileId, { phone: '081111111111' })).status).toBe(200)

  const res = await save(rina.cookie, s.profileId, { phone: '082222222222', version })
  expect(res.status).toBe(409)
  const { error } = await res.json()
  expect(error.code).toBe('STUDENT_CHANGED')
  expect(error.message).toContain('Andi')
  // Andi's number stays
  expect((await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: rina.cookie })).json()).phone).toBe('081111111111')
})

test('a save of other fields, or after only my own changes, goes through', async () => {
  const [rina, andi] = [await staff('Rina'), await staff('Andi')]
  const s = await makeStudent({ nim: '26FBS2002', name: 'Budi', jurusan: 'FBS', level: 'd1' })
  const version = await open(rina.cookie, s.profileId)
  expect((await save(andi.cookie, s.profileId, { phone: '081111111111' })).status).toBe(200)
  // The cards send only what changed, so Andi's phone is safe from Rina's name
  expect((await save(rina.cookie, s.profileId, { name: 'Budi Santoso', version })).status).toBe(200)
  // Rina's own save since she opened the form is not someone else's change
  expect((await save(rina.cookie, s.profileId, { name: 'Budi S.', version })).status).toBe(200)
  // The same value someone else already saved is no change at all
  expect((await save(rina.cookie, s.profileId, { phone: '081111111111', version })).status).toBe(200)
})

test('the answer carries the new version, and a save without one is not checked', async () => {
  const [rina, andi] = [await staff('Rina'), await staff('Andi')]
  const s = await makeStudent({ nim: '26FBS2003', name: 'Citra', jurusan: 'FBS', level: 'd1' })
  const before = await open(rina.cookie, s.profileId)
  const saved = await (await save(andi.cookie, s.profileId, { phone: '081111111111' })).json()
  expect(BigInt(saved.version)).toBeGreaterThan(BigInt(before))
  expect((await save(rina.cookie, s.profileId, { phone: '082222222222', version: saved.version })).status).toBe(200)
  // A page from before this release sends no version
  expect((await save(rina.cookie, s.profileId, { phone: '083333333333' })).status).toBe(200)
})

test('data diri is shared across programs; a program field is only this entry\'s', async () => {
  const [rina, andi] = [await staff('Rina'), await staff('Andi')]
  const s = await makeStudent({ nim: '25FBS2004', name: 'Dewi', jurusan: 'FBS', level: 'd1', intakeYear: 2025 })
  const d2 = await (await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie: andi.cookie, json: await lanjutBody({ level: 'd2' }) })).json()
  const version = await open(rina.cookie, d2.id)
  // Andi edits the phone from the D1 page, and a program field on D1 (as a row there would say)
  expect((await save(andi.cookie, s.profileId, { phone: '081111111111' })).status).toBe(200)
  await recordAudit({ actorId: andi.id, action: 'student.updated', entityType: 'student', entityId: s.profileId, before: { angkatan: 25 }, after: { angkatan: 24 } })
  expect((await save(rina.cookie, d2.id, { phone: '082222222222', version })).status).toBe(409)
  expect((await save(rina.cookie, d2.id, { angkatan: 23, version })).status).toBe(200)
})

test('a step someone else took on the status refuses a status save from before it', async () => {
  const [rina, andi] = [await staff('Rina'), await staff('Andi')]
  const s = await makeStudent({ nim: '26FBS2005', name: 'Eka', jurusan: 'FBS', level: 'd1' })
  const version = await open(rina.cookie, s.profileId)
  // As a magang or wisuda step writes the status it moved
  await recordAudit({ actorId: andi.id, action: 'magang.returned', entityType: 'student', entityId: s.profileId, before: { status: 'training' }, after: { status: 'in_house' } })
  expect((await save(rina.cookie, s.profileId, { status: 'cuti', statusReason: 'Sakit', version })).status).toBe(409)
})

test('a version that is not a number is a validation error', async () => {
  const rina = await staff('Rina')
  const s = await makeStudent({ nim: '26FBS2006', name: 'Fajar', jurusan: 'FBS', level: 'd1' })
  expect((await save(rina.cookie, s.profileId, { phone: '081111111111', version: 'abc' })).status).toBe(422)
})

test('a Perbaiki riwayat status someone else made refuses a Sejak or Alasan save from before it', async () => {
  const [rina, andi] = [await staff('Rina'), await staff('Andi')]
  const s = await makeStudent({ nim: '26FBS2007', name: 'Gita', jurusan: 'FBS', level: 'd1', statusSince: '2026-08-01' })
  await setStatus(s.profileId, 'cuti', 'Sakit')
  const student = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: rina.cookie })).json()
  const { periods } = await (await call(app, 'GET', `/api/students/${s.profileId}/history`, { cookie: andi.cookie })).json()
  const fixed = await call(app, 'PATCH', `/api/students/${s.profileId}/periods/${periods[0].id}`, { cookie: andi.cookie, json: { startedOn: periods[0].startedOn, reason: 'Sakit keras' } })
  expect(fixed.status).toBe(200)
  expect((await save(rina.cookie, s.profileId, { statusReason: 'Urusan keluarga', version: student.version })).status).toBe(409)
})

test('two saves of the same field at the same instant from the same version: one goes in, the other is refused', async () => {
  const [rina, andi] = [await staff('Rina'), await staff('Andi')]
  const s = await makeStudent({ nim: '26FBS2008', name: 'Hana', jurusan: 'FBS', level: 'd1' })
  const version = await open(rina.cookie, s.profileId)
  const statuses = (await Promise.all([
    save(rina.cookie, s.profileId, { phone: '081111111111', version }),
    save(andi.cookie, s.profileId, { phone: '082222222222', version }),
  ])).map((r) => r.status).sort()
  expect(statuses).toEqual([200, 409])
})

test('a name or email changed in Pengguna or Pegawai since the form opened counts too, a login sent to the address doesn\'t', async () => {
  const rina = await staff('Rina')
  const admin = await createUser({ name: 'Andi', roles: ['admin_sistem'] })
  const adminCookie = await loginAs(app, admin)
  const s = await makeStudent({ nim: '26FBS2010', name: 'Gede', jurusan: 'FBS', level: 'd1' })
  const version = await open(rina.cookie, s.profileId)
  // Aktifkan akun login writes the address it mailed under `email`: nothing changed
  await recordAudit({ actorId: admin.id, action: 'student.login_activated', entityType: 'user', entityId: s.userId, after: { email: 'gede@spi.test' } })
  expect((await save(rina.cookie, s.profileId, { email: 'gede.a@spi.test', version })).status).toBe(200)

  const again = await open(rina.cookie, s.profileId)
  expect((await call(app, 'PATCH', `/api/users/${s.userId}`, { cookie: adminCookie, json: { name: 'Gede Putra' } })).status).toBe(200)
  const res = await save(rina.cookie, s.profileId, { name: 'Gede A.', version: again })
  expect([res.status, (await res.json()).error]).toMatchObject([409, { code: 'STUDENT_CHANGED', message: expect.stringContaining('Andi') }])
  // Pengguna's row holds every field its form sent, changed or not: a save that left the email as it was is no conflict
  const { email } = firstRow(await db.select({ email: users.email }).from(users).where(eq(users.id, s.userId)))
  expect((await call(app, 'PATCH', `/api/users/${s.userId}`, { cookie: adminCookie, json: { name: 'Gede Putra', email } })).status).toBe(200)
  expect((await save(rina.cookie, s.profileId, { email: 'gede.b@spi.test', version: again })).status).toBe(200)
  // Another field is safe, and so is a form opened after that change
  expect((await save(rina.cookie, s.profileId, { phone: '081222222222', version: again })).status).toBe(200)
  expect((await save(rina.cookie, s.profileId, { name: 'Gede A.', version: await open(rina.cookie, s.profileId) })).status).toBe(200)
  // Pegawai writes the same person under its own entity
  const last = await open(rina.cookie, s.profileId)
  await recordAudit({ actorId: admin.id, action: 'employee.updated', entityType: 'employee', entityId: s.userId, before: { phone: '081222222222' }, after: { phone: '081333333333' } })
  expect((await save(rina.cookie, s.profileId, { phone: '081444444444', version: last })).status).toBe(409)
})
