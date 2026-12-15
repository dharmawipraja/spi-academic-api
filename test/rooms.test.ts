import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classMeetings, classOfferings, offeringSlots } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, makeCohort, makeCourse, makeTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

// The fixed room list a jadwal picks from (the owner, 2026-11-20)
const app = createApp()
const code = async (res: Response) => [res.status, (await res.json()).error?.code]

test('a room name is unique whatever its case, a rename reaches every jadwal, and a room in use can\'t be deleted', async () => {
  const cookie = await cookieFor(app)
  const lab = await (await call(app, 'POST', '/api/rooms', { cookie, json: { name: '  Lab Bar ' } })).json()
  expect(lab.name).toBe('Lab Bar')
  expect(await code(await call(app, 'POST', '/api/rooms', { cookie, json: { name: 'lab bar' } }))).toEqual([409, 'ROOM_NAME_TAKEN'])
  expect((await call(app, 'POST', '/api/rooms', { cookie, json: { name: '' } })).status).toBe(422)

  // A semester still to come: its meetings are all future, so clearing the jadwal frees the room (past meetings keep theirs)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: (await makeCohort({})).id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning())
  const slot = { day: 1, startsAt: '08:00', endsAt: '10:00' }
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: { slots: [{ ...slot, roomId: lab.id }] } })).status).toBe(200)
  expect(await code(await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: { slots: [{ ...slot, roomId: crypto.randomUUID() }] } }))).toEqual([400, 'ROOM_NOT_FOUND'])

  expect((await call(app, 'PATCH', `/api/rooms/${lab.id}`, { cookie, json: { name: 'Bar & Barista Lab' } })).status).toBe(200)
  expect((await db.select().from(offeringSlots).where(eq(offeringSlots.offeringId, o.id))).map((s) => s.room)).toEqual(['Bar & Barista Lab'])
  expect(await code(await call(app, 'DELETE', `/api/rooms/${lab.id}`, { cookie }))).toEqual([409, 'ROOM_IN_USE'])
  await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: { slots: [] } })
  expect((await call(app, 'DELETE', `/api/rooms/${lab.id}`, { cookie })).status).toBe(204)
  const list = await (await call(app, 'GET', '/api/rooms', { cookie: await cookieFor(app, 'pimpinan') })).json()
  expect(list.total).toBe(0)
})

test('a room switched off leaves the pickers and can\'t be chosen again, while the jadwal and meetings that have it keep it', async () => {
  const cookie = await cookieFor(app)
  const lab = await (await call(app, 'POST', '/api/rooms', { cookie, json: { name: 'Lab Bar' } })).json()
  const kelas = await (await call(app, 'POST', '/api/rooms', { cookie, json: { name: 'Ruang 1' } })).json()
  expect(lab.isActive).toBe(true)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const course = await makeCourse('MK101')
  const cohort = await makeCohort({})
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1 }).returning())
  const other = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: (await makeCourse('MK102')).id, semester: 1 }).returning())
  const senin = { day: 1, startsAt: '08:00', endsAt: '10:00', roomId: lab.id }
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: { slots: [senin] } })).status).toBe(200)

  const off = await call(app, 'PATCH', `/api/rooms/${lab.id}`, { cookie, json: { isActive: false } })
  expect([off.status, await off.json()]).toEqual([200, { id: lab.id, name: 'Lab Bar', isActive: false }])
  // The list: all by default (an older page still sees the rooms it shows), active only when asked
  expect((await (await call(app, 'GET', '/api/rooms', { cookie })).json()).items.map((r: { name: string }) => r.name)).toEqual(['Lab Bar', 'Ruang 1'])
  expect(await (await call(app, 'GET', '/api/rooms?active=1', { cookie })).json()).toMatchObject({ total: 1, items: [{ name: 'Ruang 1' }] })

  // Kept where it was; refused where it is newly chosen
  const both = { slots: [senin, { ...senin, day: 3 }] }
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: both })).status).toBe(200)
  const res = await call(app, 'PUT', `/api/class-offerings/${other.id}/slots`, { cookie, json: { slots: [senin] } })
  expect([res.status, (await res.json()).error]).toEqual([400, { code: 'ROOM_INACTIVE', message: 'Ruang Lab Bar sudah tidak dipakai. Pilih ruang lain.' }])
  const m = firstRow(await db.select().from(classMeetings).where(eq(classMeetings.offeringId, o.id)).limit(1))
  const move = (roomId: string) => call(app, 'PATCH', `/api/class-meetings/${m.id}`, { cookie, json: { date: m.date, startsAt: '09:00', endsAt: '11:00', roomId, lecturerIds: [] } })
  expect((await move(lab.id)).status).toBe(200)
  expect((await move(kelas.id)).status).toBe(200)
  expect(await code(await move(lab.id))).toEqual([400, 'ROOM_INACTIVE'])

  // Back on, and a rename alone still works as before
  expect((await call(app, 'PATCH', `/api/rooms/${lab.id}`, { cookie, json: { isActive: true } })).status).toBe(200)
  expect(await (await call(app, 'PATCH', `/api/rooms/${lab.id}`, { cookie, json: { name: 'Bar Lab' } })).json()).toEqual({ id: lab.id, name: 'Bar Lab', isActive: true })
  expect((await call(app, 'PUT', `/api/class-offerings/${other.id}/slots`, { cookie, json: { slots: [senin] } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/rooms/${lab.id}`, { cookie, json: {} })).status).toBe(422)
})
