import { z } from '@hono/zod-openapi'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import type { Actor } from '../../types.ts'
import { recordDownload } from '../audit/service.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { cohortMemberships } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { attendanceSummary } from './attendance.ts'
import { classOfferings } from './schema.ts'
import { termNotFound } from './service.ts'

// Rekap absensi of a kelas (SAK-13): each of its classes' own rekap side by side, so the numbers are that rekap's

const Counts = z.object({ hadir: z.number().int(), izin: z.number().int(), sakit: z.number().int(), alpa: z.number().int(), empty: z.number().int() })
type Counts = z.infer<typeof Counts>
export const KelasAbsensi = z.object({
  classes: z.array(z.object({ offeringId: z.string(), code: z.string(), name: z.string() })),
  rows: z.array(z.object({
    studentProfileId: z.string(), nim: z.string(), name: z.string(),
    // No longer a member of the kelas: moved or left, listed for the meetings they were in
    left: z.boolean(),
    // One per class, in the order of classes; null where the student was never on that class
    cells: z.array(Counts.nullable()),
    total: Counts,
  })),
}).openapi('KelasAbsensi')
export type KelasAbsensi = z.infer<typeof KelasAbsensi>

const ZERO: Counts = { hadir: 0, izin: 0, sakit: 0, alpa: 0, empty: 0 }
const add = (t: Counts, c: Counts | null): Counts => (c ? { hadir: t.hadir + c.hadir, izin: t.izin + c.izin, sakit: t.sakit + c.sakit, alpa: t.alpa + c.alpa, empty: t.empty + c.empty } : t)

/** The kelas's classes of the term that weren't cancelled, by course code, and each student any of them lists */
export async function kelasAbsensi(cohortId: string, termId: string): Promise<KelasAbsensi> {
  const [kelas] = await db.select({ id: cohorts.id }).from(cohorts).where(eq(cohorts.id, cohortId))
  if (!kelas) throw new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')
  const [term] = await db.select({ id: terms.id }).from(terms).where(eq(terms.id, termId))
  if (!term) throw termNotFound()
  const classes = await db.select({ offeringId: classOfferings.id, code: courses.code, name: courses.name })
    .from(classOfferings).innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .where(and(eq(classOfferings.cohortId, cohortId), eq(classOfferings.termId, termId), isNull(classOfferings.cancelledAt)))
    .orderBy(asc(courses.code), asc(classOfferings.id))
  const summaries = await Promise.all(classes.map((c) => attendanceSummary(c.offeringId)))
  const people = new Map<string, { nim: string; name: string }>()
  for (const s of summaries) for (const r of s) people.set(r.studentProfileId, { nim: r.nim, name: r.name })
  const members = new Set(people.size
    ? (await db.select({ id: cohortMemberships.studentProfileId }).from(cohortMemberships)
      .where(and(eq(cohortMemberships.cohortId, cohortId), isNull(cohortMemberships.endedAt), inArray(cohortMemberships.studentProfileId, [...people.keys()])))).map((m) => m.id)
    : [])
  const rows = [...people].sort(([, a], [, b]) => a.name.localeCompare(b.name) || a.nim.localeCompare(b.nim)).map(([id, p]) => {
    const cells = summaries.map((s) => {
      const r = s.find((x) => x.studentProfileId === id)
      return r ? { hadir: r.hadir, izin: r.izin, sakit: r.sakit, alpa: r.alpa, empty: r.empty } : null
    })
    return { studentProfileId: id, ...p, left: !members.has(id), cells, total: cells.reduce(add, ZERO) }
  })
  return { classes, rows }
}

const STATUSES = [['hadir', 'Hadir'], ['izin', 'Izin'], ['sakit', 'Sakit'], ['alpa', 'Alpa']] as const

/** The same table as .xlsx, audited: the file leaves with names */
export async function exportKelasAbsensi(cohortId: string, termId: string, actor: Actor): Promise<{ file: Uint8Array; filename: string }> {
  const { classes, rows } = await kelasAbsensi(cohortId, termId)
  const [k] = await db.select({ label: cohorts.label }).from(cohorts).where(eq(cohorts.id, cohortId))
  const [t] = await db.select().from(terms).where(eq(terms.id, termId))
  const columns: Column[] = [
    { key: 'nim', header: 'NIM', example: '', text: true },
    { key: 'name', header: 'Nama', example: '' },
    { key: 'note', header: 'Keterangan', example: '' },
    ...classes.flatMap((c, i) => STATUSES.map(([s, label]) => ({ key: `c${i}_${s}`, header: `${c.code} ${label}`, example: '' }))),
    ...STATUSES.map(([s, label]) => ({ key: `total_${s}`, header: `Total ${label}`, example: '' })),
    { key: 'empty', header: 'Belum diisi', example: '' },
  ]
  const data = rows.map((r) => ({
    nim: r.nim, name: r.name, note: r.left ? 'Tidak lagi di kelas' : '',
    ...Object.fromEntries(r.cells.flatMap((c, i) => STATUSES.map(([s]) => [`c${i}_${s}`, c ? c[s] : '']))),
    ...Object.fromEntries(STATUSES.map(([s]) => [`total_${s}`, r.total[s]])),
    empty: r.total.empty,
  }))
  const file = await writeSheet(columns, data)
  await recordDownload({ actorId: actor.id, action: 'cohort.absensi_exported', entityType: 'cohort', entityId: cohortId, after: { termId, count: rows.length }, ip: actor.ip })
  // A name from staff data goes into Content-Disposition, so only safe characters
  return { file, filename: `rekap-absensi-${k.label}-${termView(t).name}`.replace(/[^\w.-]+/g, '-') + '.xlsx' }
}
