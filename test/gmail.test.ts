import { expect, test } from 'vitest'
import { createGmail, mimeMessage } from '../src/lib/gmail.ts'
import { defined } from '../src/lib/test-support.ts'

const mail = { to: 'ayu@spi.test', subject: 'Akun SPI Portal Anda sudah dibuat', text: 'Halo Ayu, kata sandi: Kë7-ü', html: '<p>Halo Ayu</p>' }
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const decodePart = (mime: string, type: string) => {
  const part = mime.split(/--part-[\w-]+/).find((p) => p.includes(`Content-Type: ${type}`))!
  return Buffer.from(defined(part.split('\r\n\r\n')[1]).replace(/\s/g, ''), 'base64').toString('utf8')
}

test('the message has a plain-text and an HTML part, both UTF-8', () => {
  const mime = mimeMessage(mail)
  expect(mime).toMatch(/^To: ayu@spi\.test\r\nSubject: Akun SPI Portal Anda sudah dibuat\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/alternative; boundary="part-/)
  expect(decodePart(mime, 'text/plain')).toBe(mail.text)
  expect(decodePart(mime, 'text/html')).toBe(mail.html)
  expect(mimeMessage({ ...mail, subject: 'Kata sandi baru — SPI' })).toContain(`Subject: =?UTF-8?B?${Buffer.from('Kata sandi baru — SPI').toString('base64')}?=`)
})

test('a recipient with a line break could add headers, so it is refused', () => {
  expect(() => mimeMessage({ ...mail, to: 'ayu@spi.test\r\nBcc: x@evil.test' })).toThrow()
})

test('sending refreshes the token once and posts the raw message to Gmail', async () => {
  const calls: { url: string; headers: Headers; body: string }[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers), body: init?.body ? await new Response(init.body).text() : '' })
    return String(input).startsWith('https://oauth2.googleapis.com/token') ? json({ access_token: 'at1', expires_in: 3600 }) : json({ id: 'm1' })
  }) as typeof fetch
  const gmail = createGmail({ clientId: 'cid', clientSecret: 'secret', refreshToken: 'rt' }, fetchImpl)
  await gmail.send(mail)
  await gmail.send(mail)
  expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/token', '/gmail/v1/users/me/messages/send', '/gmail/v1/users/me/messages/send'])
  expect(new URLSearchParams(defined(calls[0]).body).get('refresh_token')).toBe('rt')
  expect(defined(calls[1]).headers.get('authorization')).toBe('Bearer at1')
  const raw = Buffer.from(JSON.parse(defined(calls[1]).body).raw, 'base64url').toString('utf8')
  expect(raw).toContain('To: ayu@spi.test')
})

test('a refused sign-in fails the send', async () => {
  const fetchImpl = (async () => json({ error: 'invalid_grant' }, 400)) as unknown as typeof fetch
  await expect(createGmail({ clientId: 'cid', clientSecret: 'secret', refreshToken: 'dead' }, fetchImpl).send(mail)).rejects.toThrow()
})
