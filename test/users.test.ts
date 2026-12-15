import { readFileSync, readdirSync } from 'node:fs'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { users } from '../src/modules/auth/schema.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { setUserRoles, updateUser, type UserSummary } from '../src/modules/users/service.ts'
import { seedAdmin } from '../src/scripts/seed-admin.ts'
import { magang } from '../src/modules/magang/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { call, createUser, loginAs, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'
import { defined } from '../src/lib/test-support.ts'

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

test('seedAdmin creates an Admin Sistem, and run again gives that admin a fresh temporary password', async () => {
  const { temporaryPassword, reset } = await seedAdmin({ email: 'admin@spibali.id', name: 'Admin Sistem' })
  expect(reset).toBe(false)
  const me = await (await call(app, 'GET', '/api/auth/me', { cookie: await loginAs(app, { email: 'admin@spibali.id', password: temporaryPassword }) })).json()
  expect(me.roles).toEqual(['admin_sistem'])
  // The only admin's temporary password ran out (7 days): the server-side script is the way back in
  await db.update(users).set({ passwordSetAt: new Date(Date.now() - 30 * 86_400_000) }).where(eq(users.email, 'admin@spibali.id'))
  const again = await seedAdmin({ email: 'admin@spibali.id', name: 'X' })
  expect(again.reset).toBe(true)
  const back = await (await call(app, 'GET', '/api/auth/me', { cookie: await loginAs(app, { email: 'admin@spibali.id', password: again.temporaryPassword }) })).json()
  expect([back.name, back.roles, back.mustChangePassword]).toEqual(['Admin Sistem', ['admin_sistem'], true])
  // Never for an account that isn't an Admin Sistem
  const dosen = await createUser({ roles: ['dosen'] })
  await expect(seedAdmin({ email: dosen.email!, name: 'X' })).rejects.toMatchObject({ code: 'EMAIL_TAKEN' })
})

test('migration 0019 starts the 7 days of a temporary password still unused at the release, and keeps updated_at for the rest', async () => {
  const [unused, chosen] = [await createUser({ mustChangePassword: true }), await createUser({ mustChangePassword: false })]
  const old = new Date(Date.now() - 30 * 86_400_000)
  await db.update(users).set({ updatedAt: old, passwordSetAt: old })
  const [, ...backfill] = readFileSync(readdirSync('drizzle').map((f) => `drizzle/${f}`).find((f) => f.startsWith('drizzle/0019_'))!, 'utf8').split('--> statement-breakpoint')
  for (const statement of backfill) await ownerDb.execute(sql.raw(statement))
  const at = new Map((await db.select({ id: users.id, passwordSetAt: users.passwordSetAt }).from(users)).map((u) => [u.id, u.passwordSetAt.getTime()]))
  expect(Date.now() - at.get(unused.id)!).toBeLessThan(60_000)
  expect(at.get(chosen.id)).toBe(old.getTime())
})

test('an admin cannot reset their own password and keeps their session', async () => {
  const me = await createUser({ roles: ['admin_sistem'] })
  const cookie = await loginAs(app, me)
  const res = await call(app, 'POST', `/api/users/${me.id}/reset-password`, { cookie })
  expect(res.status).toBe(400)
  expect((await res.json()).error.code).toBe('CANNOT_RESET_SELF')
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(200)
})

// SAK-22: a student's temporary password only goes to their own email (Aktifkan akun login, Kirim ulang), never on screen
test('Admin Sistem cannot reset a student-only account, and is pointed to Kirim ulang', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const student = await createUser({ roles: ['mahasiswa'] })
  const before = (await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, student.id)))[0]
  const res = await call(app, 'POST', `/api/users/${student.id}/reset-password`, { cookie: admin })
  expect(res.status).toBe(409)
  const body = await res.json()
  expect(body.error.code).toBe('STUDENT_PASSWORD_BY_EMAIL')
  expect(body.error.message).toContain('Kirim ulang')
  expect(JSON.stringify(body)).not.toContain('temporaryPassword')
  expect((await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, student.id)))[0]).toEqual(before)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'user.password_reset'))).toHaveLength(0)
})

test('a student who is also a pegawai can still be reset', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const both = await createUser({ roles: ['mahasiswa', 'dosen'] })
  const res = await call(app, 'POST', `/api/users/${both.id}/reset-password`, { cookie: admin })
  expect(res.status).toBe(200)
  expect((await res.json()).temporaryPassword).toEqual(expect.any(String))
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
  expect(defined((await db.select().from(users).where(eq(users.id, dosen.id)))[0]).isActive).toBe(true)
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

// SAK-86: students are made on the Mahasiswa page; Pengguna gives only pegawai roles, and Atur Peran keeps a student role
// only on an account that already has it
test('Tambah Pengguna takes only pegawai roles; Atur Peran adds no student role but keeps one already there (SAK-86)', async () => {
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  for (const role of ['mahasiswa', 'calon_mahasiswa']) {
    const res = await call(app, 'POST', '/api/users', { cookie: admin, json: { name: 'Ayu', email: `${role}@spi.test`, roles: [role] } })
    expect(res.status, role).toBe(422)
  }
  const pegawai = await createUser({ roles: ['dosen'] })
  const added = await call(app, 'PUT', `/api/users/${pegawai.id}/roles`, { cookie: admin, json: { roles: ['dosen', 'mahasiswa'] } })
  expect([added.status, (await added.json()).error?.code]).toEqual([422, 'STUDENT_ROLE_ELSEWHERE'])
  const student = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const kept = await call(app, 'PUT', `/api/users/${student.userId}/roles`, { cookie: admin, json: { roles: ['mahasiswa', 'dosen'] } })
  expect([kept.status, (await kept.json()).roles]).toEqual([200, ['dosen', 'mahasiswa']])
})
