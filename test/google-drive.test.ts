import { expect, test } from 'vitest'
import { AppError } from '../src/lib/errors.ts'
import { createGoogleDrive, driveFromEnv, keepInDrive, type Drive } from '../src/lib/google-drive.ts'
import { defined } from '../src/lib/test-support.ts'

const config = { clientId: 'cid', clientSecret: 'secret', refreshToken: 'rt', folderPath: 'Akademik/Laporan-Mahasiswa' }
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])
const file = (name = 'a.pdf') => ({ name, bytes: PDF, mimeType: 'application/pdf' })
type Call = { method: string; url: string; headers: Headers; body: string }
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } })

// Stands in for Google: token refreshes, folder lookups, folder creation, the two-step (resumable) upload, trash.
// `existing` names folders the app made before; the overrides script a failure for one step.
function fakeGoogle(opts: {
  existing?: Record<string, string>
  expiresIn?: number
  token?: (n: number) => Response | undefined
  start?: (n: number) => Response | undefined
  hang?: boolean
  // The upload session: the bytes PUT, or the empty status query (Content-Range bytes */n); 'hang' never answers
  session?: (c: { headers: Headers; body: string }) => Response | 'hang' | undefined
} = {}) {
  const calls: Call[] = []
  const count = { token: 0, start: 0, folders: 0 }
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body ? await new Response(init.body).text() : ''
    calls.push({ method: init?.method ?? 'GET', url, headers: new Headers(init?.headers), body })
    if (opts.hang) {
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
    }
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const n = ++count.token
      return opts.token?.(n) ?? json({ access_token: `at${n}`, expires_in: opts.expiresIn ?? 3600 })
    }
    if (url.includes('uploadType=resumable')) {
      const n = ++count.start
      return opts.start?.(n) ?? json({}, 200, { Location: `https://upload.test/session/${n}` })
    }
    if (url.startsWith('https://upload.test/session/')) {
      const r = opts.session?.({ headers: new Headers(init?.headers), body })
      if (r === 'hang') return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
      return r ?? json({ id: 'doc1', name: 'saved.pdf' })
    }
    if (url.includes('alt=media')) return url.includes('/gone?') ? json({ error: { errors: [{ reason: 'notFound' }] } }, 404) : new Response(new Uint8Array([37, 80, 68, 70]))
    if (init?.method === 'PATCH') return json({ id: 'doc1' })
    if (init?.method === 'POST') return json({ id: `folder${++count.folders}` })
    const name = /name = '([^']+)'/.exec(decodeURIComponent(new URL(url).searchParams.get('q') ?? ''))?.[1] ?? ''
    return json({ files: opts.existing?.[name] ? [{ id: opts.existing[name] }] : [] })
  }) as typeof fetch
  const steps = () => calls.map((c) => `${c.method} ${c.url.startsWith('https://upload.test') ? 'session' : new URL(c.url).pathname}`)
  return { fetchImpl, calls, count, steps }
}
const EXISTING = { Akademik: 'a1', 'Laporan-Mahasiswa': 'l1' }

test('the first upload makes the folder path, then sends the file in two steps', async () => {
  const g = fakeGoogle()
  const drive = createGoogleDrive(config, g.fetchImpl)
  expect(await drive.upload(file('24FBS1001 - Ayu - Laporan akhir.pdf'))).toEqual({ id: 'doc1', name: 'saved.pdf' })
  expect(g.steps()).toEqual([
    'POST /token',
    'GET /drive/v3/files', // Akademik in My Drive: none
    'POST /drive/v3/files', // made
    'GET /drive/v3/files', // Laporan-Mahasiswa in Akademik: none
    'POST /drive/v3/files', // made
    'POST /upload/drive/v3/files', // start: the name and folder
    'PUT session', // the bytes
  ])
  expect(JSON.parse(defined(g.calls[2]).body)).toEqual({ name: 'Akademik', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] })
  expect(JSON.parse(defined(g.calls[4]).body)).toEqual({ name: 'Laporan-Mahasiswa', mimeType: 'application/vnd.google-apps.folder', parents: ['folder1'] })
  const start = defined(g.calls[5], 'the upload start')
  const put = defined(g.calls[6], 'the upload PUT')
  expect(JSON.parse(start.body)).toEqual({ name: '24FBS1001 - Ayu - Laporan akhir.pdf', parents: ['folder2'] })
  expect([start.headers.get('authorization'), start.headers.get('x-upload-content-type'), start.headers.get('x-upload-content-length')]).toEqual(['Bearer at1', 'application/pdf', String(PDF.length)])
  expect(put.body).toBe('%PDF-1')

  await drive.upload(file('b.pdf'))
  expect(g.steps().slice(7)).toEqual(['POST /upload/drive/v3/files', 'PUT session'])
  expect(await drive.folderUrl()).toBe('https://drive.google.com/drive/folders/folder2')
})

