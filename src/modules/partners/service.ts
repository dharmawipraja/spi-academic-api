import { and, asc, count, eq, ilike, inArray, isNull, ne, sql } from 'drizzle-orm'
import { sortedFirst } from '../../lib/pagination.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { env } from '../../env.ts'
import { AppError } from '../../lib/errors.ts'
import { driveFileUrl, getDrive } from '../../lib/google-drive.ts'
import { pgError } from '../../lib/db-errors.ts'
import { logger } from '../../lib/logger.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { MAX_FILE_BYTES, sniffFileType } from '../files/service.ts'
import { latestMagang } from '../magang/schema.ts'
import { nameKey, partnerTypeEnum, partners } from './schema.ts'

export const Partner = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(partnerTypeEnum.enumValues),
  // The MoU's term
  startDate: z.string(),
  endDate: z.string(),
  // The MoU in Google Drive (the folder's sharing decides who can open it); null until one is uploaded
  mou: z.object({ name: z.string(), url: z.string(), uploadedAt: z.string() }).nullable(),
}).openapi('Partner')
export type Partner = z.infer<typeof Partner>
// The list adds how many magang run there now
export const PartnerListItem = Partner.extend({ activeMagang: z.number().int() }).openapi('PartnerListItem')

// What a Tempat magang picker needs; mouEndedOn is the MoU's end day, only when it has passed (the document stays with Staf Akademik)
export const PartnerOption = Partner.pick({ id: true, name: true, type: true }).extend({ mouEndedOn: z.string().nullable() }).openapi('PartnerOption')

export type PartnerInput = { name: string; type: Partner['type']; startDate: string; endDate: string }

const notFound = () => new AppError(404, 'PARTNER_NOT_FOUND', 'Mitra tidak ditemukan')
const nameTaken = (name: string) => new AppError(409, 'PARTNER_NAME_TAKEN', `Mitra ${name} sudah ada.`)

// A name another Mitra already has, ignoring case and spacing; the unique index backs this up
async function assertNameFree(tx: DbOrTx, name: string, exceptId?: string): Promise<void> {
  const [taken] = await tx.select({ name: partners.name }).from(partners)
    .where(and(sql`${nameKey(partners.name)} = ${nameKey(sql`${name}`)}`, exceptId ? ne(partners.id, exceptId) : undefined))
  if (taken) throw nameTaken(taken.name)
}

// Two saves racing past the check land on the index
// (the failed transaction is over, so the existing Mitra can be read to name it)
export async function mapNameRace(err: unknown, name: string): Promise<unknown> {
  if (pgError(err).constraint !== 'partners_name_unique') return err
  const [taken] = await db.select({ name: partners.name }).from(partners).where(sql`${nameKey(partners.name)} = ${nameKey(sql`${name}`)}`)
  return nameTaken(taken?.name ?? name)
}

// Search matches the name, ignoring case and runs of spaces as names do (nameKey); % and _ in it are literal
const searchWhere = (search?: string) => (search?.trim() ? ilike(nameKey(partners.name), `%${search.trim().replace(/\s+/g, ' ').replace(/[\\%_]/g, '\\$&')}%`) : undefined)

// ISO dates compare as text
const assertTerm = (p: { startDate: string; endDate: string }) => {
  if (p.endDate < p.startDate) throw new AppError(400, 'PARTNER_TERM_INVALID', 'Tanggal berakhir tidak boleh sebelum tanggal mulai')
}

const view = (r: typeof partners.$inferSelect): Partner => ({
  id: r.id,
  name: r.name,
  type: r.type,
  startDate: r.startDate,
  endDate: r.endDate,
  mou: r.mouDriveId && r.mouName && r.mouUploadedAt ? { name: r.mouName, url: driveFileUrl(r.mouDriveId), uploadedAt: r.mouUploadedAt.toISOString() } : null,
})

export const PARTNER_SORTS = ['name', 'type', 'startDate', 'endDate', 'activeMagang'] as const
const SORT_COLUMNS = {
  // Jenis as text, so Hotel comes before Restoran as the labels read (the enum's own order is restaurant first)
  name: partners.name, type: sql`${partners.type}::text`, startDate: partners.startDate, endDate: partners.endDate,
  // As the page's count below: running magang whose current place is here
  activeMagang: sql`(select count(*) from ${latestMagang} lm where lm.partner_id = ${partners.id} and lm.ended_as is null)`,
}

export async function listPartners(q: { search?: string; page: number; pageSize: number; sort?: (typeof PARTNER_SORTS)[number]; dir?: 'asc' | 'desc' }) {
  const where = searchWhere(q.search)
  const [{ total }] = await db.select({ total: count() }).from(partners).where(where)
  const rows = await db.select().from(partners).where(where).orderBy(...sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir), asc(partners.name), asc(partners.id)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  // Running magang at each Mitra of the page: the student's current place, on a magang not yet ended
  const running = rows.length
    ? await db.select({ partnerId: latestMagang.partnerId, n: count() }).from(latestMagang)
      .where(and(inArray(latestMagang.partnerId, rows.map((r) => r.id)), isNull(latestMagang.endedAs))).groupBy(latestMagang.partnerId)
    : []
  const activeMagang = new Map(running.map((r) => [r.partnerId, r.n]))
  return { items: rows.map((r) => ({ ...view(r), activeMagang: activeMagang.get(r.id) ?? 0 })), page: q.page, pageSize: q.pageSize, total }
}

