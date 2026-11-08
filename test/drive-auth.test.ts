import { expect, test } from 'vitest'
import { codeChallenge, consentUrl, grantsDriveFile } from '../src/scripts/drive-auth.ts'

test('the sign-in asks for offline access to the files this app makes, and nothing more', () => {
  const url = new URL(consentUrl('cid', 'http://127.0.0.1:5555', 'state-1', 'challenge-1'))
  expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: 'cid',
    redirect_uri: 'http://127.0.0.1:5555',
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/drive.file',
    // offline + consent: Google hands out a refresh token, even on a second sign-in
    access_type: 'offline',
    prompt: 'consent',
    state: 'state-1',
    // PKCE: a code caught on its way back to this computer is useless without the verifier only this run knows
    code_challenge: 'challenge-1',
    code_challenge_method: 'S256',
  })
})

test('the PKCE challenge is the base64url SHA-256 of the verifier', () => {
  // printf '%s' <verifier> | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d '='
  expect(codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW-gFWFOEjXk')).toBe('90EpwHQr_xi9uDtjYyz5mq9Z4RekugHRqg5ijpXC3FQ')
})

test('a sign-in with the Drive box unticked is caught', () => {
  expect(grantsDriveFile('openid https://www.googleapis.com/auth/drive.file')).toBe(true)
  expect(grantsDriveFile('openid')).toBe(false)
  expect(grantsDriveFile(undefined)).toBe(false)
})
