import { and, eq, isNull } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { users } from '../src/modules/auth/schema.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { setUserRoles, updateUser, type UserSummary } from '../src/modules/users/service.ts'
import { seedAdmin } from '../src/scripts/seed-admin.ts'
import { magang } from '../src/modules/magang/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { call, createUser, loginAs, makeDosen, makePartner, makeStudent } from './helpers.ts'

const app = createApp()

test('only Admin Sistem reaches the user API', async () => {
  const cookie = await loginAs(app, await createUser({ roles: ['staf_akademik'] }))
  expect((await call(app, 'GET', '/api/users', { cookie })).status).toBe(403)
})

test('creating a user returns a one-time password that forces a change at first login', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const res = await call(app, 'POST', '/api/users', { cookie: admin, json: { name: 'Budi Santoso', email: 'budi@spi.test', roles: ['dosen'] } })
  expect(res.status).toBe(201)
  const { user, temporaryPassword } = await res.json()
  expect(temporaryPassword).toMatch(/^[A-HJ-NP-Za-km-z2-9]{10}$/)
  const me = await call(app, 'GET', '/api/auth/me', { cookie: await loginAs(app, { email: 'budi@spi.test', password: temporaryPassword }) })
  expect((await me.json()).mustChangePassword).toBe(true)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'user.created'))).toEqual([expect.objectContaining({ entityId: user.id })])
})

test('a differently cased copy of an existing email is refused', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  await call(app, 'POST', '/api/users', { cookie: admin, json: { name: 'A', email: ' New@SPI.test ', roles: ['dosen'] } })
  const dup = await call(app, 'POST', '/api/users', { cookie: admin, json: { name: 'B', email: 'new@spi.test', roles: ['dosen'] } })
  expect(dup.status).toBe(409)
  expect((await dup.json()).error.code).toBe('EMAIL_TAKEN')
})

test('two admins creating the same email at once get one 201 and one 409, never a 500', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const json = { name: 'Race', email: 'race@spi.test', roles: ['dosen'] }
  const statuses = (await Promise.all([1, 2, 3].map(() => call(app, 'POST', '/api/users', { cookie: admin, json })))).map((r) => r.status)
  expect(statuses.filter((s) => s === 201)).toHaveLength(1)
  expect(statuses.filter((s) => s === 409)).toHaveLength(2)
})

test('list searches by name, filters by role and reports the total', async () => {
  const admin = await loginAs(app, await createUser({ name: 'Admin', roles: ['admin_sistem'] }))
  await createUser({ name: 'Budi Santoso', roles: ['dosen'] }); await createUser({ name: 'Sari', roles: ['mahasiswa'] })
  const byName = await (await call(app, 'GET', '/api/users?search=budi', { cookie: admin })).json()
  expect(byName.items.map((u: UserSummary) => u.name)).toEqual(['Budi Santoso'])
  const byRole = await (await call(app, 'GET', '/api/users?role=mahasiswa&pageSize=1', { cookie: admin })).json()
  expect(byRole).toMatchObject({ total: 1, page: 1, pageSize: 1 })
})

test('list filters on isActive and parses the string "false" as false', async () => {
  const admin = await loginAs(app, await createUser({ name: 'Admin', roles: ['admin_sistem'] }))
  await createUser({ name: 'Nonaktif', isActive: false })
  const off = await (await call(app, 'GET', '/api/users?isActive=false', { cookie: admin })).json()
  expect(off.items.map((u: UserSummary) => u.name)).toEqual(['Nonaktif'])
  const on = await (await call(app, 'GET', '/api/users?isActive=true', { cookie: admin })).json()
  expect(on.items.map((u: UserSummary) => u.name)).toEqual(['Admin'])
})

test('deactivating a user ends their live session', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const b = await createUser(); const bCookie = await loginAs(app, b)
  await call(app, 'PATCH', `/api/users/${b.id}`, { cookie: admin, json: { isActive: false } })
  expect((await call(app, 'GET', '/api/auth/me', { cookie: bCookie })).status).toBe(401)
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: b.email, password: b.password } })).status).toBe(401)
})

test('an admin cannot deactivate themselves or drop their own admin role', async () => {
  const me = await createUser({ roles: ['admin_sistem'] }); const cookie = await loginAs(app, me)
  expect((await (await call(app, 'PATCH', `/api/users/${me.id}`, { cookie, json: { isActive: false } })).json()).error.code).toBe('CANNOT_DEACTIVATE_SELF')
  expect((await (await call(app, 'PUT', `/api/users/${me.id}/roles`, { cookie, json: { roles: ['dosen'] } })).json()).error.code).toBe('CANNOT_REMOVE_OWN_ADMIN')
})

test('the last active Admin Sistem keeps the role, even when the other admin request passed the gate first', async () => {
  const a = await createUser({ roles: ['admin_sistem'] })
  const b = await createUser({ roles: ['admin_sistem'] })
  const dosen = await createUser({ roles: ['dosen'] })
  // B took A's admin role away a moment before A's own request, which already passed requireRole, reached the service
  await setUserRoles(a.id, ['dosen'], { id: b.id, ip: null })
  await expect(setUserRoles(b.id, ['dosen'], { id: a.id, ip: null })).rejects.toMatchObject({ status: 400, code: 'LAST_ADMIN' })
  await expect(updateUser(b.id, { isActive: false }, { id: a.id, ip: null })).rejects.toMatchObject({ status: 400, code: 'LAST_ADMIN' })
  // Neither guard stands in the way of accounts that are not the last admin
  await updateUser(dosen.id, { isActive: false }, { id: b.id, ip: null })
  await setUserRoles(a.id, ['admin_sistem'], { id: b.id, ip: null })
  expect((await updateUser(b.id, { isActive: false }, { id: a.id, ip: null })).isActive).toBe(false)
})

