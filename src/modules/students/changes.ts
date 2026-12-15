import { and, asc, count, desc, eq, inArray, or } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pageSchema } from '../../lib/pagination.ts'
import { LEVELS } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { graduationRounds, wisudaRecords } from '../graduation/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { partners } from '../partners/schema.ts'
import { studentProfiles } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

const Value = z.union([z.string(), z.number(), z.boolean()]).nullable()

const StudentChange = z
  .object({
    id: z.string(),
    action: z.string(),
    at: z.string(),
    // The staff member who did it; null for a row whose account is gone or a step no one did by hand
    by: z.string().nullable(),
    // The program entry the row is about, so a student with several can tell them apart
    level: z.enum(LEVELS),
    // Plain values only, in the row's own field names; an id is given as the name it points at. A nilai save
    // (magang.nilai_saved, tugas_akhir.nilai_saved) also gives the grader it is about as `role`, from null, though unchanged.
    changes: z.array(z.object({ field: z.string(), from: Value, to: Value })),
  })
  .openapi('StudentChange')

export const StudentChangePage = pageSchema(StudentChange)
  .extend({
    // Who added the student (the form or the import); null for one added before that was recorded
    created: z.object({ by: z.string().nullable(), at: z.string() }).nullable(),
  })
  .openapi('StudentChangePage')
export type StudentChangePage = z.infer<typeof StudentChangePage>

// Kasir's figures are its own writes, not staff edits; the Drive file id means nothing to a reader (laporanName is shown)
const SKIP = new Set(['totalFee', 'paidAmount', 'outstandingBalance', 'balanceUpdatedAt', 'laporanDriveId'])
// The ids a reader knows by name; any other `...Id` is internal and left out
const NAMED = ['ojtPartnerId', 'partnerId', 'supervisorId', 'dosenId', 'jurusanId', 'cohortId', 'roundId'] as const
type Named = (typeof NAMED)[number]
const isNamed = (k: string): k is Named => (NAMED as readonly string[]).includes(k)

type Scalar = z.infer<typeof Value>
const isScalar = (v: unknown): v is Scalar => v === null || v === undefined || ['string', 'number', 'boolean'].includes(typeof v)
const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

// Only the fields the step wrote in `after`: some steps keep context in `before` alone (a first laporan upload keeps the
// status it found), which would read as cleared. A step that removes something says so in its name (Urungkan ...).
// A nilai save names its grader in both (magang/grades.ts): kept as a label, or the parts would read as nobody's
// Shown even when unchanged, to say which grader or which mata kuliah the row is about
const graderOf = (action: string, field: string) => (field === 'role' && action.endsWith('.nilai_saved')) || (field === 'code' && action === 'student.prior_grades_imported')
function diff(action: string, before: unknown, after: unknown) {
  const b = asObject(before)
  const a = asObject(after)
  return Object.keys(a)
    .filter((k) => !SKIP.has(k) && (isNamed(k) || !k.endsWith('Id')) && isScalar(b[k]) && isScalar(a[k]) && ((b[k] ?? null) !== (a[k] ?? null) || graderOf(action, k)))
    .map((field) => ({ field, from: (graderOf(action, field) ? null : (b[field] ?? null)) as Scalar, to: (a[field] ?? null) as Scalar }))
}

