import { sql } from 'drizzle-orm'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import type { Level } from '../../types.ts'
import { studentProfiles } from './schema.ts'

type NimInput = { intakeYear: number; jurusanCode: string; level: Level }

// YY + jurusan code + level digit, e.g. 26FBS2 for FBS D2 intake 2026
export const nimPrefix = (input: NimInput): string =>
  `${String(input.intakeYear % 100).padStart(2, '0')}${input.jurusanCode}${input.level.slice(1)}`

// Held until the caller's transaction ends, so creations under one prefix take turns
export async function lockNimPrefix(tx: DbOrTx, prefix: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('nim:' || ${prefix}))`)
}

// Call inside a transaction: the lock only makes the NIM safe until that transaction commits
export async function nextNim(tx: DbOrTx, input: NimInput): Promise<string> {
  const prefix = nimPrefix(input)
  await lockNimPrefix(tx, prefix)
  // Hand-entered NIMs with this prefix count too, so the sequence continues after them
  const [{ last }] = await tx
    .select({ last: sql<string | null>`max(${studentProfiles.nim})` })
    .from(studentProfiles)
    .where(sql`${studentProfiles.nim} ~ ${`^${prefix}\\d{3}$`}`)
  const next = last ? Number(last.slice(-3)) + 1 : 1
  if (next > 999) throw new AppError(409, 'NIM_EXHAUSTED', 'Nomor urut NIM untuk angkatan, jurusan dan jenjang ini sudah habis')
  return `${prefix}${String(next).padStart(3, '0')}`
}
