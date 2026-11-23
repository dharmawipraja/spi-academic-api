import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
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
