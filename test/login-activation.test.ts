import { eq, inArray } from 'drizzle-orm'
import { sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { UNUSABLE_PASSWORD_HASH, hashPassword } from '../src/lib/passwords.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { userRoles, users } from '../src/modules/auth/schema.ts'
import { call, cookieFor, makeStudent, ownerDb } from './helpers.ts'
import { fakeMail } from './fake-mail.ts'
import { firstRow } from '../src/lib/rows.ts'

// While set, runs each time a temporary password is made, so a test can look at the database at that moment
const probe = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }))
vi.mock('../src/lib/passwords.ts', async (original) => {
  const real = await original<typeof import('../src/lib/passwords.ts')>()
  return { ...real, newTemporaryPassword: async () => { await probe.run?.(); return real.newTemporaryPassword() } }
})

const app = createApp()
const PREVIEW = '/api/students/login-activation/preview'
const APPLY = '/api/students/login-activation'

// A student as the system makes one: no usable password yet (Belum aktif)
async function fresh(nim: string, email: string | null = `${nim.toLowerCase()}@mail.test`, more: Partial<Parameters<typeof makeStudent>[0]> = {}) {
  const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', intakeYear: 2031, ...more })
  await db.update(users).set({ passwordHash: UNUSABLE_PASSWORD_HASH, mustChangePassword: true, email }).where(eq(users.id, s.userId))
  return s
}
const send = async (ids: string[], resend = false, cookie?: string) =>
  call(app, 'POST', APPLY, { cookie: cookie ?? (await cookieFor(app)), json: { target: { ids }, resend } })
const preview = async (ids: string[], resend = false) =>
  (await call(app, 'POST', PREVIEW, { cookie: await cookieFor(app), json: { target: { ids }, resend } })).json()
const passwordIn = (to: string) => {
  const mail = fakeMail.sent.filter((m) => m.to === to).at(-1)
  return mail?.text.match(/Kata sandi sementara: (\S+)/)?.[1]
}
const login = (identifier: string, password: string) => call(app, 'POST', '/api/auth/login', { json: { identifier, password } })
const code = async (res: Response) => [res.status, (await res.json()).error?.code]
const stateOf = async (nim: string) =>
  (await (await call(app, 'GET', `/api/students?search=${nim}`, { cookie: await cookieFor(app) })).json()).items[0].loginState

test('activates a kelas: one temporary password per account, emailed to its own address, and the student can log in with it', async () => {
  const [a, b] = [await fresh('31FBS1001'), await fresh('31FBS1002')]
  const res = await send([a.profileId, b.profileId])
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ sent: 2, failed: [], skipped: [] })
  expect(fakeMail.sent.map((m) => m.to).sort()).toEqual(['31fbs1001@mail.test', '31fbs1002@mail.test'])
  const pw = passwordIn('31fbs1001@mail.test')!
  const mail = fakeMail.sent.find((m) => m.to === '31fbs1001@mail.test')!
  expect(mail.subject).toBe('Akun SPI Portal Anda sudah aktif')
  expect(mail.text).toContain('NIM atau email: 31FBS1001 atau 31fbs1001@mail.test')
  expect(mail.text).toContain('berlaku 7 hari')
  expect(mail.text).toContain('Bila Anda bukan mahasiswa SPI Bali')
  expect(mail.html).toContain('31FBS1001 atau 31fbs1001@mail.test')
  const ok = await login('31FBS1001', pw)
  expect(ok.status).toBe(200)
  const me = await (await call(app, 'GET', '/api/auth/me', { cookie: ok.headers.get('set-cookie')!.split(';')[0] })).json()
  expect(me.mustChangePassword).toBe(true)
  expect(await stateOf('31FBS1001')).toBe('menunggu')
  const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.login_activated'))
  expect(audit.map((r) => r.entityId).sort()).toEqual([a.userId, b.userId].sort())
  expect(JSON.stringify(audit)).not.toContain(pw)
})

