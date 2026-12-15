import { z } from '@hono/zod-openapi'
import { and, asc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import type { Actor } from '../../types.ts'
import { recordDownload } from '../audit/service.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { continuedAsSql } from '../students/classes.ts'
import { studentProfiles } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { attendanceSummary } from './attendance.ts'
import { classOfferings, enrollments } from './schema.ts'
import { termNotFound } from './service.ts'
import { firstRow } from '../../lib/rows.ts'

// Rekap absensi of a kelas (SAK-13): each of its classes' own rekap side by side, so the numbers are that rekap's

const Counts = z.object({ hadir: z.number().int(), izin: z.number().int(), sakit: z.number().int(), alpa: z.number().int(), empty: z.number().int() })
type Counts = z.infer<typeof Counts>
export const KelasAbsensi = z.object({
  classes: z.array(z.object({ offeringId: z.string(), code: z.string(), name: z.string() })),
  rows: z.array(z.object({
    studentProfileId: z.string(), nim: z.string(), name: z.string(),
    // No row still in any of the classes (as the class list counts them, berhenti ikut): moved, taken out, or on Cuti or magang, listed for the
    // meetings they were in. A retake from another kelas and a seat kept for a later program are still in.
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
  const listed = [...new Set(summaries.flatMap((s) => s.map((r) => r.studentProfileId)))]
  if (!listed.length) return { classes, rows: [] }
  // One row per student: a student who continued to a later program can sit in one class on the earlier entry's row
  // (their seat) and in another on the later entry's, so the rows group by student and show the newest entry
  const profiles = await db.select({ id: studentProfiles.id, studentId: studentProfiles.studentId, createdAt: studentProfiles.createdAt })
    .from(studentProfiles).where(inArray(studentProfiles.id, listed))
  const studentOf = new Map(profiles.map((p) => [p.id, p.studentId]))
  const newest = new Map<string, (typeof profiles)[number]>()
  for (const p of profiles) if (!newest.has(p.studentId) || p.createdAt > newest.get(p.studentId)!.createdAt) newest.set(p.studentId, p)
  // Still in a class: the rows the class list counts as its students (studentCount in offeringViews)
  const stillIn = new Set((await db.select({ id: enrollments.studentProfileId }).from(enrollments)
    .where(and(inArray(enrollments.offeringId, classes.map((c) => c.offeringId)), inArray(enrollments.studentProfileId, listed), or(isNull(enrollments.leftAt), isNotNull(continuedAsSql)))))
    .map((r) => studentOf.get(r.id)))
  const people = new Map<string, { studentProfileId: string; nim: string; name: string }>()
  for (const s of summaries) for (const r of s) {
    const studentId = studentOf.get(r.studentProfileId)!
    if (r.studentProfileId === newest.get(studentId)!.id || !people.has(studentId)) people.set(studentId, { studentProfileId: newest.get(studentId)!.id, nim: r.nim, name: r.name })
  }
  const rows = [...people].sort(([, a], [, b]) => a.name.localeCompare(b.name) || a.nim.localeCompare(b.nim)).map(([studentId, p]) => {
    const cells = summaries.map((s) => {
      const mine = s.filter((x) => studentOf.get(x.studentProfileId) === studentId)
      return mine.length ? mine.reduce<Counts>(add, ZERO) : null
    })
    return { ...p, left: !stillIn.has(studentId), cells, total: cells.reduce(add, ZERO) }
  })
  return { classes, rows }
}

const STATUSES = [['hadir', 'Hadir'], ['izin', 'Izin'], ['sakit', 'Sakit'], ['alpa', 'Alpa']] as const

/** The same table as .xlsx, audited: the file leaves with names */
export async function exportKelasAbsensi(cohortId: string, termId: string, actor: Actor): Promise<{ file: Uint8Array; filename: string }> {
  const { classes, rows } = await kelasAbsensi(cohortId, termId)
  const k = firstRow(await db.select({ label: cohorts.label }).from(cohorts).where(eq(cohorts.id, cohortId)))
  const t = firstRow(await db.select().from(terms).where(eq(terms.id, termId)))
  const columns: Column[] = [
    { key: 'nim', header: 'NIM', example: '', text: true },
    { key: 'name', header: 'Nama', example: '' },
    { key: 'note', header: 'Keterangan', example: '' },
    ...classes.flatMap((c, i) => STATUSES.map(([s, label]) => ({ key: `c${i}_${s}`, header: `${c.code} ${label}`, example: '' }))),
    ...STATUSES.map(([s, label]) => ({ key: `total_${s}`, header: `Total ${label}`, example: '' })),
    { key: 'empty', header: 'Belum diisi', example: '' },
  ]
  const data = rows.map((r) => ({
    nim: r.nim, name: r.name, note: r.left ? 'Berhenti ikut' : '',
    ...Object.fromEntries(r.cells.flatMap((c, i) => STATUSES.map(([s]) => [`c${i}_${s}`, c ? c[s] : '']))),
    ...Object.fromEntries(STATUSES.map(([s]) => [`total_${s}`, r.total[s]])),
    empty: r.total.empty,
  }))
  const file = await writeSheet(columns, data)
  await recordDownload({ actorId: actor.id, action: 'cohort.absensi_exported', entityType: 'cohort', entityId: cohortId, after: { termId, count: rows.length }, ip: actor.ip })
  // A name from staff data goes into Content-Disposition, so only safe characters
  return { file, filename: `rekap-absensi-${k.label}-${termView(t).name}`.replace(/[^\w.-]+/g, '-') + '.xlsx' }
}
