import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { env } from '../src/env.ts'
import { firstRow } from '../src/lib/rows.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { fakeMail } from './fake-mail.ts'
import { call, cookieFor, createUser, loginAs } from './helpers.ts'

const app = createApp()
const reset = async (id: string, json?: Record<string, unknown>) =>
  call(app, 'POST', `/api/users/${id}/reset-password`, { cookie: await cookieFor(app, 'admin_sistem'), json })
const audits = async () => db.select().from(auditLogs).where(eq(auditLogs.action, 'user.password_reset'))

test('a reset with the email ticked sends the new password to the account own address', async () => {
  const user = await createUser({ roles: ['dosen'] })
  const res = await reset(user.id, { sendEmail: true })
  expect(res.status).toBe(200)
  const { temporaryPassword, emailStatus } = await res.json()
  expect(emailStatus).toBe('sent')
  expect(fakeMail.sent).toHaveLength(1)
  const mail = firstRow(fakeMail.sent)
  expect(mail.to).toBe(user.email)
  // A reset, not a new account
  expect(mail.subject).toBe('Kata sandi SPI Portal Anda direset')
  expect(mail.text).not.toContain('sudah dibuat')
  for (const part of [mail.text, mail.html]) {
    expect(part).toContain(temporaryPassword)
    expect(part).toContain(`${env.APP_ORIGIN}/login`)
    expect(part).toContain('berlaku 7 hari')
  }
  expect(await loginAs(app, { email: user.email, password: temporaryPassword })).toBeTruthy()
  // The audit row says where the password went, never the password
  const rows = await audits()
  expect(rows).toEqual([expect.objectContaining({ entityId: user.id, after: { email: user.email } })])
  expect(JSON.stringify(rows)).not.toContain(temporaryPassword)
})

test('a reset without the email sends nothing, also from a web release that sends no choice yet', async () => {
  const user = await createUser({ roles: ['dosen'] })
  for (const json of [{ sendEmail: false }, {}, undefined]) {
    const res = await reset(user.id, json)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ temporaryPassword: expect.any(String), emailStatus: 'not_requested' })
  }
  expect(fakeMail.sent).toHaveLength(0)
  expect((await audits()).map((a) => a.after)).toEqual([null, null, null])
})

test('a failed or unconfigured email still resets, and the admin has the password to hand over', async () => {
  const user = await createUser({ roles: ['dosen'] })
  fakeMail.fail = true
  const failed = await (await reset(user.id, { sendEmail: true })).json()
  expect(failed.emailStatus).toBe('failed')
  expect(await loginAs(app, { email: user.email, password: failed.temporaryPassword })).toBeTruthy()

  fakeMail.fail = false
  fakeMail.configured = false
  const off = await (await reset(user.id, { sendEmail: true })).json()
  expect(off.emailStatus).toBe('not_configured')
  expect(await loginAs(app, { email: user.email, password: off.temporaryPassword })).toBeTruthy()
  expect(fakeMail.sent).toHaveLength(0)
  // Nothing was tried without Gmail, so that reset names no address
  expect((await audits()).map((a) => a.after)).toEqual([{ email: user.email }, null])
})

test('an account without an email is refused before its password changes', async () => {
  const user = await createUser({ roles: ['dosen'] })
  await db.update(users).set({ email: null }).where(eq(users.id, user.id))
  const hash = async () => firstRow(await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, user.id))).hash
  const before = await hash()
  const res = await reset(user.id, { sendEmail: true })
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('NO_EMAIL')
  expect(await hash()).toBe(before)
  expect((await reset(user.id, { sendEmail: false })).status).toBe(200)
})

test('a student-only account is refused with the email ticked too: its password goes through Aktifkan akun login', async () => {
  const student = await createUser({ roles: ['mahasiswa'] })
  const res = await reset(student.id, { sendEmail: true })
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('STUDENT_PASSWORD_BY_EMAIL')
  expect(fakeMail.sent).toHaveLength(0)
})
