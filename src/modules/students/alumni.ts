import { inArray } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { BulkTarget, targets } from './bulk.ts'
import { alumniStatusEnum, studentProfiles } from './schema.ts'
import { mapPgError } from './service.ts'

export const AlumniStatusBody = z.object({
  target: BulkTarget,
  alumniStatus: z.enum(alumniStatusEnum.enumValues),
  // Where the graduate works: required for Landbase and Onboard, null for Alumni
  workplace: z.string().trim().min(1).max(200).nullable(),
  since: z.iso.date(),
})
  .refine((b) => (b.alumniStatus === 'alumni') === (b.workplace === null), { message: 'Tempat kerja diisi untuk Landbase dan Onboard, dan kosong untuk Alumni', path: ['workplace'] })
  .openapi('AlumniStatusBody')
export type AlumniStatusBody = z.infer<typeof AlumniStatusBody>

export const AlumniStatusResult = z.object({
  changed: z.number().int(),
  skipped: z.array(z.object({ nim: z.string(), name: z.string() })),
}).openapi('AlumniStatusResult')
export type AlumniStatusResult = z.infer<typeof AlumniStatusResult>

export async function applyAlumniStatus(body: AlumniStatusBody, actor: Actor): Promise<AlumniStatusResult> {
  const next = { alumniStatus: body.alumniStatus, workplace: body.workplace, alumniSince: body.since }
  try {
    return await db.transaction(async (tx) => {
      const rows = await targets(body.target, tx, true)
      // Only Lulus students have a Status alumni
      const skipped = rows.filter((r) => r.status !== 'lulus').map((r) => ({ nim: r.nim, name: r.name })).sort((a, b) => a.nim.localeCompare(b.nim))
      const changing = rows.filter((r) => r.status === 'lulus' && (r.alumniStatus !== next.alumniStatus || r.workplace !== next.workplace || r.alumniSince !== next.alumniSince))
      if (!changing.length) return { changed: 0, skipped }

      await tx.update(studentProfiles).set({ ...next, updatedAt: new Date() }).where(inArray(studentProfiles.id, changing.map((r) => r.id)))
      for (const r of changing) {
        await recordAudit({
          actorId: actor.id, action: 'student.alumni_updated', entityType: 'student', entityId: r.id,
          before: { alumniStatus: r.alumniStatus, workplace: r.workplace, alumniSince: r.alumniSince }, after: next, ip: actor.ip,
        }, tx)
      }
      return { changed: changing.length, skipped }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
