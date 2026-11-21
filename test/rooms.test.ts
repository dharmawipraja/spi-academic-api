import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classOfferings, offeringSlots } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, makeCohort, makeCourse, makeTerm } from './helpers.ts'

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
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: (await makeCohort({})).id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning()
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
