import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { StatusSince } from '../../lib/fields.ts'
import { Skip, skipOf } from '../../lib/skip.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { graduationRounds, wisudaEntries } from '../graduation/schema.ts'
import { BulkTarget, targets } from './bulk.ts'
import type { Target } from './bulk.ts'
import { STUDENT_STATUS_LABELS, alumniStatusEnum, studentProfiles } from './schema.ts'
import { mapPgError } from './service.ts'

export const AlumniStatusBody = z.object({
  target: BulkTarget,
  // null takes the Status alumni away again, for one set by a wrong click; refused once the student's gelombang has closed
  alumniStatus: z.enum(alumniStatusEnum.enumValues).nullable(),
  // Where the graduate works: required for Landbase and Onboard, null otherwise
  workplace: z.string().trim().min(1).max(200).nullable(),
  // The day it began; null only when the status is taken away
  since: StatusSince.nullable(),
}).strict()
  .refine((b) => (b.alumniStatus === 'landbase' || b.alumniStatus === 'on_board') === (b.workplace !== null), { message: 'Tempat kerja diisi untuk Landbase dan Onboard, dan kosong untuk Alumni', path: ['workplace'] })
  .refine((b) => (b.alumniStatus === null) === (b.since === null), { message: 'Tanggal wajib diisi', path: ['since'] })
  .openapi('AlumniStatusBody')
export type AlumniStatusBody = z.infer<typeof AlumniStatusBody>

export const AlumniStatusResult = z.object({
  changed: z.number().int(),
  skipped: z.array(Skip),
}).openapi('AlumniStatusResult')
export type AlumniStatusResult = z.infer<typeof AlumniStatusResult>

// Only a Lulus entry has a Status alumni. Each other entry is named, two of one student too, as bulk status names them.
const notLulus = (r: Target) => skipOf(r, 'BUKAN_LULUS', r.status === 'naik_program'
  ? 'Sudah Naik program. Status alumni diisi di data programnya yang terakhir, setelah Lulus.'
  : `Statusnya ${STUDENT_STATUS_LABELS[r.status]}. Status alumni hanya untuk mahasiswa yang sudah Lulus.`)

export async function applyAlumniStatus(body: AlumniStatusBody, actor: Actor): Promise<AlumniStatusResult> {
  const next = { alumniStatus: body.alumniStatus, workplace: body.workplace, alumniSince: body.since }
  try {
    return await db.transaction(async (tx) => {
      // Taking a status away waits for a round that is closing, which would otherwise write its results in between
      if (next.alumniStatus === null) await lockRounds(tx)
      const rows = await targets(body.target, tx, true)
      const skipped = rows.filter((r) => r.status !== 'lulus').map(notLulus)
      const changing = rows.filter((r) => r.status === 'lulus' && (r.alumniStatus !== next.alumniStatus || r.workplace !== next.workplace || r.alumniSince !== next.alumniSince))
      if (!changing.length) return { changed: 0, skipped }
      // Closing a gelombang makes its students Alumni for good: taking that away would leave a graduate with no Status alumni
      if (next.alumniStatus === null) {
        const closed = new Set((await tx.select({ id: wisudaEntries.studentProfileId }).from(wisudaEntries)
          .innerJoin(graduationRounds, and(eq(graduationRounds.id, wisudaEntries.roundId), isNotNull(graduationRounds.closedAt)))
          .where(inArray(wisudaEntries.studentProfileId, changing.map((r) => r.id)))).map((r) => r.id))
        const nims = [...new Set(changing.filter((r) => closed.has(r.id)).map((r) => r.nim))].sort()
        if (nims.length) throw new AppError(409, 'ALUMNI_LOCKED', 'Status alumni tidak bisa dihapus setelah gelombang wisuda mahasiswa ditutup', { nims })
      }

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
