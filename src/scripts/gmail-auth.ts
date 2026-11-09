// One-time Google sign-in for sending email: run `pnpm gmail:auth --to <your email>` on a computer with a browser, sign
// in with SPI's Gmail account, and put the printed refresh token in the API's Coolify variables as GMAIL_REFRESH_TOKEN.
// Uses the same OAuth client as drive:auth (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET). See deploy/README.md, Email.
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createGmail } from '../lib/gmail.ts'
import { googleSignIn, grants, oauthClient } from './drive-auth.ts'

// Send only: the server can send as the account but can't read, delete or search its mail
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send'

if (import.meta.main) {
  const { values } = parseArgs({ options: { to: { type: 'string' } } })
  if (!values.to || !z.email().safeParse(values.to).success) {
    console.error('Penggunaan: pnpm gmail:auth --to <email Anda, untuk email tes>')
    process.exit(1)
  }
  const { clientId, clientSecret } = oauthClient()
  const tokens = await googleSignIn(GMAIL_SCOPE, 'akun Gmail SPI yang akan mengirim email')
  if (!grants(tokens.scope, GMAIL_SCOPE)) {
    console.error('Izin mengirim email tidak dicentang saat login. Jalankan lagi dan centang izin Gmail.')
    process.exit(1)
  }
  // Proves the sign-in end to end before it goes on the server
  try {
    const text = 'Tes kirim email dari SPI Portal. Bila email ini sampai, pengiriman kata sandi sementara sudah siap. Email ini boleh dihapus.'
    await createGmail({ clientId, clientSecret, refreshToken: tokens.refreshToken }).send({ to: values.to, subject: 'Tes kirim email SPI Portal', text, html: `<p>${text}</p>` })
  } catch (err) {
    console.error(`Login berhasil, tetapi tes kirim email gagal: ${(err as Error).message}`)
    process.exit(1)
  }
  console.log(`\nEmail tes dikirim ke ${values.to}. Tambahkan ke Environment Variables resource API di Coolify (rahasia, jangan dibagikan):\n`)
  console.log(`GMAIL_REFRESH_TOKEN=${tokens.refreshToken}\n`)
}
