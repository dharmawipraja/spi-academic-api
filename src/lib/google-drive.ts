import { env } from '../env.ts'
import { pgError } from '../db/errors.ts'
import { AppError } from './errors.ts'
import { logger } from './logger.ts'
import { GOOGLE_TOKEN_URL, googleAccessToken } from './google-token.ts'

/**
 * Google Drive for the laporan akhir: the server acts as one Google account through a refresh token from a one-time
 * sign-in (pnpm drive:auth), with the drive.file scope, so it only ever sees the files and folders it made itself.
 * Plain fetch against the REST API instead of Google's client library; a handful of calls are all it needs.
 */
export type DriveFile = { id: string; name: string }
export type Drive = {
  /** Uploads into the configured folder, making the folder path the first time */
  upload(file: { name: string; bytes: Uint8Array; mimeType: string }): Promise<DriveFile>
  /** Moves a file to the Drive trash, where the account owner can still restore it for 30 days */
  trash(id: string): Promise<void>
  /** The file's bytes, for a dosen who may read it but has no access to the Drive folder */
  download(id: string): Promise<Uint8Array>
  /** Uses the sign-in once: Google drops a refresh token left unused for six months */
  ping(): Promise<void>
  /** The folder's link, making the path if it isn't there yet */
  folderUrl(): Promise<string>
}
type DriveConfig = { clientId: string; clientSecret: string; refreshToken: string; folderPath: string }

const unavailable = () => new AppError(502, 'DRIVE_UNAVAILABLE', 'Google Drive tidak bisa dihubungi. Coba lagi sebentar lagi, atau hubungi admin.')
const reauth = () => new AppError(503, 'DRIVE_REAUTH_NEEDED', 'Akses Google Drive perlu diatur ulang. Hubungi admin.')
const full = () => new AppError(503, 'DRIVE_FULL', 'Penyimpanan Google Drive penuh. Hubungi admin.')
const FOLDER = 'application/vnd.google-apps.folder'
const API = 'https://www.googleapis.com/drive/v3/files'

export function createGoogleDrive(
  config: DriveConfig,
  fetchImpl: typeof fetch = fetch,
  { timeoutMs = 20_000, uploadTimeoutMs = 60_000 } = {},
): Drive {
  let folderId: Promise<string> | null = null

  // Each call is one log line (`external call`, with its step, status and time), never its URL: a folder lookup's holds a name
  const request = async (step: string, url: string, init: RequestInit, timeout = timeoutMs): Promise<Response> => {
    const start = performance.now()
    const ms = () => Math.round(performance.now() - start)
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeout) }).catch((err: unknown) => {
      // A warning: a network fault passes on its own, and the person uploading is told to try again
      logger.warn({ service: 'drive', step, ms: ms(), err, cause: (err as { cause?: { code?: string } }).cause?.code }, 'google drive unreachable')
      throw unavailable()
    })
    logger.info({ service: 'drive', step, status: res.status, ms: ms() }, 'external call')
    return res
  }

  // Logs Google's error code only: its error bodies can echo request details
  const failure = async (step: string, res: Response): Promise<AppError> => {
    const body = (await res.json().catch(() => ({}))) as { error?: string | { errors?: { reason?: string }[] } }
    const reason = typeof body.error === 'string' ? body.error : body.error?.errors?.[0]?.reason
    if (res.status >= 500 || res.status === 429) {
      logger.warn({ service: 'drive', step, status: res.status, reason }, 'google drive request failed')
      return unavailable()
    }
    // A refusal won't pass on its own: someone has to sign in again, fix the settings or free up space. An error line, so a Sentry issue
    logger.error({ service: 'drive', step, status: res.status, reason }, `Google Drive refused ${step}: ${reason ?? res.status}`)
    if (step === 'token') return reauth()
    if (reason === 'storageQuotaExceeded') return full()
    return unavailable()
  }

  const token = googleAccessToken(config, async (body) => {
    const res = await request('token', GOOGLE_TOKEN_URL, { method: 'POST', body })
    if (!res.ok) throw await failure('token', res)
    return res
  })

  // A 401 means the access token died early (revoked, clock skew): one retry with a fresh one. `allow404` hands a 404 back.
  const authed = async (step: string, url: string, init: RequestInit = {}, opts: { timeout?: number; allow404?: boolean } = {}): Promise<Response> => {
    for (let retried = false; ; retried = true) {
      const res = await request(step, url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${await token.get()}` } }, opts.timeout)
      if (res.ok || (res.status === 404 && opts.allow404)) return res
      if (res.status === 401 && !retried) {
        token.forget()
        continue
      }
      throw await failure(step, res)
    }
  }
  const json = async <T>(step: string, url: string, init: RequestInit = {}): Promise<T> => (await (await authed(step, url, init)).json()) as T

  // Walks the path from My Drive, finding each folder the app made before or making it
  const findOrMakePath = async (): Promise<string> => {
    let parent = 'root'
    for (const name of config.folderPath.split('/').filter(Boolean)) {
      const q = `name = '${name.replace(/['\\]/g, '\\$&')}' and mimeType = '${FOLDER}' and '${parent}' in parents and trashed = false`
      const found = await json<{ files: { id: string }[] }>('find folder', `${API}?${new URLSearchParams({ q, fields: 'files(id)', spaces: 'drive' })}`)
      parent = found.files[0]?.id
        ?? (await json<{ id: string }>('make folder', API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }) })).id
    }
    return parent
  }
  // Shared while in flight, so uploads at once make the path once; forgotten on failure so the next upload tries again
  const folder = (): Promise<string> =>
    (folderId ??= findOrMakePath().catch((err: unknown) => {
      folderId = null
      throw err
    }))

  return {
    // Two steps, Google's way for files over 5 MB: send the name and folder for an upload address, then the bytes to it
    async upload(file) {
      for (let attempt = 1; ; attempt++) {
        const parent = await folder()
        const start = await authed('upload start', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': file.mimeType, 'X-Upload-Content-Length': String(file.bytes.length) },
          body: JSON.stringify({ name: file.name, parents: [parent] }),
        }, { allow404: attempt === 1 })
        // The folder was deleted since it was found: find or make the path again
        if (start.status === 404) {
          folderId = null
          continue
        }
        const session = start.headers.get('location')
        if (!session) {
          logger.error({ service: 'drive', step: 'upload start' }, 'google drive gave no upload address')
          throw unavailable()
        }
        const done = await authed('upload', session, { method: 'PUT', headers: { 'Content-Type': file.mimeType }, body: file.bytes as Uint8Array<ArrayBuffer> }, { timeout: uploadTimeoutMs })
          .catch(async (err: unknown) => {
            // Google may have stored it all and answered too late: ask the session (Google's status query) before failing,
            // so a stored file is used rather than left in the folder with no row pointing at it
            const status = await request('upload status', session, { method: 'PUT', headers: { Authorization: `Bearer ${await token.get()}`, 'Content-Range': `bytes */${file.bytes.length}` } }).catch(() => null)
            if (status?.ok) return status
            throw err
          })
        return (await done.json()) as DriveFile
      }
    },
    async trash(id) {
      await authed('trash', `${API}/${encodeURIComponent(id)}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) })
    },
    async download(id) {
      const res = await authed('download', `${API}/${encodeURIComponent(id)}?alt=media`, {}, { timeout: uploadTimeoutMs, allow404: true })
      // Deleted or emptied from the trash in Drive itself: Google is fine, the file isn't there
      if (res.status === 404) throw new AppError(404, 'DRIVE_FILE_GONE', 'File ini sudah tidak ada di Google Drive. Minta Staf Akademik mengunggahnya lagi.')
      return new Uint8Array(await res.arrayBuffer())
    },
    async ping() {
      token.forget()
      await token.get()
    },
    async folderUrl() {
      return `https://drive.google.com/drive/folders/${await folder()}`
    },
  }
}