// One query per kind of id on the page, for the names
async function namesFor(ids: Record<Named, Set<string>>): Promise<Record<Named, Map<string, string>>> {
  const get = async (set: Set<string>, load: (ids: string[]) => Promise<{ id: string; name: string }[]>) =>
    new Map(set.size ? (await load([...set])).map((r) => [r.id, r.name]) : [])
  const partner = (v: string[]) => db.select({ id: partners.id, name: partners.name }).from(partners).where(inArray(partners.id, v))
  return {
    ojtPartnerId: await get(ids.ojtPartnerId, partner),
    partnerId: await get(ids.partnerId, partner),
    supervisorId: await get(ids.supervisorId, (v) => db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, v))),
    dosenId: await get(ids.dosenId, (v) => db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, v))),
    jurusanId: await get(ids.jurusanId, (v) => db.select({ id: jurusan.id, name: jurusan.name }).from(jurusan).where(inArray(jurusan.id, v))),
    roundId: await get(ids.roundId, (v) => db.select({ id: graduationRounds.id, name: graduationRounds.name }).from(graduationRounds).where(inArray(graduationRounds.id, v))),
    cohortId: await get(ids.cohortId, (v) => db.select({ id: cohorts.id, name: cohorts.label }).from(cohorts).where(inArray(cohorts.id, v))),
  }
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && z.uuid().safeParse(v).success

/**
 * Riwayat perubahan of one student (`id` is any of their program entries): the audit rows about each of their entries
 * and the wisuda records of those, newest first. Staf Akademik see the values as they typed them, without the IP address.
 */
export async function studentChanges(id: string, q: { page: number; pageSize: number }): Promise<StudentChangePage> {
  const [asked] = await db.select({ studentId: studentProfiles.studentId }).from(studentProfiles).where(eq(studentProfiles.id, id))
  if (!asked) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
  const entries = await db.select({ id: studentProfiles.id, level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.studentId, asked.studentId))
  const entryIds = entries.map((e) => e.id)
  const records = await db.select({ id: wisudaRecords.id, profileId: wisudaRecords.studentProfileId }).from(wisudaRecords).where(inArray(wisudaRecords.studentProfileId, entryIds))
  const levelOf = new Map<string, (typeof entries)[number]['level']>([
    ...entries.map((e) => [`student:${e.id}`, e.level] as const),
    ...records.map((r) => [`wisuda_record:${r.id}`, entries.find((e) => e.id === r.profileId)!.level] as const),
  ])

  const about = (type: string, ids: string[]) => (ids.length ? and(eq(auditLogs.entityType, type), inArray(auditLogs.entityId, ids)) : undefined)
  const where = or(about('student', entryIds), about('wisuda_record', records.map((r) => r.id)))
  const { total } = firstRow(await db.select({ total: count() }).from(auditLogs).where(where))
  const rows = await db
    .select({ id: auditLogs.id, action: auditLogs.action, entityType: auditLogs.entityType, entityId: auditLogs.entityId, before: auditLogs.before, after: auditLogs.after, at: auditLogs.createdAt, by: users.name })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(where)
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
  const [created] = await db
    .select({ by: users.name, at: auditLogs.createdAt })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId))
    .where(and(eq(auditLogs.entityType, 'student'), inArray(auditLogs.entityId, entryIds), inArray(auditLogs.action, ['student.created', 'student.imported'])))
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
    .limit(1)

  const withDiffs = rows.map((r) => ({ r, diffs: diff(r.action, r.before, r.after) }))
  const ids = Object.fromEntries(NAMED.map((k) => [k, new Set<string>()])) as Record<Named, Set<string>>
  for (const c of withDiffs.flatMap((x) => x.diffs)) if (isNamed(c.field)) for (const v of [c.from, c.to]) if (isUuid(v)) ids[c.field].add(v)
  const names = await namesFor(ids)
  const named = (field: string, v: Scalar) => (isNamed(field) && isUuid(v) ? (names[field].get(v) ?? null) : v)

  return {
    items: withDiffs.map(({ r, diffs }) => ({
      id: String(r.id),
      action: r.action,
      at: r.at.toISOString(),
      by: r.by,
      level: levelOf.get(`${r.entityType}:${r.entityId}`)!,
      changes: diffs.map((c) => ({ field: c.field, from: named(c.field, c.from), to: named(c.field, c.to) })),
    })),
    page: q.page,
    pageSize: q.pageSize,
    total,
    created: created ? { by: created.by, at: created.at.toISOString() } : null,
  }
}