test('skips, by name, no email, already aktif, left SPI, pegawai, and waiting unless kirim ulang', async () => {
  const noEmail = await fresh('31FBS1001', null)
  const aktif = await fresh('31FBS1002')
  await db.update(users).set({ mustChangePassword: false, passwordHash: await hashPassword('milik-sendiri-1') }).where(eq(users.id, aktif.userId))
  const left = await fresh('31FBS1003', '31fbs1003@mail.test', { status: 'keluar' })
  const pegawai = await fresh('31FBS1004')
  await db.insert(userRoles).values({ userId: pegawai.userId, role: 'dosen' })
  const waiting = await fresh('31FBS1005')
  expect((await send([waiting.profileId])).status).toBe(200)
  fakeMail.reset()
  const aktifHash = firstRow(await db.select({ h: users.passwordHash }).from(users).where(eq(users.id, aktif.userId)))
  const ids = [noEmail, aktif, left, pegawai, waiting].map((s) => s.profileId)
  const p = await preview(ids)
  expect(p.sending).toBe(0)
  expect(p.skipped.map((s: { reason: string }) => s.reason).sort()).toEqual(['ALREADY_ACTIVE', 'LEFT_SPI', 'NO_EMAIL', 'PEGAWAI', 'WAITING'])
  expect(p.skipped.find((s: { reason: string }) => s.reason === 'NO_EMAIL')).toMatchObject({ nim: '31FBS1001' })
  expect(await (await send(ids)).json()).toMatchObject({ sent: 0 })
  expect(fakeMail.sent).toEqual([])
  const after = firstRow(await db.select({ h: users.passwordHash }).from(users).where(eq(users.id, aktif.userId)))
  expect(after.h).toBe(aktifHash.h)
})