type DriveEnv = { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string; GOOGLE_REFRESH_TOKEN?: string; GOOGLE_DRIVE_FOLDER: string }

export const driveConfigured = (e: DriveEnv): boolean => !!(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET && e.GOOGLE_REFRESH_TOKEN)

export function driveFromEnv(e: DriveEnv): Drive {
  if (!e.GOOGLE_CLIENT_ID || !e.GOOGLE_CLIENT_SECRET || !e.GOOGLE_REFRESH_TOKEN) {
    throw new AppError(503, 'DRIVE_NOT_CONFIGURED', 'Google Drive belum diatur. Hubungi admin.')
  }
  return createGoogleDrive({ clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET, refreshToken: e.GOOGLE_REFRESH_TOKEN, folderPath: e.GOOGLE_DRIVE_FOLDER })
}

/**
 * `uploaded` is in Drive already, sent outside any transaction; `save` records it in one and names the file it replaced.
 * A save that surely rolled back takes the new file back out, so Drive holds no file the system doesn't know, and rethrows;
 * the replaced one goes to the trash once the save committed. `what` names the file in the log.
 */
export async function keepInDrive<T>(drive: Drive, uploaded: DriveFile, what: string, save: () => Promise<{ result: T; replaced: string | null }>): Promise<T> {
  let saved: { result: T; replaced: string | null }
  try {
    saved = await save()
  } catch (err) {
    // A refusal or a Postgres error (a SQLSTATE) rolled back. Anything else, a dropped connection most likely, may have
    // lost only the commit's answer, and the row may point at this file, which Drive alone holds: keep it, log its id
    if (err instanceof AppError || /^[0-9A-Z]{5}$/.test(pgError(err).code ?? '')) {
      await drive.trash(uploaded.id).catch((e: unknown) => logger.error({ err: e, driveId: uploaded.id }, `uploaded ${what} not trashed after a failed save`))
    } else logger.error({ code: pgError(err).code, driveId: uploaded.id }, `uploaded ${what} kept: the save may have committed`)
    throw err
  }
  if (saved.replaced) {
    // An error, not a warning: the dialog promised the old file goes to the trash, and nobody else will notice it stayed
    const { replaced } = saved
    await drive.trash(replaced).catch((e: unknown) => logger.error({ err: e, driveId: replaced }, `replaced ${what} not trashed`))
  }
  return saved.result
}

const shared = new Map<string, Drive>()
/** One Drive client per folder for this process, so the access token and folder id are reused across uploads */
export function getDrive(folderPath = env.GOOGLE_DRIVE_FOLDER): Drive {
  let drive = shared.get(folderPath)
  if (!drive) shared.set(folderPath, (drive = driveFromEnv({ ...env, GOOGLE_DRIVE_FOLDER: folderPath })))
  return drive
}
