import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { env } from '../src/env.ts'
import { call, cookieFor, loginAs } from './helpers.ts'
import { fakeMail } from './fake-mail.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()
const create = async (body: Record<string, unknown> = {}) =>
  call(app, 'POST', '/api/employees', { cookie: await cookieFor(app, 'admin_sistem'), json: { name: 'Budi <b>Santoso</b>', email: 'Budi@SPI.test', roles: ['dosen'], ...body } })

test('creating an employee emails the temporary password to their own address', async () => {
  const res = await create()
  expect(res.status).toBe(201)
  const { temporaryPassword, emailStatus } = await res.json()
  expect(emailStatus).toBe('sent')
  expect(fakeMail.sent).toHaveLength(1)
  const mail = firstRow(fakeMail.sent)
  expect(mail.to).toBe('budi@spi.test')
  expect(mail.subject).toBe('Akun SPI Portal Anda sudah dibuat')
  for (const part of [mail.text, mail.html]) {
    expect(part).toContain(temporaryPassword)
    expect(part).toContain(`${env.APP_ORIGIN}/login`)
    expect(part).toContain('budi@spi.test')
  }
  expect(mail.text).toContain('Halo Budi <b>Santoso</b>,')
  // The name is the admin's typing: escaped in the HTML part, never markup
  expect(mail.html).toContain('Budi &#60;b&#62;Santoso&#60;/b&#62;')
  expect(mail.html).not.toContain('<b>Santoso')
  // The emailed password is the one that works
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: 'budi@spi.test', password: temporaryPassword } })).status).toBe(200)
})

test('the admin can leave the email out', async () => {
  const res = await create({ sendEmail: false })
  expect(res.status).toBe(201)
  expect((await res.json()).emailStatus).toBe('not_requested')
  expect(fakeMail.sent).toHaveLength(0)
})

test('a failed or unconfigured email still creates the account and shows the password to the admin', async () => {
  fakeMail.fail = true
  const failed = await create()
  expect(failed.status).toBe(201)
  const body = await failed.json()
  expect(body.emailStatus).toBe('failed')
  expect(await loginAs(app, { email: 'budi@spi.test', password: body.temporaryPassword })).toBeTruthy()

  fakeMail.fail = false
  fakeMail.configured = false
  const off = await create({ email: 'sari@spi.test' })
  expect(off.status).toBe(201)
  expect((await off.json()).emailStatus).toBe('not_configured')
  expect(fakeMail.sent).toHaveLength(0)
})