test('folders the app made before are found, not made again', async () => {
  const g = fakeGoogle({ existing: EXISTING })
  await createGoogleDrive(config, g.fetchImpl).upload(file())
  expect(g.count.folders).toBe(0)
  expect(JSON.parse(g.calls.find((c) => c.url.includes('resumable'))!.body).parents).toEqual(['l1'])
})

test('two first uploads at once make the folder path only once', async () => {
  const g = fakeGoogle()
  const drive = createGoogleDrive(config, g.fetchImpl)
  await Promise.all([drive.upload(file('a.pdf')), drive.upload(file('b.pdf'))])
  expect(g.count.folders).toBe(2)
})

test('a deleted folder is made again on the next upload', async () => {
  const g = fakeGoogle({ existing: EXISTING, start: (n) => (n === 2 ? json({ error: { errors: [{ reason: 'notFound' }] } }, 404) : undefined) })
  const drive = createGoogleDrive(config, g.fetchImpl)
  await drive.upload(file('a.pdf'))
  // The owner deleted the folder; the next upload finds or makes the path again and succeeds
  expect(await drive.upload(file('b.pdf'))).toEqual({ id: 'doc1', name: 'saved.pdf' })
  expect(g.count.start).toBe(3)
})

test('the access token is refreshed before it runs out', async () => {
  const g = fakeGoogle({ existing: EXISTING, expiresIn: 30 })
  const drive = createGoogleDrive(config, g.fetchImpl)
  await drive.upload(file('a.pdf'))
  await drive.upload(file('b.pdf'))
  // A 30-second token is inside the one-minute margin, so every Drive request gets a fresh one
  const driveRequests = g.calls.filter((c) => !c.url.includes('oauth2')).length
  expect(g.count.token).toBe(driveRequests)
  expect(defined(g.calls[0]).body).toContain('grant_type=refresh_token')
})

test('a 401 from Drive gets one retry with a fresh token', async () => {
  const g = fakeGoogle({ existing: EXISTING, start: (n) => (n === 1 ? json({ error: { code: 401 } }, 401) : undefined) })
  expect(await createGoogleDrive(config, g.fetchImpl).upload(file())).toEqual({ id: 'doc1', name: 'saved.pdf' })
  expect(g.count.token).toBe(2)
})

test('ping uses the sign-in, so Google never sees it unused for six months', async () => {
  const g = fakeGoogle()
  await createGoogleDrive(config, g.fetchImpl).ping()
  expect(g.steps()).toEqual(['POST /token'])
})

test('trash moves a file to the Drive trash', async () => {
  const g = fakeGoogle()
  await createGoogleDrive(config, g.fetchImpl).trash('doc1')
  const call = g.calls.at(-1)!
  expect([call.method, new URL(call.url).pathname, JSON.parse(call.body)]).toEqual(['PATCH', '/drive/v3/files/doc1', { trashed: true }])
})

test('download reads the file bytes by id, as the account the app signed in with', async () => {
  const g = fakeGoogle()
  expect(await createGoogleDrive(config, g.fetchImpl).download('doc1')).toEqual(new Uint8Array([37, 80, 68, 70]))
  const call = g.calls.at(-1)!
  expect([call.method, new URL(call.url).pathname, new URL(call.url).searchParams.get('alt'), call.headers.get('authorization')]).toEqual(['GET', '/drive/v3/files/doc1', 'media', 'Bearer at1'])
  // A file deleted in Drive itself is gone, not an outage
  await expect(createGoogleDrive(config, g.fetchImpl).download('gone')).rejects.toMatchObject({ status: 404, code: 'DRIVE_FILE_GONE' })
})

