import { randomUUID } from 'node:crypto'
import { env } from '../env.ts'
import { logger } from './logger.ts'
import { GOOGLE_TOKEN_URL, googleAccessToken } from './google-token.ts'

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
type GmailConfig = { clientId: string; clientSecret: string; refreshToken: string }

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
  // Logs Google's error code only, never the message: it holds a password
  // Each call is one log line (`external call`, with its step, status and time), never the address or the message
  const call = async (step: string, url: string, init: RequestInit): Promise<Response> => {
    const start = performance.now()
    const ms = () => Math.round(performance.now() - start)
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }).catch((err: unknown) => {
      // A warning: a network fault passes on its own, and the sender is told the email didn't go
      logger.warn({ service: 'gmail', step, ms: ms(), err }, 'gmail unreachable')
      throw new Error('Gmail tidak bisa dihubungi')
    })
    logger.info({ service: 'gmail', step, status: res.status, ms: ms() }, 'external call')
    if (res.ok) return res
    const body = (await res.json().catch(() => ({}))) as { error?: string | { status?: string } }
    const reason = typeof body.error === 'string' ? body.error : body.error?.status
    // A refusal won't pass on its own: someone has to run gmail:auth again, or fix the Cloud project. An error line, so a Sentry issue
    if (res.status < 500 && res.status !== 429) logger.error({ service: 'gmail', step, status: res.status, reason }, `Gmail refused ${step}: ${reason ?? res.status}`)
    else logger.warn({ service: 'gmail', step, status: res.status, reason }, 'gmail request failed')
    throw new Error(`Gmail menolak ${step}`)
  }

  const token = googleAccessToken(config, (body) => call('token', GOOGLE_TOKEN_URL, { method: 'POST', body }))

  return {
    async send(mail) {
      const raw = Buffer.from(mimeMessage(mail), 'utf8').toString('base64url')
      await call('send', SEND_URL, { method: 'POST', headers: { Authorization: `Bearer ${await token.get()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }) })
    },
    async ping() {
      token.forget()
      await token.get()
    },
  }
}

let shared: Mailer | undefined
/** The one Gmail client for this process, so the access token is reused; null until GMAIL_REFRESH_TOKEN is set */
export function getMailer(): Mailer | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GMAIL_REFRESH_TOKEN) return null
  return (shared ??= createGmail({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, refreshToken: env.GMAIL_REFRESH_TOKEN }))
}