test('updating an unknown user is a 404 and an email clash on update is a 409', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const other = await createUser({ email: 'taken@spi.test' })
  const b = await createUser()
  const missing = await call(app, 'PATCH', '/api/users/00000000-0000-4000-8000-000000000000', { cookie: admin, json: { name: 'X' } })
  expect(missing.status).toBe(404)
  const clash = await call(app, 'PATCH', `/api/users/${b.id}`, { cookie: admin, json: { email: ' TAKEN@spi.test' } })
  expect(clash.status).toBe(409)
  expect((await clash.json()).error.code).toBe('EMAIL_TAKEN')
  expect(other.id).not.toBe(b.id)
})

test('changing roles is audited with before and after', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const b = await createUser({ roles: ['dosen'] })
  const res = await call(app, 'PUT', `/api/users/${b.id}/roles`, { cookie: admin, json: { roles: ['staf_akademik', 'dosen', 'dosen'] } })
  expect((await res.json()).roles).toEqual(['staf_akademik', 'dosen'])
  const [row] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'user.roles_changed'))
  expect(row).toMatchObject({ before: { roles: ['dosen'] }, after: { roles: ['staf_akademik', 'dosen'] } })
  expect((await call(app, 'PUT', `/api/users/${b.id}/roles`, { cookie: admin, json: { roles: ['rektor'] } })).status).toBe(422)
  expect((await call(app, 'PUT', `/api/users/${b.id}/roles`, { cookie: admin, json: { roles: [] } })).status).toBe(422)
})

test('a password reset kills old sessions and the old password, and is audited without the password', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const b = await createUser(); const bCookie = await loginAs(app, b)
  const { temporaryPassword } = await (await call(app, 'POST', `/api/users/${b.id}/reset-password`, { cookie: admin })).json()
  expect((await call(app, 'GET', '/api/auth/me', { cookie: bCookie })).status).toBe(401)
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: b.email, password: b.password } })).status).toBe(401)
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: b.email, password: temporaryPassword } })).status).toBe(200)
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, 'user.password_reset'))
  expect(rows).toHaveLength(1)
  expect(JSON.stringify(rows)).not.toContain(temporaryPassword)
})

test('seedAdmin creates an Admin Sistem once', async () => {
  const { temporaryPassword } = await seedAdmin({ email: 'admin@spibali.id', name: 'Admin Sistem' })
  const me = await (await call(app, 'GET', '/api/auth/me', { cookie: await loginAs(app, { email: 'admin@spibali.id', password: temporaryPassword }) })).json()
  expect(me.roles).toEqual(['admin_sistem'])
  await expect(seedAdmin({ email: 'admin@spibali.id', name: 'X' })).rejects.toMatchObject({ code: 'EMAIL_TAKEN' })
})

test('an admin cannot reset their own password and keeps their session', async () => {
  const me = await createUser({ roles: ['admin_sistem'] })
  const cookie = await loginAs(app, me)
  const res = await call(app, 'POST', `/api/users/${me.id}/reset-password`, { cookie })
  expect(res.status).toBe(400)
  expect((await res.json()).error.code).toBe('CANNOT_RESET_SELF')
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(200)
})

test('the database rejects an email that is not lowercase and trimmed', async () => {
  await expect(db.insert(users).values({ name: 'X', email: 'A@SPI.test', passwordHash: 'h' })).rejects.toThrow()
})

test('a dosen who still supervises students in magang cannot be deactivated or lose the dosen role', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const dosen = await makeDosen({ name: 'Bu Sari' })
  const hotel = await makePartner()
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  // A student whose magang under this dosen has ended does not hold the dosen back
  const stopped = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  await insertMagang(db, { profileId: stopped.profileId, supervisorId: dosen.id, partnerId: hotel.id, startedOn: '2026-08-01', endedOn: '2026-09-01', endedAs: 'berhenti' })
  for (const res of [
    await call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { isActive: false } }),
    await call(app, 'PUT', `/api/users/${dosen.id}/roles`, { cookie: admin, json: { roles: ['staf_akademik'] } }),
  ]) {
    expect(res.status).toBe(409)
    expect((await res.json()).error).toEqual({
      code: 'STILL_SUPERVISING', message: 'Minta Staf Akademik mengganti dosen pembimbing 2 mahasiswa ini di halaman Magang: Test User, Test User.',
      details: { students: [{ nim: '26FBS1001', name: 'Test User' }, { nim: '26FBS1002', name: 'Test User' }] },
    })
  }
  expect((await db.select().from(users).where(eq(users.id, dosen.id)))[0].isActive).toBe(true)
  // Other edits, and adding a role, still go through
  expect((await call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { name: 'Bu Sari Dewi' } })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/users/${dosen.id}/roles`, { cookie: admin, json: { roles: ['dosen', 'staf_akademik'] } })).status).toBe(200)
  // Once the students have another pembimbing, the account can go
  const next = await makeDosen()
  // Ganti pembimbing, written directly on the ongoing magang
  await db.update(magang).set({ supervisorId: next.id }).where(and(eq(magang.supervisorId, dosen.id), isNull(magang.endedAs)))
  expect((await call(app, 'PATCH', `/api/users/${dosen.id}`, { cookie: admin, json: { isActive: false } })).status).toBe(200)
  expect(a.profileId).toBeTruthy()
})
