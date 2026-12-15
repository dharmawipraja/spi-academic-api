import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { env } from '../../env.ts'
import { AppError } from '../../lib/errors.ts'
import { logger } from '../../lib/logger.ts'
import type { SessionUser } from '../../types.ts'
import { files } from './schema.ts'
import type { FileRecord } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

export const MAX_FILE_BYTES = 10 * 1024 * 1024

type Sniffed = 'pdf' | 'jpg' | 'png' | 'zip'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export const ALLOWED_EXTENSIONS: Record<string, { mime: string; sniff: Sniffed }> = {
  pdf: { mime: 'application/pdf', sniff: 'pdf' },
  jpg: { mime: 'image/jpeg', sniff: 'jpg' },
  jpeg: { mime: 'image/jpeg', sniff: 'jpg' },
  png: { mime: 'image/png', sniff: 'png' },
  docx: { mime: DOCX, sniff: 'zip' },
  xlsx: { mime: XLSX, sniff: 'zip' },
  zip: { mime: 'application/zip', sniff: 'zip' },
}

const SIGNATURES: [Sniffed, number[]][] = [
  ['pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ['jpg', [0xff, 0xd8, 0xff]],
  ['png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['zip', [0x50, 0x4b, 0x03, 0x04]],
]

export function sniffFileType(head: Uint8Array): Sniffed | null {
  return SIGNATURES.find(([, sig]) => sig.every((b, i) => head[i] === b))?.[0] ?? null
}

/** The upload's bytes, once it is a PDF of at most 10 MB by its name and by its first bytes, so a renamed image is refused */
export async function pdfBytes(file: File, what: string): Promise<Uint8Array> {
  if (file.size > MAX_FILE_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (!file.name.toLowerCase().endsWith('.pdf') || sniffFileType(bytes.subarray(0, 8)) !== 'pdf') {
    throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', `${what} harus berupa file PDF`)
  }
  return bytes
}

export async function saveUpload(
  input: { file: File; ownerId: string; purpose: string },
  tx: DbOrTx = db,
): Promise<FileRecord> {
  const { file } = input
  if (file.size > MAX_FILE_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB')
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  const allowed = Object.hasOwn(ALLOWED_EXTENSIONS, ext) ? ALLOWED_EXTENSIONS[ext] : undefined
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer())
  if (!allowed || sniffFileType(head) !== allowed.sniff) {
    throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Jenis file tidak diizinkan')
  }

  const now = new Date()
  const storagePath = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}`
  const fullPath = join(env.UPLOAD_DIR, storagePath)
  await mkdir(dirname(fullPath), { recursive: true })
  await writeFile(fullPath, new Uint8Array(await file.arrayBuffer()))
  try {
    return firstRow(await tx
      .insert(files)
      .values({ ownerId: input.ownerId, purpose: input.purpose, originalName: file.name, mimeType: allowed.mime, sizeBytes: file.size, storagePath })
      .returning())
  } catch (err) {
    await rm(fullPath, { force: true })
    throw err
  }
}

type FilePolicy = (user: SessionUser, file: FileRecord) => boolean | Promise<boolean>
const policies = new Map<string, FilePolicy>()

export function registerFilePolicy(purpose: string, canRead: FilePolicy): void {
  // Two modules claiming one purpose would leave whichever loaded last in charge of who reads its files
  if (policies.has(purpose)) throw new Error(`File policy for ${purpose} is already registered`)
  policies.set(purpose, canRead)
}

export async function canReadFile(user: SessionUser, file: FileRecord): Promise<boolean> {
  if (file.ownerId === user.id) return true
  return (await policies.get(file.purpose)?.(user, file)) ?? false
}

const notFound = () => new AppError(404, 'FILE_NOT_FOUND', 'File tidak ditemukan')

export async function openFile(user: SessionUser, id: string) {
  const [file] = await db.select().from(files).where(eq(files.id, id))
  if (!file || !(await canReadFile(user, file))) throw notFound()
  const stream = createReadStream(join(env.UPLOAD_DIR, file.storagePath))
  // Wait for open so a missing file becomes a 404 instead of a broken stream
  try {
    await new Promise<void>((resolve, reject) => stream.once('open', () => resolve()).once('error', reject))
  } catch (err) {
    // ENOENT is a missing file; anything else (EACCES, EMFILE) says why it couldn't be opened
    logger.error({ fileId: file.id, code: (err as NodeJS.ErrnoException).code }, 'file row exists but the file could not be opened')
    throw notFound()
  }
  return { file, body: Readable.toWeb(stream) as ReadableStream }
}
