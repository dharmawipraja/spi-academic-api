// Pulihkan (restoring a cancelled class) once brought back every row it had, even of a student no longer In house
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { classOfferings } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, makeCohort, makeCourse, makePackage, makeStudent, makeTerm, ownerDb } from './helpers.ts'

const app = createApp()

test('Pulihkan doesn\'t put back into the class a student who went on Cuti or changed kelas while it was cancelled', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026 })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS2001' })
  const cookie = await cookieFor(app)
  await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
  const [o] = await db.select().from(classOfferings)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit' } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie })).status).toBe(200)
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
  // Still on the list, marked as left, and back in the class once they return
  const list = async () => (await (await call(app, 'GET', `/api/class-offerings/${o.id}`, { cookie })).json()).students.map((x: { left: boolean }) => x.left)
  expect(await list()).toEqual([true])
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'in_house' } })).status).toBe(200)
  expect(await list()).toEqual([false])

  // One who changes kelas while it is cancelled is off its list once it is back
  const b = await makeCohort({ intakeYear: 2026, code: 'FBS-26B' })
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: b.id } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie })).status).toBe(200)
  expect(await list()).toEqual([])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})
