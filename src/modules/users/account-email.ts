import { env } from '../../env.ts'
import { getMailer } from '../../lib/gmail.ts'
import type { Mail } from '../../lib/gmail.ts'
import { logger } from '../../lib/logger.ts'

export const EMAIL_STATUSES = ['sent', 'failed', 'not_configured', 'not_requested'] as const
export type EmailStatus = (typeof EMAIL_STATUSES)[number]

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

type Account = { name: string; email: string; temporaryPassword: string; loginUrl: string }

/**
 * A new account's sign-in email, in the shape Google Workspace and Microsoft 365 send when an admin adds a user: where
 * to sign in, the username and temporary password, that it must be changed at first sign-in, and how to spot a fake.
 * Plain text plus a simple HTML version with inline styles only, no images or tracking.
 * shortcut: the password itself travels by email; a one-time set-password link would keep it out of inboxes. Switch if accounts get phished.
 */
export function temporaryPasswordEmail(a: Account): Omit<Mail, 'to'> {
  const subject = 'Akun SPI Portal Anda sudah dibuat'
  const text = [
    `Halo ${a.name},`,
    '',
    'Akun SPI Portal Anda sudah dibuat. Masuk pertama kali dengan data berikut:',
    '',
    `Alamat: ${a.loginUrl}`,
    `Email: ${a.email}`,
    `Kata sandi sementara: ${a.temporaryPassword}`,
    '',
    'Setelah masuk, Anda akan diminta membuat kata sandi baru. Kata sandi sementara ini tidak berlaku lagi setelah itu.',
    '',
    'Jaga keamanan akun Anda:',
    '- Jangan bagikan kata sandi ini kepada siapa pun. SPI Bali tidak pernah meminta kata sandi lewat email, telepon, atau WhatsApp.',
    '- Bila Anda tidak bekerja di SPI Bali, abaikan email ini dan balas untuk memberi tahu kami.',
    '',
    'Ada kendala saat masuk? Balas email ini.',
    '',
    'Salam,',
    'Admin Sistem SPI Bali',
  ].join('\n')

  const e = { name: escapeHtml(a.name), email: escapeHtml(a.email), password: escapeHtml(a.temporaryPassword), url: escapeHtml(a.loginUrl) }
  const p = 'margin:0 0 16px;font-size:15px;line-height:1.5;color:#1f2937'
  const label = 'padding:4px 12px 4px 0;font-size:14px;color:#6b7280;white-space:nowrap'
  const html = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${subject}</title></head>
<body style="margin:0;padding:24px 16px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:8px;padding:28px 24px">
<p style="margin:0 0 20px;font-size:13px;font-weight:600;letter-spacing:.04em;color:#173a6b">SPI PORTAL</p>
<p style="${p}">Halo ${e.name},</p>
<p style="${p}">Akun SPI Portal Anda sudah dibuat. Masuk pertama kali dengan data berikut:</p>
<table role="presentation" style="margin:0 0 20px;border-collapse:collapse">
<tr><td style="${label}">Email</td><td style="padding:4px 0;font-size:15px;color:#1f2937">${e.email}</td></tr>
<tr><td style="${label}">Kata sandi sementara</td><td style="padding:4px 0"><code style="font-family:Menlo,Consolas,monospace;font-size:16px;background:#f3f4f6;border-radius:4px;padding:4px 8px;color:#111827">${e.password}</code></td></tr>
</table>
<p style="margin:0 0 20px"><a href="${e.url}" style="display:inline-block;background:#173a6b;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;border-radius:6px;padding:10px 18px">Masuk ke SPI Portal</a></p>
<p style="${p}">Setelah masuk, Anda akan diminta membuat kata sandi baru. Kata sandi sementara ini tidak berlaku lagi setelah itu.</p>
<p style="margin:0 0 8px;font-size:14px;font-weight:600;color:#1f2937">Jaga keamanan akun Anda</p>
<ul style="margin:0 0 16px;padding-left:20px;font-size:14px;line-height:1.5;color:#374151">
<li>Jangan bagikan kata sandi ini kepada siapa pun. SPI Bali tidak pernah meminta kata sandi lewat email, telepon, atau WhatsApp.</li>
<li>Bila Anda tidak bekerja di SPI Bali, abaikan email ini dan balas untuk memberi tahu kami.</li>
</ul>
<p style="${p}">Ada kendala saat masuk? Balas email ini.</p>
<p style="margin:0;font-size:15px;line-height:1.5;color:#1f2937">Salam,<br>Admin Sistem SPI Bali</p>
<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#9ca3af">Tombol tidak bisa diklik? Buka ${e.url}</p>
</div>
</body></html>`
  return { subject, text, html }
}

/**
 * Emails a new account's temporary password to the account's own address. Never throws: the account exists either way,
 * and the admin still sees the password once, so a failed email only means handing it over by hand.
 */
export async function emailTemporaryPassword(account: { userId: string; name: string; email: string }, temporaryPassword: string): Promise<EmailStatus> {
  const mailer = getMailer()
  if (!mailer) return 'not_configured'
  try {
    await mailer.send({ to: account.email, ...temporaryPasswordEmail({ ...account, temporaryPassword, loginUrl: `${env.APP_ORIGIN}/login` }) })
    logger.info({ userId: account.userId }, 'temporary password emailed')
    return 'sent'
  } catch (err) {
    logger.warn({ userId: account.userId, err }, 'temporary password email not sent')
    return 'failed'
  }
}
