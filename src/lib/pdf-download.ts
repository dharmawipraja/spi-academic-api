import type { Context } from 'hono'
import { AppError } from './errors.ts'
import { getDrive } from './google-drive.ts'
import { errors } from './openapi.ts'

/**
 * Laporan, tugas akhir and MoU PDFs reach people only through the app (owner, 2026-12-04): the API reads the file from
 * Drive with its own sign-in and sends it as a download, so no page ever shows a Drive link and no folder needs sharing.
 */
export async function driveDocument(file: { id: string | null; name: string | null } | null | undefined): Promise<{ name: string; bytes: Uint8Array }> {
  if (!file?.id || !file.name) throw new AppError(404, 'DOKUMEN_TIDAK_ADA', 'Dokumen tidak ditemukan')
  return { name: file.name, bytes: await getDrive().download(file.id) }
}

// Same as files/routes.ts: an RFC 5987 filename, so the student's name survives any character
const encodeName = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)

// attachment, not inline: the site's CSP (object-src 'none') would stop the browser's PDF viewer
export const pdfDownload = (c: Context, file: { name: string; bytes: Uint8Array }) =>
  c.body(file.bytes as Uint8Array<ArrayBuffer>, 200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeName(file.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  }) as never

/** The responses of a PDF download route, beside its authErrors; `what` names the file and `notFound` who may not see it */
export const pdfResponses = (what: string, notFound: string) => ({
  200: { content: { 'application/pdf': { schema: { type: 'string' as const, format: 'binary' } } }, description: `${what}, diambil dari Google Drive` },
  404: errors(`${notFound} (DOKUMEN_TIDAK_ADA), atau filenya sudah dihapus di Google Drive (DRIVE_FILE_GONE)`),
  422: errors('Data tidak valid'),
  502: errors('Google Drive tidak bisa dihubungi'),
  503: errors('Google Drive belum diatur atau perlu diatur ulang'),
})
