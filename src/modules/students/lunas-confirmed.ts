import { z } from '@hono/zod-openapi'
import { eq } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { IsoInstant } from '../../lib/openapi.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { lockRounds } from '../graduation/rounds.ts'
import { studentProfiles, students } from './schema.ts'
import { mapPgError } from './service.ts'
import { firstRow } from '../../lib/rows.ts'

// Lunas, dikonfirmasi keuangan (owner 2026-12-13, SAK-64, SAK-111). Until kasir is connected no student has a Total bayar,
// so none is lunas and nobody could be made Lulus or Terdaftar. Staf Akademik ticks one program entry after keuangan
// confirms it is paid. The tick writes no payment figure (akademik never does, owner 2026-11-16): it records who confirmed
// and when, and counts only while kasir has no Total bayar for the student (tuitionLunas, graduation/words.ts).

export const LunasConfirmedBody = z.object({ confirmed: z.boolean() }).openapi('LunasConfirmedBody')
export type LunasConfirmedBody = z.infer<typeof LunasConfirmedBody>

// Both null while the entry is not ticked. By: the name of the Staf Akademik who ticked it.
export const LunasConfirmed = z.object({ lunasConfirmedAt: IsoInstant.nullable(), lunasConfirmedBy: z.string().nullable() }).openapi('LunasConfirmed')
export type LunasConfirmed = z.infer<typeof LunasConfirmed>

/**
 * Ticks or unticks one entry. It waits for Luluskan and the closing of a gelombang, which read the tick: both take the
 * gelombang lock first, as this does, then the entry rows. A tick is refused once kasir has a Total bayar (it would not
 * count); an untick is always taken, as a kasir change would be: a Lulus stays Lulus
 * and the wisuda word follows. Ticking a ticked entry, or unticking an unticked one, changes nothing and writes no audit row.
 */
export async function setLunasConfirmed(profileId: string, { confirmed }: LunasConfirmedBody, actor: Actor): Promise<LunasConfirmed> {
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      const [row] = await tx
        .select({ at: studentProfiles.lunasConfirmedAt, totalFee: students.totalFee })
        .from(studentProfiles)
        .innerJoin(students, eq(students.id, studentProfiles.studentId))
        .where(eq(studentProfiles.id, profileId))
        .for('update', { of: studentProfiles })
      if (!row) throw new AppError(404, 'NOT_FOUND', 'Mahasiswa tidak ditemukan')
      if (confirmed && row.totalFee !== null) {
        throw new AppError(409, 'KASIR_ADA_TOTAL', 'Kasir sudah mencatat Total bayar mahasiswa ini. Lunas dibaca dari kasir, jadi tidak perlu dikonfirmasi.')
      }
      if (confirmed !== (row.at !== null)) {
        const at = confirmed ? new Date() : null
        await tx.update(studentProfiles)
          .set({ lunasConfirmedAt: at, lunasConfirmedBy: confirmed ? actor.id : null, updatedAt: new Date() })
          .where(eq(studentProfiles.id, profileId))
        await recordAudit({
          actorId: actor.id, action: 'student.lunas_confirmed', entityType: 'student', entityId: profileId,
          before: { lunasConfirmed: !confirmed }, after: { lunasConfirmed: confirmed }, ip: actor.ip,
        }, tx)
      }
      const now = firstRow(await tx
        .select({ at: studentProfiles.lunasConfirmedAt, by: users.name })
        .from(studentProfiles)
        .leftJoin(users, eq(users.id, studentProfiles.lunasConfirmedBy))
        .where(eq(studentProfiles.id, profileId)))
      return { lunasConfirmedAt: now.at?.toISOString() ?? null, lunasConfirmedBy: now.by }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
