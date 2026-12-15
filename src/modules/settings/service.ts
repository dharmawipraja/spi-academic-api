import { and, desc, eq, gte, isNotNull, isNull } from 'drizzle-orm'
import { IsoInstant } from '../../lib/openapi.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import type { Actor, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { appSettings } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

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

// The highest No Sertifikat given out, the only one Tarik kembali nomor can take back (owner, 2026-12-08)
const LastCertificate = z.object({ number: z.int(), label: z.string().nullable(), studentId: z.uuid(), name: z.string(), nim: z.string() }).openapi('LastCertificate')

export const Settings = SettingsInput.extend({ confirmedAt: IsoInstant.nullable(), lastCertificate: LastCertificate.nullable() }).openapi('Settings')
export type Settings = z.infer<typeof Settings>

const KEYS = Object.keys(SettingsInput.shape) as (keyof SettingsInput)[]

async function lastCertificate(tx: DbOrTx): Promise<Settings['lastCertificate']> {
  const [last] = await tx.select({ number: studentProfiles.certificateNumber, label: studentProfiles.certificateLabel, studentId: studentProfiles.id, name: users.name, nim: students.nim })
    .from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId))
    .where(isNotNull(studentProfiles.certificateNumber)).orderBy(desc(studentProfiles.certificateNumber)).limit(1)
  return last ? { ...last, number: last.number! } : null
}

const view = async (tx: DbOrTx, r: typeof appSettings.$inferSelect): Promise<Settings> => ({
  ...(Object.fromEntries(KEYS.map((k) => [k, r[k]])) as SettingsInput),
  confirmedAt: r.confirmedAt?.toISOString() ?? null,
  lastCertificate: await lastCertificate(tx),
})

const numberUsed = () => new AppError(409, 'NOMOR_SERTIFIKAT_TERPAKAI', 'Nomor sertifikat berikutnya sudah dipakai. Isi angka yang lebih besar dari nomor terakhir yang sudah diberikan.')

export async function getSettings(tx: DbOrTx = db): Promise<Settings> {
  const row = firstRow(await tx.select().from(appSettings))
  return view(tx, row)
}

// Saving confirms Pengaturan (transkrip downloads wait for it). The settings row lock keeps a certificate number from
// being given out between the check and the save.
export const updateSettings = (input: SettingsInput, actor: Actor): Promise<Settings> => db.transaction((tx) => updateSettingsIn(tx, input, actor))

/** Simpan Pengaturan inside the caller's transaction */
export async function updateSettingsIn(tx: DbOrTx, input: SettingsInput, actor: Actor): Promise<Settings> {
  const current = firstRow(await tx.select().from(appSettings).for('update'))
  const [used] = await tx.select({ n: studentProfiles.certificateNumber }).from(studentProfiles).where(gte(studentProfiles.certificateNumber, input.nextCertificateNumber)).limit(1)
  if (used) throw numberUsed()
  const row = firstRow(await tx.update(appSettings).set({ ...input, confirmedAt: new Date(), updatedAt: new Date() }).returning())
  const changed = KEYS.filter((k) => current[k] !== input[k])
  await recordAudit({
    actorId: actor.id, action: 'settings.updated', entityType: 'settings',
    before: Object.fromEntries(changed.map((k) => [k, current[k]])), after: Object.fromEntries(changed.map((k) => [k, input[k]])), ip: actor.ip,
  }, tx)
  return view(tx, row)
}

/**
 * Tarik kembali nomor (owner, 2026-12-08): takes the highest No Sertifikat back from its entry and steps the count back to
 * it, so a mistyped count can then be lowered in Pengaturan. Only the highest, so the running count keeps no gap behind it,
 * and only when it is still `expected`, the number the page showed.
 */
export const TakeBackInput = z.object({ number: z.int().min(1) }).openapi('TakeBackInput')

export const takeBackCertificate = (expected: number, actor: Actor): Promise<Settings> => db.transaction((tx) => takeBackCertificateIn(tx, expected, actor))

