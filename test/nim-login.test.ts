import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { users } from '../src/modules/auth/schema.ts'
import { call, makeCohort, makeStudent } from './helpers.ts'

const app = createApp()

test('a student logs in with their NIM, in any case, or their email, whichever program is under way', async () => {  // Review Focus 5
  const { id: cohortId } = await makeCohort()
  const s = await makeStudent({ cohortId, nim: '24FBS1001', email: 'ayu@mail.test', status: 'keluar' })
  await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3', userId: s.userId })
  for (const identifier of [' 24fbs1001 ', '24FBS1001', 'Ayu@Mail.test']) {
    expect((await call(app, 'POST', '/api/auth/login', { json: { identifier, password: s.password } })).status).toBe(200)
  }
})

test('failed logins by NIM and by email share one limit', async () => {  // Review Focus 5
  const { id: cohortId } = await makeCohort()
  const s = await makeStudent({ cohortId, nim: '26FBS2001', email: 'ayu@mail.test' })
  for (const identifier of ['26FBS2001', '26fbs2001', '26FBS2001', 'ayu@mail.test', 'ayu@mail.test']) {
    await call(app, 'POST', '/api/auth/login', { json: { identifier, password: 'salah' } })
  }
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: '26FBS2001', password: s.password } })).status).toBe(429)
})

test('a deactivated student cannot log in with their NIM', async () => {
  const { id: cohortId } = await makeCohort()
  const s = await makeStudent({ cohortId, nim: '26FBS2001' })
  await db.update(users).set({ isActive: false }).where(eq(users.id, s.userId))
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: '26FBS2001', password: s.password } })).status).toBe(401)
})

test('% and _ in a typed NIM or email are plain characters, so they match no one', async () => {
  const s = await makeStudent({ nim: '26FBS2001', jurusan: 'FBS', level: 'd1', email: 'ayu@mail.test' })
  for (const identifier of ['26FBS200_', '26FBS%', '%', '_yu@mail.test', 'ayu@%']) {
    expect((await call(app, 'POST', '/api/auth/login', { json: { identifier, password: s.password } })).status, identifier).toBe(401)
  }
})