test('an outage at Google says Drive is unreachable', async () => {
  for (const g of [fakeGoogle({ token: () => json({ error: 'backendError' }, 500) }), fakeGoogle({ existing: EXISTING, start: () => json({ error: { errors: [{ reason: 'backendError' }] } }, 500) })]) {
    await expect(createGoogleDrive(config, g.fetchImpl).upload(file())).rejects.toMatchObject({ status: 502, code: 'DRIVE_UNAVAILABLE' })
  }
})

test('a sign-in Google no longer accepts says Drive must be set up again', async () => {
  const g = fakeGoogle({ token: () => json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400) })
  await expect(createGoogleDrive(config, g.fetchImpl).upload(file())).rejects.toMatchObject({ status: 503, code: 'DRIVE_REAUTH_NEEDED' })
})

test('a full Drive says so', async () => {
  const g = fakeGoogle({ existing: EXISTING, start: () => json({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }, 403) })
  await expect(createGoogleDrive(config, g.fetchImpl).upload(file())).rejects.toMatchObject({ status: 503, code: 'DRIVE_FULL' })
})

test('a Google that never answers times out instead of hanging', async () => {
  const g = fakeGoogle({ hang: true })
  const started = Date.now()
  await expect(createGoogleDrive(config, g.fetchImpl, { timeoutMs: 50, uploadTimeoutMs: 50 }).upload(file())).rejects.toMatchObject({ status: 502, code: 'DRIVE_UNAVAILABLE' })
  expect(Date.now() - started).toBeLessThan(2000)
})

test('an upload that times out asks the session: the file Google stored anyway is used, not left behind', async () => {
  const stored = fakeGoogle({ existing: EXISTING, session: (c) => (c.body ? 'hang' : json({ id: 'doc1', name: 'saved.pdf' })) })
  expect(await createGoogleDrive(config, stored.fetchImpl, { uploadTimeoutMs: 50 }).upload(file())).toEqual({ id: 'doc1', name: 'saved.pdf' })
  const query = stored.calls.at(-1)!
  expect([query.method, query.headers.get('Content-Range'), query.body]).toEqual(['PUT', `bytes */${PDF.length}`, ''])
  // Not all there: the upload failed
  const partial = fakeGoogle({ existing: EXISTING, session: (c) => (c.body ? 'hang' : new Response(null, { status: 308 })) })
  await expect(createGoogleDrive(config, partial.fetchImpl, { uploadTimeoutMs: 50 }).upload(file())).rejects.toMatchObject({ status: 502, code: 'DRIVE_UNAVAILABLE' })
})

test('keepInDrive trashes the new file only when the save surely rolled back', async () => {
  const trashed: string[] = []
  const drive = { trash: async (id: string) => void trashed.push(id) } as unknown as Drive
  const uploaded = { id: 'new', name: 'x.pdf' }
  // Refused inside the transaction, or by Postgres itself: nothing was saved
  for (const err of [new AppError(409, 'X', 'x'), Object.assign(new Error('dup'), { code: '23505' })]) {
    await expect(keepInDrive(drive, uploaded, 'laporan', () => Promise.reject(err))).rejects.toBe(err)
  }
  expect(trashed).toEqual(['new', 'new'])
  // The connection dropped: the commit may have landed, and Drive holds the only copy
  const lost = Object.assign(new Error('closed'), { code: 'CONNECTION_CLOSED' })
  await expect(keepInDrive(drive, uploaded, 'laporan', () => Promise.reject(lost))).rejects.toBe(lost)
  expect(trashed).toEqual(['new', 'new'])
})

test('without the Google settings, uploads say Drive is not set up', () => {
  expect(() => driveFromEnv({ GOOGLE_DRIVE_FOLDER: 'Akademik/Laporan-Mahasiswa' })).toThrow(expect.objectContaining({ status: 503, code: 'DRIVE_NOT_CONFIGURED' }))
})
