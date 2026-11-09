import { randomUUID } from 'node:crypto'
import * as Sentry from '@sentry/node'
import { env } from '../env.ts'
import { logger } from './logger.ts'

/**
 * Email through Gmail, as the one Google account that signed in with `pnpm gmail:auth` (SPI's Gmail). The scope is
 * gmail.send only: the server can send as that account but can't read its mail. Plain fetch against the REST API,
 * like google-drive.ts, with the same OAuth client and its own refresh token.
 */
export type Mail = { to: string; subject: string; text: string; html: string }
export type Mailer = {
  send(mail: Mail): Promise<void>
  /** Uses the sign-in once: Google drops a refresh token left unused for six months */
  ping(): Promise<void>
}
export type GmailConfig = { clientId: string; clientSecret: string; refreshToken: string }

const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send'
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
// Plain ASCII as is; anything else as a MIME encoded word
const headerText = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`)

/** An RFC 5322 message with a plain-text and an HTML part, both UTF-8. Gmail fills in From, Date and Message-ID. */
export function mimeMessage(mail: Mail): string {
  // The address goes into a header: a line break would let it add headers of its own
  if (/[\r\n]/.test(mail.to)) throw new Error('mail recipient contains a line break')
  const boundary = `part-${randomUUID()}`
  const part = (type: string, body: string) => [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', b64(body).replace(/.{76}(?=.)/g, '$&\r\n')]
  return [
    `To: ${mail.to}`,
    `Subject: ${headerText(mail.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    ...part('text/plain', mail.text),
    ...part('text/html', mail.html),
    `--${boundary}--`,
    '',
  ].join('\r\n')
}

export function createGmail(config: GmailConfig, fetchImpl: typeof fetch = fetch, { timeoutMs = 15_000 } = {}): Mailer {
  let token: { value: string; expiresAt: number } | null = null

  // Logs Google's error code only, never the message: it holds a password
  const call = async (step: string, url: string, init: RequestInit): Promise<Response> => {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }).catch((err: unknown) => {
      logger.error({ step, err }, 'gmail unreachable')
      throw new Error('Gmail tidak bisa dihubungi')
    })
    if (res.ok) return res
    const body = (await res.json().catch(() => ({}))) as { error?: string | { status?: string } }
    const reason = typeof body.error === 'string' ? body.error : body.error?.status
    logger.error({ step, status: res.status, reason }, 'gmail request failed')
    // A refusal won't pass on its own: someone has to run gmail:auth again, or fix the Cloud project
    if (res.status < 500 && res.status !== 429) Sentry.captureMessage(`Gmail refused ${step}: ${reason ?? res.status}`, 'error')
    throw new Error(`Gmail menolak ${step}`)
  }

  const accessToken = async (): Promise<string> => {
    // A minute's margin, so a token never runs out between this check and Google receiving the request
    if (token && token.expiresAt - 60_000 > Date.now()) return token.value
    const body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, refresh_token: config.refreshToken, grant_type: 'refresh_token' })
    const t = (await (await call('token', 'https://oauth2.googleapis.com/token', { method: 'POST', body })).json()) as { access_token: string; expires_in: number }
    token = { value: t.access_token, expiresAt: Date.now() + t.expires_in * 1000 }
    return token.value
  }

  return {
    async send(mail) {
      const raw = Buffer.from(mimeMessage(mail), 'utf8').toString('base64url')
      await call('send', SEND_URL, { method: 'POST', headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }) })
    },
    async ping() {
      token = null
      await accessToken()
    },
  }
}

let shared: Mailer | undefined
/** The one Gmail client for this process, so the access token is reused; null until GMAIL_REFRESH_TOKEN is set */
export function getMailer(): Mailer | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GMAIL_REFRESH_TOKEN) return null
  return (shared ??= createGmail({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, refreshToken: env.GMAIL_REFRESH_TOKEN }))
}