/** Tarik kembali nomor inside the caller's transaction */
export async function takeBackCertificateIn(tx: DbOrTx, expected: number, actor: Actor): Promise<Settings> {
  const settings = firstRow(await tx.select().from(appSettings).for('update'))
  const last = await lastCertificate(tx)
  if (!last) throw new AppError(409, 'TIDAK_ADA_NOMOR', 'Belum ada nomor sertifikat yang diberikan.')
  // The number the page showed: a transkrip downloaded since then gave a higher one, which isn't the one meant
  if (last.number !== expected) throw new AppError(409, 'NOMOR_TERAKHIR_BERUBAH', `Nomor terakhir sekarang ${last.number}, bukan ${expected}: ada transkrip yang baru diunduh. Periksa lagi sebelum menarik kembali.`)
  // Locked like a download's entry, so a download of this entry finishes first or sees the number gone
  await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, last.studentId)).for('no key update')
  await tx.update(studentProfiles).set({ certificateNumber: null, certificateLabel: null, updatedAt: new Date() }).where(eq(studentProfiles.id, last.studentId))
  const row = firstRow(await tx.update(appSettings).set({ nextCertificateNumber: last.number, updatedAt: new Date() }).returning())
  await recordAudit({
    actorId: actor.id, action: 'student.certificate_taken_back', entityType: 'student', entityId: last.studentId,
    before: { certificateNumber: last.number, certificateLabel: last.label, nextCertificateNumber: settings.nextCertificateNumber },
    after: { certificateNumber: null, certificateLabel: null, nextCertificateNumber: last.number }, ip: actor.ip,
  }, tx)
  return view(tx, row)
}

/** Locks the settings row, then the entry, in the order every No Sertifikat writer takes them */
export async function lockCertificate(tx: DbOrTx, profileId: string): Promise<void> {
  await tx.select({ id: appSettings.id }).from(appSettings).for('update')
  await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, profileId)).for('no key update')
}

/**
 * The entry's No Sertifikat: the one it already has, or the next of the running count with its text from `labelFor`, both
 * kept so a later download prints the same text (owner, 2026-12-08). Runs in the caller's transaction and locks the
 * settings row, then the entry, so an Urungkan lulus of it either finished before or waits for the caller to end.
 */
export async function assignCertificateNumber(tx: DbOrTx, profileId: string, labelFor: (n: number) => string): Promise<{ number: number; label: string }> {
  // The lock comes first, so two downloads of one entry wait for each other and the second sees the first's number
  const settings = firstRow(await tx.select({ next: appSettings.nextCertificateNumber }).from(appSettings).for('update'))
  const [profile] = await tx.select({ n: studentProfiles.certificateNumber, label: studentProfiles.certificateLabel }).from(studentProfiles).where(eq(studentProfiles.id, profileId)).for('no key update')
  if (!profile) throw new Error(`assignCertificateNumber: no entry ${profileId}`)
  if (profile.n !== null) {
    if (profile.label !== null) return { number: profile.n, label: profile.label }
    // A number given before the text was kept: its text is fixed now
    const label = labelFor(profile.n)
    await tx.update(studentProfiles).set({ certificateLabel: label }).where(eq(studentProfiles.id, profileId))
    return { number: profile.n, label }
  }
  const label = labelFor(settings.next)
  const set = await tx.update(studentProfiles).set({ certificateNumber: settings.next, certificateLabel: label }).where(and(eq(studentProfiles.id, profileId), isNull(studentProfiles.certificateNumber))).returning({ id: studentProfiles.id })
  // Only a writer that skipped the lock could get here; never hand out a number the entry didn't keep
  if (!set.length) throw new Error(`assignCertificateNumber: entry ${profileId} got a number from elsewhere`)
  await tx.update(appSettings).set({ nextCertificateNumber: settings.next + 1 })
  return { number: settings.next, label }
}

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII']

/** No Sertifikat as SPI writes it: 2025/SPI-24/TD3/VIII/2026, the month and year of the Tanggal Kelulusan */
export function certificateLabel(n: number, s: { schoolShortName: string }, p: { angkatan: number; level: Level; graduatedOn: string }): string {
  const [year, month] = p.graduatedOn.split('-')
  return `${n}/${s.schoolShortName}-${p.angkatan}/T${p.level.toUpperCase()}/${ROMAN[Number(month) - 1]}/${year}`
}