test('kirim ulang gives a waiting or expired account a new password and the old one stops working', async () => {
  const s = await fresh('31FBS1001')
  await send([s.profileId])
  const first = passwordIn('31fbs1001@mail.test')!
  await db.update(users).set({ passwordSetAt: new Date(Date.now() - 8 * 24 * 3600_000) }).where(eq(users.id, s.userId))
  expect(await stateOf('31FBS1001')).toBe('kedaluwarsa')
  const p = await preview([s.profileId])
  expect(p.skipped).toMatchObject([{ reason: 'WAITING' }])
  expect(p.skipped[0].message).toContain('Kirim ulang')
  expect(await (await send([s.profileId], true)).json()).toMatchObject({ sent: 1 })
  const second = passwordIn('31fbs1001@mail.test')!
  expect(second).not.toBe(first)
  expect(await code(await login('31FBS1001', first))).toEqual([401, 'INVALID_CREDENTIALS'])
  expect((await login('31FBS1001', second)).status).toBe(200)
  expect((await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.login_resent'))).length).toBe(1)
})

test('a student with two programs gets one email', async () => {
  const d1 = await fresh('31FBS1001', '31fbs1001@mail.test', { status: 'naik_program' })
  const d2 = await makeStudent({ nim: '31FBS1001', userId: d1.userId, jurusan: 'FBS', level: 'd2', intakeYear: 2031 })
  expect(await preview([d1.profileId, d2.profileId])).toMatchObject({ sending: 1, skipped: [] })
  expect(await (await send([d1.profileId, d2.profileId])).json()).toMatchObject({ sent: 1 })
  expect(fakeMail.sent.length).toBe(1)
})

test('over 100 accounts: the preview says so and the apply changes nothing', async () => {
  const made = []
  for (let i = 0; i < 101; i++) made.push(await fresh(`31FBS${String(2000 + i)}`))
  const ids = made.map((s) => s.profileId)
  expect(await preview(ids)).toMatchObject({ sending: 101, tooMany: true, limit: 100 })
  expect(await code(await send(ids))).toEqual([400, 'TOO_MANY_ACCOUNTS'])
  expect(fakeMail.sent).toEqual([])
  const hashes = await db.select({ h: users.passwordHash }).from(users).where(inArray(users.id, made.map((s) => s.userId)))
  expect(hashes.every((r) => r.h === UNUSABLE_PASSWORD_HASH)).toBe(true)
}, 60_000)

test('no Gmail: the preview says so and the apply refuses', async () => {
  const s = await fresh('31FBS1001')
  fakeMail.configured = false
  expect(await preview([s.profileId])).toMatchObject({ sending: 1, mailConfigured: false })
  expect(await code(await send([s.profileId]))).toEqual([409, 'MAIL_NOT_CONFIGURED'])
  expect(await stateOf('31FBS1001')).toBe('belum_aktif')
})

test('a failed email leaves that student waiting and the others activated', async () => {
  const s = await fresh('31FBS1001')
  fakeMail.fail = true
  const r = await (await send([s.profileId])).json()
  expect(r).toMatchObject({ sent: 0, failed: [{ nim: '31FBS1001', reason: 'SEND_FAILED' }] })
  expect(await stateOf('31FBS1001')).toBe('menunggu')
})

test('only Staf Akademik', async () => {
  const s = await fresh('31FBS1001')
  for (const role of ['dosen', 'admin_sistem'] as const) {
    expect((await send([s.profileId], false, await cookieFor(app, role))).status).toBe(403)
  }
})

test('a switched-off account is skipped, not emailed a password it cannot use', async () => {
  const s = await fresh('31FBS1001')
  await db.update(users).set({ isActive: false }).where(eq(users.id, s.userId))
  expect((await preview([s.profileId])).skipped).toMatchObject([{ reason: 'INACTIVE' }])
  expect(await (await send([s.profileId])).json()).toMatchObject({ sent: 0 })
  expect(fakeMail.sent).toEqual([])
  expect(await stateOf('31FBS1001')).toBe('belum_aktif')
})

test('Gmail that cannot be reached is found before any password changes', async () => {
  const s = await fresh('31FBS1001')
  await send([s.profileId])
  const first = passwordIn('31fbs1001@mail.test')!
  fakeMail.pingFails = true
  expect(await code(await send([s.profileId], true))).toEqual([503, 'MAIL_UNREACHABLE'])
  expect((await login('31FBS1001', first)).status).toBe(200)
})

test('when sends keep failing the rest are not tried, and those students stay waiting', async () => {
  const made = []
  for (let i = 0; i < 6; i++) made.push(await fresh(`31FBS${1001 + i}`))
  let tried = 0
  fakeMail.fail = true
  fakeMail.beforeSend = async () => { tried++ }
  const r = await (await send(made.map((s) => s.profileId))).json()
  expect(r.sent).toBe(0)
  expect(r.failed.map((f: { reason: string }) => f.reason)).toEqual(Array(6).fill('SEND_FAILED'))
  expect(tried).toBe(3)
})

test('one failed email leaves the others activated', async () => {
  const [a, b] = [await fresh('31FBS1001'), await fresh('31FBS1002')]
  fakeMail.beforeSend = async (m) => { fakeMail.fail = m.to === '31fbs1001@mail.test' }
  const r = await (await send([a.profileId, b.profileId])).json()
  expect(r).toMatchObject({ sent: 1, sentIds: [b.profileId], failed: [{ nim: '31FBS1001', reason: 'SEND_FAILED' }] })
})

test('a password replaced while the emails go out is not mailed', async () => {
  const [a, b] = [await fresh('31FBS1001'), await fresh('31FBS1002')]
  // As the first email goes out (accounts go in id order), Admin Sistem or another run gives the other student another password
  const other = new Map([['31fbs1001@mail.test', b], ['31fbs1002@mail.test', a]])
  let replaced = ''
  fakeMail.beforeSend = async (m) => {
    if (replaced) return
    replaced = m.to === '31fbs1001@mail.test' ? '31FBS1002' : '31FBS1001'
    await db.update(users).set({ passwordHash: await hashPassword('lain-sama-sekali-1') }).where(eq(users.id, other.get(m.to)!.userId))
  }
  const r = await (await send([a.profileId, b.profileId])).json()
  expect(r.sent).toBe(1)
  expect(r.failed).toMatchObject([{ nim: replaced, reason: 'PASSWORD_CHANGED' }])
  expect(fakeMail.sent.map((m) => m.to)).not.toContain(`${replaced.toLowerCase()}@mail.test`)
})

test('kirim ulang ends the session the student still holds', async () => {
  const s = await fresh('31FBS1001')
  await send([s.profileId])
  const cookie = (await login('31FBS1001', passwordIn('31fbs1001@mail.test')!)).headers.get('set-cookie')!.split(';')[0]
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(200)
  await send([s.profileId], true)
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(401)
})

test('passwords are made before the students are locked, so a long run never holds them up', async () => {
  const [a, b] = [await fresh('31FBS1001'), await fresh('31FBS1002')]
  const locked: string[] = []
  probe.run = async () => {
    for (const s of [a, b]) {
      await ownerDb.execute(sql`select 1 from users where id = ${s.userId} for update nowait`).catch(() => locked.push(s.userId))
      await ownerDb.execute(sql`select 1 from student_profiles where id = ${s.profileId} for update nowait`).catch(() => locked.push(s.profileId))
    }
  }
  try {
    expect(await (await send([a.profileId, b.profileId])).json()).toMatchObject({ sent: 2 })
  } finally {
    probe.run = null
  }
  expect(locked).toEqual([])
})

// SAK-71: a student who forgot the password they chose gets a new temporary one by email, when Staf picks that student
// alone with Kirim ulang; a run over several never replaces a password a student chose
test('kirim ulang for one aktif student sends a new temporary password and ends their sessions; with others it skips them', async () => {
  const aktif = await fresh('31FBS1002')
  await db.update(users).set({ mustChangePassword: false, passwordHash: await hashPassword('milik-sendiri-1') }).where(eq(users.id, aktif.userId))
  const other = await fresh('31FBS1003')
  const session = (await login('31FBS1002', 'milik-sendiri-1')).headers.get('set-cookie')!.split(';')[0]

  // Several picked: the chosen password stays
  expect((await preview([aktif.profileId, other.profileId], true)).skipped.map((s: { reason: string }) => s.reason)).toEqual(['ALREADY_ACTIVE'])
  // Alone, without Kirim ulang: skipped too
  expect((await preview([aktif.profileId])).skipped.map((s: { reason: string }) => s.reason)).toEqual(['ALREADY_ACTIVE'])
  expect(await preview([aktif.profileId], true)).toMatchObject({ sending: 1, skipped: [] })
  // A filter that happens to match only them is still a run over a filter, not a student picked alone
  const byFilter = await (await call(app, 'POST', PREVIEW, { cookie: await cookieFor(app), json: { target: { filter: { search: '31FBS1002' } }, resend: true } })).json()
  expect(byFilter.skipped.map((s: { reason: string }) => s.reason)).toEqual(['ALREADY_ACTIVE'])

  const res = await send([aktif.profileId], true)
  expect(await res.json()).toMatchObject({ sent: 1, failed: [], skipped: [] })
  const pw = passwordIn('31fbs1002@mail.test')!
  expect((await login('31FBS1002', 'milik-sendiri-1')).status).toBe(401)
  expect((await login('31FBS1002', pw)).status).toBe(200)
  expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(401)
  expect(await stateOf('31FBS1002')).toBe('menunggu')
  const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.login_resent'))
  expect(audit.map((r) => r.entityId)).toEqual([aktif.userId])
})

// SAK-72: a temporary password sent to a wrong address must stop working once the address is corrected
test('correcting the email of an account waiting on its temporary password ends that password and its sessions', async () => {
  for (const [nim, via] of [['31FBS1006', 'student'], ['31FBS1007', 'pengguna']] as const) {
    const s = await fresh(nim, `salah-${nim.toLowerCase()}@mail.test`)
    expect((await send([s.profileId])).status).toBe(200)
    const pw = passwordIn(`salah-${nim.toLowerCase()}@mail.test`)!
    const session = (await login(nim, pw)).headers.get('set-cookie')!.split(';')[0]
    const email = `${nim.toLowerCase()}@mail.test`
    const res = via === 'student'
      ? await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app), json: { email } })
      : await call(app, 'PATCH', `/api/users/${s.userId}`, { cookie: await cookieFor(app, 'admin_sistem'), json: { email } })
    expect(res.status).toBe(200)
    expect((await login(nim, pw)).status).toBe(401)
    expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(401)
    expect(await stateOf(nim)).toBe('belum_aktif')
  }
  // A password the student chose stays: only a temporary one went to the old address
  const aktif = await fresh('31FBS1008')
  await db.update(users).set({ mustChangePassword: false, passwordHash: await hashPassword('milik-sendiri-1') }).where(eq(users.id, aktif.userId))
  expect((await call(app, 'PATCH', `/api/students/${aktif.profileId}`, { cookie: await cookieFor(app), json: { email: 'baru-31fbs1008@mail.test' } })).status).toBe(200)
  expect((await login('31FBS1008', 'milik-sendiri-1')).status).toBe(200)
})