export async function listPartnerOptions(q: { search?: string; page: number; pageSize: number }) {
  const where = searchWhere(q.search)
  const [{ total }] = await db.select({ total: count() }).from(partners).where(where)
  const rows = await db.select({ id: partners.id, name: partners.name, type: partners.type, endDate: partners.endDate }).from(partners).where(where)
    .orderBy(asc(partners.name), asc(partners.id)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  const today = witaDate(new Date())
  return { items: rows.map(({ endDate, ...r }) => ({ ...r, mouEndedOn: endDate < today ? endDate : null })), page: q.page, pageSize: q.pageSize, total }
}

/** A student's Tempat magang must be one of the partners */
export async function assertPartner(tx: DbOrTx, id: string): Promise<void> {
  const [found] = await tx.select({ id: partners.id }).from(partners).where(eq(partners.id, id))
  if (!found) throw notFound()
}

export async function createPartner(input: PartnerInput, actor: Actor): Promise<Partner> {
  assertTerm(input)
  return db.transaction(async (tx) => {
    await assertNameFree(tx, input.name)
    const [row] = await tx.insert(partners).values(input).returning()
    await recordAudit({ actorId: actor.id, action: 'partner.created', entityType: 'partner', entityId: row.id, after: input, ip: actor.ip }, tx)
    return view(row)
  }).catch(async (err: unknown) => { throw await mapNameRace(err, input.name) })
}

const KEYS = ['name', 'type', 'startDate', 'endDate'] as const

export async function updatePartner(id: string, patch: Partial<PartnerInput>, actor: Actor): Promise<Partner> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(partners).where(eq(partners.id, id)).for('update')
    if (!current) throw notFound()
    const keys = KEYS.filter((k) => patch[k] !== undefined && patch[k] !== current[k])
    if (!keys.length) return view(current)
    const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
    const after = Object.fromEntries(keys.map((k) => [k, patch[k]]))
    assertTerm({ ...current, ...after })
    if (patch.name !== undefined) await assertNameFree(tx, patch.name, id)
    const [row] = await tx.update(partners).set({ ...after, updatedAt: new Date() }).where(eq(partners.id, id)).returning()
    await recordAudit({ actorId: actor.id, action: 'partner.updated', entityType: 'partner', entityId: id, before, after, ip: actor.ip }, tx)
    return view(row)
  }).catch(async (err: unknown) => { throw patch.name === undefined ? err : await mapNameRace(err, patch.name) })
}

/**
 * Staf Akademik uploads a partner's MoU, a PDF. It goes to its own Google Drive folder, named "MoU - Nama (mulai sd
 * berakhir).pdf"; only its Drive id and name are kept. Uploading again replaces it, and the old file goes to the
 * Drive trash once the new one is saved.
 */
export async function uploadMou(id: string, file: File, actor: Actor): Promise<Partner> {
  if (file.size > MAX_FILE_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  // A PDF by name and by its first bytes, so a renamed image is refused
  if (!file.name.toLowerCase().endsWith('.pdf') || sniffFileType(bytes.subarray(0, 8)) !== 'pdf') {
    throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Dokumen MoU harus berupa file PDF')
  }
  const drive = getDrive(env.GOOGLE_DRIVE_MOU_FOLDER)
  // A first look, outside any transaction: refuse early and name the file, without holding a lock during the upload
  const [found] = await db.select().from(partners).where(eq(partners.id, id))
  if (!found) throw notFound()
  const uploaded = await drive.upload({ name: `MoU - ${found.name} (${found.startDate} sd ${found.endDate}).pdf`, bytes, mimeType: 'application/pdf' })
  let result: { partner: Partner; replaced: string | null }
  try {
    result = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(partners).where(eq(partners.id, id)).for('update')
      if (!current) throw notFound()
      const [row] = await tx.update(partners).set({ mouDriveId: uploaded.id, mouName: uploaded.name, mouUploadedAt: new Date(), updatedAt: new Date() }).where(eq(partners.id, id)).returning()
      const before = current.mouDriveId ? { driveId: current.mouDriveId, name: current.mouName } : undefined
      await recordAudit({ actorId: actor.id, action: 'partner.mou_uploaded', entityType: 'partner', entityId: id, before, after: { driveId: uploaded.id, name: uploaded.name }, ip: actor.ip }, tx)
      return { partner: view(row), replaced: current.mouDriveId }
    })
  } catch (err) {
    // Saving failed after the file reached Drive: take it back out, so Drive holds no MoU the system doesn't know
    await drive.trash(uploaded.id).catch((e: unknown) => logger.error({ err: e, driveId: uploaded.id }, 'uploaded MoU not trashed after a failed save'))
    throw err
  }
  if (result.replaced) {
    await drive.trash(result.replaced).catch((e: unknown) => logger.warn({ err: e, driveId: result.replaced }, 'replaced MoU not trashed'))
  }
  return result.partner
}
