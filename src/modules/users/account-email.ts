import { env } from '../../env.ts'
import { getMailer } from '../../lib/gmail.ts'
import type { Mail } from '../../lib/gmail.ts'
import { logger } from '../../lib/logger.ts'
import { formatWaktu } from '../../lib/time.ts'

export const EMAIL_STATUSES = ['sent', 'failed', 'not_configured', 'not_requested'] as const
export type EmailStatus = (typeof EMAIL_STATUSES)[number]

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

type Account = { name: string; email: string; temporaryPassword: string; loginUrl: string }

// The words that differ between a pegawai's new account, a reset by Admin Sistem and a student's Aktifkan akun login
type Copy = { subject: string; intro: string; idLabel: string; idValue: (a: Account) => string; expiry: string; notYou: string; from: string }
const PEGAWAI: Copy = {
  subject: 'Akun SPI Portal Anda sudah dibuat',
  intro: 'Akun SPI Portal Anda sudah dibuat. Masuk pertama kali dengan data berikut:',
  idLabel: 'Email',
  idValue: (a) => a.email,
  expiry: 'Setelah masuk, Anda akan diminta membuat kata sandi baru. Kata sandi sementara ini tidak berlaku lagi setelah itu.',
  notYou: 'Bila Anda tidak bekerja di SPI Bali, abaikan email ini dan balas untuk memberi tahu kami.',
  from: 'Admin Sistem SPI Bali',
}
/** Reset Kata Sandi in Pengguna: the account is not new, so its owner is told what happened to their password */
export const PASSWORD_RESET: Copy = {
  ...PEGAWAI,
  subject: 'Kata sandi SPI Portal Anda direset',
  intro: 'Admin Sistem mereset kata sandi akun SPI Portal Anda, jadi kata sandi lama tidak berlaku lagi. Masuk dengan data berikut:',
  expiry: 'Kata sandi sementara ini berlaku 7 hari. Setelah masuk, Anda akan diminta membuat kata sandi baru, dan kata sandi sementara ini tidak berlaku lagi.',
  notYou: 'Bila Anda tidak meminta reset ini, balas email ini untuk memberi tahu kami.',
}

/**
 * The sign-in email for a new account or a reset password, in the shape Google Workspace and Microsoft 365 send when an
 * admin adds a user: where to sign in, the username and temporary password, that it must be changed at first sign-in,
 * and how to spot a fake.
 * Plain text plus a simple HTML version with inline styles only, no images or tracking.
 * shortcut: the password itself travels by email; a one-time set-password link would keep it out of inboxes. Switch if accounts get phished.
 */
