import { and, eq, gte, isNull } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import type { Actor, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { studentProfiles } from '../students/schema.ts'
import { appSettings } from './schema.ts'

const Text = z.string().trim().min(1).max(200)
export const SettingsInput = z.object({
  schoolNameId: Text,
  schoolShortName: Text,
  schoolNameEn: Text,
  licenseNumber: Text,
  city: Text,
  directorName: Text,
  headOfEducationName: Text,
  jurusanLabel: Text,
  programNameD1: Text,
  programNameD2: Text,
  programNameD3: Text,
  nextCertificateNumber: z.int().min(1).max(2_147_483_647),
}).openapi('SettingsInput')
export type SettingsInput = z.infer<typeof SettingsInput>

export const Settings = SettingsInput.extend({ confirmedAt: z.string().nullable() }).openapi('Settings')
export type Settings = z.infer<typeof Settings>

const KEYS = Object.keys(SettingsInput.shape) as (keyof SettingsInput)[]

const view = (r: typeof appSettings.$inferSelect): Settings => ({
  ...(Object.fromEntries(KEYS.map((k) => [k, r[k]])) as SettingsInput),
  confirmedAt: r.confirmedAt?.toISOString() ?? null,
})

const numberUsed = () => new AppError(409, 'NOMOR_SERTIFIKAT_TERPAKAI', 'Nomor sertifikat berikutnya sudah dipakai. Isi angka yang lebih besar dari nomor terakhir yang sudah diberikan.')

export async function getSettings(tx: DbOrTx = db): Promise<Settings> {
  const [row] = await tx.select().from(appSettings)
  return view(row)
}

// Saving confirms Pengaturan (transkrip downloads wait for it). The settings row lock keeps a certificate number from
// being given out between the check and the save.
export async function updateSettings(input: SettingsInput, actor: Actor): Promise<Settings> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(appSettings).for('update')
    const [used] = await tx.select({ n: studentProfiles.certificateNumber }).from(studentProfiles).where(gte(studentProfiles.certificateNumber, input.nextCertificateNumber)).limit(1)
    if (used) throw numberUsed()
    const [row] = await tx.update(appSettings).set({ ...input, confirmedAt: new Date(), updatedAt: new Date() }).returning()
    const changed = KEYS.filter((k) => current[k] !== input[k])
    await recordAudit({
      actorId: actor.id, action: 'settings.updated', entityType: 'settings',
      before: Object.fromEntries(changed.map((k) => [k, current[k]])), after: Object.fromEntries(changed.map((k) => [k, input[k]])), ip: actor.ip,
    }, tx)
    return view(row)
  })
}

/** The entry's No Sertifikat number: the one it already has, or the next of the running count. Runs in the caller's transaction. */
export async function assignCertificateNumber(tx: DbOrTx, profileId: string): Promise<number> {
  // The lock comes first, so two downloads of one entry wait for each other and the second sees the first's number
  const [settings] = await tx.select({ next: appSettings.nextCertificateNumber }).from(appSettings).for('update')
  const [profile] = await tx.select({ n: studentProfiles.certificateNumber }).from(studentProfiles).where(eq(studentProfiles.id, profileId))
  if (!profile) throw new Error(`assignCertificateNumber: no entry ${profileId}`)
  if (profile.n !== null) return profile.n
  const set = await tx.update(studentProfiles).set({ certificateNumber: settings.next }).where(and(eq(studentProfiles.id, profileId), isNull(studentProfiles.certificateNumber))).returning({ id: studentProfiles.id })
  // Only a writer that skipped the lock could get here; never hand out a number the entry didn't keep
  if (!set.length) throw new Error(`assignCertificateNumber: entry ${profileId} got a number from elsewhere`)
  await tx.update(appSettings).set({ nextCertificateNumber: settings.next + 1 })
  return settings.next
}

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII']

/** No Sertifikat as SPI writes it: 2025/SPI-24/TD3/VIII/2026, the month and year of the Tanggal Kelulusan */
export function certificateLabel(n: number, s: { schoolShortName: string }, p: { angkatan: number; level: Level; graduatedOn: string }): string {
  const [year, month] = p.graduatedOn.split('-')
  return `${n}/${s.schoolShortName}-${p.angkatan}/T${p.level.toUpperCase()}/${ROMAN[Number(month) - 1]}/${year}`
}
