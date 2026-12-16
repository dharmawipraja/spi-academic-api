import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { users } from '../src/modules/auth/schema.ts'
import { EMPLOYEE_ROLES } from '../src/types.ts'
import { call, cookieFor, createUser, loginAs, makeStudent } from './helpers.ts'

const app = createApp()

// The login email of an account that also holds an employee role is Admin Sistem's to change (Pegawai and Pengguna are
// theirs alone), as its password is (Aktifkan akun login skips it). The student page would otherwise let Staf Akademik
// point an Admin Sistem's login at a mailbox of their choice, where the next reset's temporary password goes.
test.each(EMPLOYEE_ROLES)('Staf Akademik cannot change the email of a student account that is also %s', async (role) => {
  const person = await createUser({ name: 'Juga Pegawai', roles: [role, 'mahasiswa'] })
  await db.update(users).set({ phone: '081234567890' }).where(eq(users.id, person.id))
  const s = await makeStudent({ nim: '26FBS7001', userId: person.id, jurusan: 'FBS', level: 'd1' })
  const staf = await cookieFor(app, 'staf_akademik')

  const res = await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { email: 'lain@mail.test' } })
  expect([res.status, (await res.json()).error]).toEqual([403, { code: 'EMAIL_ADMIN_ONLY', message: 'Akun ini juga akun pegawai. Emailnya diubah Admin Sistem di Pengguna.' }])
  const [row] = await db.select({ email: users.email }).from(users).where(eq(users.id, person.id))
  expect(row?.email).toBe(person.email)
  expect(await loginAs(app, person)).toBeTruthy()

  // The rest of the student record stays Staf Akademik's, and so does the same email sent back unchanged
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { name: 'Nama Baru', email: person.email } })).status).toBe(200)
})

test('a student account with no employee role still gets a new email from Staf Akademik', async () => {
  const s = await makeStudent({ nim: '26FBS7002', jurusan: 'FBS', level: 'd1' })
  const res = await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app, 'staf_akademik'), json: { email: 'baru@mail.test' } })
  expect([res.status, (await res.json()).email]).toEqual([200, 'baru@mail.test'])
})