function temporaryPasswordEmail(a: Account, c: Copy = PEGAWAI): Omit<Mail, 'to'> {
  const subject = c.subject
  const text = [
    `Halo ${a.name},`,
    '',
    c.intro,
    '',
    `Alamat: ${a.loginUrl}`,
    `${c.idLabel}: ${c.idValue(a)}`,
    `Kata sandi sementara: ${a.temporaryPassword}`,
    '',
    c.expiry,
    '',
    'Jaga keamanan akun Anda:',
    '- Jangan bagikan kata sandi ini kepada siapa pun. SPI Bali tidak pernah meminta kata sandi lewat email, telepon, atau WhatsApp.',
    `- ${c.notYou}`,
    '',
    'Ada kendala saat masuk? Balas email ini.',
    '',
    'Salam,',
    c.from,
  ].join('\n')

  const e = { name: escapeHtml(a.name), id: escapeHtml(c.idValue(a)), idLabel: escapeHtml(c.idLabel), intro: escapeHtml(c.intro), expiry: escapeHtml(c.expiry), notYou: escapeHtml(c.notYou), from: escapeHtml(c.from), password: escapeHtml(a.temporaryPassword), url: escapeHtml(a.loginUrl) }
  const p = 'margin:0 0 16px;font-size:15px;line-height:1.5;color:#1f2937'
  const label = 'padding:4px 12px 4px 0;font-size:14px;color:#6b7280;white-space:nowrap'
  const html = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${subject}</title></head>
<body style="margin:0;padding:24px 16px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:8px;padding:28px 24px">
<p style="margin:0 0 20px;font-size:13px;font-weight:600;letter-spacing:.04em;color:#173a6b">SPI PORTAL</p>
<p style="${p}">Halo ${e.name},</p>
<p style="${p}">${e.intro}</p>
<table role="presentation" style="margin:0 0 20px;border-collapse:collapse">
<tr><td style="${label}">${e.idLabel}</td><td style="padding:4px 0;font-size:15px;color:#1f2937">${e.id}</td></tr>
<tr><td style="${label}">Kata sandi sementara</td><td style="padding:4px 0"><code style="font-family:Menlo,Consolas,monospace;font-size:16px;background:#f3f4f6;border-radius:4px;padding:4px 8px;color:#111827">${e.password}</code></td></tr>
</table>
<p style="margin:0 0 20px"><a href="${e.url}" style="display:inline-block;background:#173a6b;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;border-radius:6px;padding:10px 18px">Masuk ke SPI Portal</a></p>
<p style="${p}">${e.expiry}</p>
<p style="margin:0 0 8px;font-size:14px;font-weight:600;color:#1f2937">Jaga keamanan akun Anda</p>
<ul style="margin:0 0 16px;padding-left:20px;font-size:14px;line-height:1.5;color:#374151">
<li>Jangan bagikan kata sandi ini kepada siapa pun. SPI Bali tidak pernah meminta kata sandi lewat email, telepon, atau WhatsApp.</li>
<li>${e.notYou}</li>
</ul>
<p style="${p}">Ada kendala saat masuk? Balas email ini.</p>
<p style="margin:0;font-size:15px;line-height:1.5;color:#1f2937">Salam,<br>${e.from}</p>
<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#9ca3af">Tombol tidak bisa diklik? Buka ${e.url}</p>
</div>
</body></html>`
  return { subject, text, html }
}

/**
 * Emails a temporary password, a new account's or a reset's, to the account's own address. Never throws: the password is
 * saved either way, and the admin still sees it once, so a failed email only means handing it over by hand.
 */
export async function emailTemporaryPassword(account: { userId: string; name: string; email: string }, temporaryPassword: string, copy: Copy = PEGAWAI): Promise<EmailStatus> {
  const mailer = getMailer()
  if (!mailer) return 'not_configured'
  try {
    await mailer.send({ to: account.email, ...temporaryPasswordEmail({ ...account, temporaryPassword, loginUrl: `${env.APP_ORIGIN}/login` }, copy) })
    logger.info({ userId: account.userId }, 'temporary password emailed')
    return 'sent'
  } catch (err) {
    logger.warn({ userId: account.userId, err }, 'temporary password email not sent')
    return 'failed'
  }
}

/** A student's Aktifkan akun login email: they log in with their NIM (when they have one) or this email, within 7 days */
export function studentPasswordEmail(a: Account & { nim: string | null }): Omit<Mail, 'to'> {
  return temporaryPasswordEmail(a, {
    subject: 'Akun SPI Portal Anda sudah aktif',
    intro: 'Akun SPI Portal Anda sudah aktif. Masuk pertama kali dengan data berikut:',
    idLabel: a.nim ? 'NIM atau email' : 'Email',
    idValue: () => (a.nim ? `${a.nim} atau ${a.email}` : a.email),
    expiry: 'Kata sandi sementara ini berlaku 7 hari. Setelah masuk, Anda akan diminta membuat kata sandi baru, dan kata sandi sementara ini tidak berlaku lagi.',
    notYou: 'Bila Anda bukan mahasiswa SPI Bali, abaikan email ini dan balas untuk memberi tahu kami.',
    from: 'Bagian Akademik SPI Bali',
  })
}

/**
 * To the old address when staff change the email of an account whose password its owner chose (SAK-71, owner
 * 2026-12-13): a password sent to the new address would take the account over, so its owner hears of it. The new
 * address stays out of it.
 */
function emailChangedEmail(a: { name: string; changedAt: Date }): Omit<Mail, 'to'> {
  const subject = 'Email akun SPI Portal Anda diganti'
  const lines = [
    `Email akun SPI Portal Anda diganti oleh petugas SPI Bali pada ${formatWaktu(a.changedAt)} WITA. Alamat ini tidak lagi dipakai untuk akun Anda.`,
    'Bila Anda yang memintanya, abaikan email ini.',
    'Bila Anda tidak memintanya, segera hubungi Bagian Akademik SPI Bali atau balas email ini.',
  ]
  const text = [`Halo ${a.name},`, '', ...lines.flatMap((l) => [l, '']), 'Salam,', 'SPI Bali'].join('\n')
  const p = 'margin:0 0 16px;font-size:15px;line-height:1.5;color:#1f2937'
  const html = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${subject}</title></head>
<body style="margin:0;padding:24px 16px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:8px;padding:28px 24px">
<p style="margin:0 0 20px;font-size:13px;font-weight:600;letter-spacing:.04em;color:#173a6b">SPI PORTAL</p>
<p style="${p}">Halo ${escapeHtml(a.name)},</p>
${lines.map((l) => `<p style="${p}">${escapeHtml(l)}</p>`).join('\n')}
<p style="margin:0;font-size:15px;line-height:1.5;color:#1f2937">Salam,<br>SPI Bali</p>
</div>
</body></html>`
  return { subject, text, html }
}

export type OldAddressNotice = { userId: string; name: string; oldEmail: string; changedAt: Date }

/** Sends the notice after the change committed. Never throws: the change stands either way, and a failure is logged */
export async function noticeOldAddress(n: OldAddressNotice): Promise<void> {
  const mailer = getMailer()
  if (!mailer) return
  try {
    await mailer.send({ to: n.oldEmail, ...emailChangedEmail(n) })
    logger.info({ userId: n.userId }, 'email change told to the old address')
  } catch (err) {
    logger.warn({ userId: n.userId, err }, 'email change notice not sent')
  }
}