// SAK-71 (owner, 2026-12-13): each emailed password's row records the address it went to, and a changed email on an
// account with a password its owner chose is told to the old address, so a takeover by a changed email can't go unseen
test('the audit row of each emailed password records the address it went to', async () => {
  const s = await fresh('31FBS1009')
  await send([s.profileId])
  await send([s.profileId], true)
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.entityId, s.userId))
  expect(rows.filter((r) => r.action.startsWith('student.login_')).map((r) => [r.action, r.after])).toEqual([
    ['student.login_activated', { email: '31fbs1009@mail.test' }],
    ['student.login_resent', { email: '31fbs1009@mail.test' }],
  ])
})

test('a changed email on an account with a chosen password is told to the old address, from every edit path', async () => {
  const admin = await cookieFor(app, 'admin_sistem')
  const chose = async (userId: string) => db.update(users).set({ mustChangePassword: false, passwordHash: await hashPassword('milik-sendiri-1') }).where(eq(users.id, userId))
  const a = await fresh('31FBS1010', 'lama-a@mail.test')
  const b = await fresh('31FBS1011', 'lama-b@mail.test')
  const dosen = await fresh('31FBS1012', 'lama-c@mail.test')
  await db.insert(userRoles).values({ userId: dosen.userId, role: 'dosen' })
  for (const s of [a, b, dosen]) await chose(s.userId)
  // A temporary password still waiting is ended instead (SAK-72), and nobody chose anything to take over
  const waiting = await fresh('31FBS1013', 'lama-d@mail.test')
  await send([waiting.profileId])
  fakeMail.reset()
  expect((await call(app, 'PATCH', `/api/students/${a.profileId}`, { cookie: await cookieFor(app), json: { email: 'baru-a@mail.test' } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/users/${b.userId}`, { cookie: admin, json: { email: 'baru-b@mail.test' } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/employees/${dosen.userId}`, { cookie: admin, json: { email: 'baru-c@mail.test' } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${waiting.profileId}`, { cookie: await cookieFor(app), json: { email: 'baru-d@mail.test' } })).status).toBe(200)
  expect(fakeMail.sent.map((m) => m.to).sort()).toEqual(['lama-a@mail.test', 'lama-b@mail.test', 'lama-c@mail.test'])
  const mail = fakeMail.sent.find((m) => m.to === 'lama-a@mail.test')!
  expect(mail.subject).toBe('Email akun SPI Portal Anda diganti')
  expect(mail.text).toContain('Bila Anda tidak memintanya')
  // The new address stays out of the old inbox
  expect(mail.text + mail.html).not.toContain('baru-a@mail.test')
  // A failed notice never undoes the save
  fakeMail.fail = true
  const again = await call(app, 'PATCH', `/api/students/${a.profileId}`, { cookie: await cookieFor(app), json: { email: 'baru-a2@mail.test' } })
  expect(again.status).toBe(200)
})
