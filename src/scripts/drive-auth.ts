// One-time Google sign-in for the laporan Drive: run `pnpm drive:auth` on a computer with a browser, sign in with the
// Google account that owns the Drive, and put the printed refresh token in the API's Coolify variables as GOOGLE_REFRESH_TOKEN.
// Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (an OAuth client of type "Desktop app") in .env. See deploy/README.md.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { env } from '../env.ts'
import { createGoogleDrive } from '../lib/google-drive.ts'

// Only the files and folders this app makes: Google needs no app review for it, and the app can't see anything else
const SCOPE = 'https://www.googleapis.com/auth/drive.file'

export const codeChallenge = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url')

// gmail-auth.ts asks for its own scope through the same sign-in
export const consentUrl = (clientId: string, redirectUri: string, state: string, challenge: string, scope = SCOPE): string =>
  `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope,
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })}`

// Google's consent screen lets the account owner untick a permission and still finish
export const grants = (granted: string | undefined, wanted: string): boolean => (granted ?? '').split(' ').includes(wanted)
export const grantsDriveFile = (scope: string | undefined): boolean => grants(scope, SCOPE)

/** The client id and secret from .env, or exits telling the owner to set them */
export function oauthClient(): { clientId: string; clientSecret: string } {
  const clientId = env.GOOGLE_CLIENT_ID
  const clientSecret = env.GOOGLE_CLIENT_SECRET
  if (!clientId || !clientSecret) {
    console.error('Isi GOOGLE_CLIENT_ID dan GOOGLE_CLIENT_SECRET di .env dulu (lihat deploy/README.md, Google Drive).')
    process.exit(1)
  }
  return { clientId, clientSecret }
}

/**
 * The browser sign-in: prints Google's consent link for `scope`, waits on a one-off local address for Google to send
 * the browser back, and trades the code for a refresh token. Exits on cancel or failure. `who` names the account to use.
 */
export async function googleSignIn(scope: string, who: string): Promise<{ refreshToken: string; scope?: string }> {
  const { clientId, clientSecret } = oauthClient()
  const state = randomUUID()
  const verifier = randomBytes(32).toString('base64url')
  let redirectUri = ''
  // Google sends the browser back to this one-off local address with a code, which is traded for the refresh token
  const code = await new Promise<string | null>((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.searchParams.get('state') !== state) {
        res.writeHead(400).end('Permintaan tidak dikenal.')
        return
      }
      const got = url.searchParams.get('code')
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(got ? 'Selesai. Kembali ke terminal.' : 'Login dibatalkan.')
      server.close()
      resolve(got)
    })
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      console.log(`Buka tautan ini di browser dan masuk dengan ${who}:\n`)
      console.log(consentUrl(clientId, redirectUri, state, codeChallenge(verifier), scope))
    })
  })
  if (!code) {
    console.error('Login dibatalkan.')
    process.exit(1)
  }
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ code, code_verifier: verifier, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
  })
  const tokens = (await tokenRes.json()) as { refresh_token?: string; scope?: string; error?: string }
  if (!tokenRes.ok || !tokens.refresh_token) {
    console.error(`Gagal mengambil refresh token: ${tokens.error ?? tokenRes.status}`)
    process.exit(1)
  }
  return { refreshToken: tokens.refresh_token, scope: tokens.scope }
}

if (import.meta.main) {
  const { clientId, clientSecret } = oauthClient()
  const tokens = await googleSignIn(SCOPE, 'akun Google pemilik Drive')
  if (!grantsDriveFile(tokens.scope)) {
    console.error('Izin Google Drive tidak dicentang saat login. Jalankan lagi dan centang izin Google Drive.')
    process.exit(1)
  }
  // Proves the sign-in end to end before it goes on the server: makes the folder path, puts a file in it, trashes it
  const drive = createGoogleDrive({ clientId, clientSecret, refreshToken: tokens.refreshToken, folderPath: env.GOOGLE_DRIVE_FOLDER })
  try {
    const probe = await drive.upload({ name: 'Tes koneksi (boleh dihapus).txt', bytes: new TextEncoder().encode('Tes koneksi dari sistem akademik.'), mimeType: 'text/plain' })
    await drive.trash(probe.id)
    console.log(`\nTes unggah berhasil. Folder laporan: ${await drive.folderUrl()}`)
  } catch (err) {
    console.error(`Login berhasil, tetapi tes unggah ke Google Drive gagal: ${(err as Error).message}`)
    process.exit(1)
  }
  console.log('\nTambahkan ke Environment Variables resource API di Coolify (rahasia, jangan dibagikan):\n')
  console.log(`GOOGLE_REFRESH_TOKEN=${tokens.refreshToken}\n`)
}
