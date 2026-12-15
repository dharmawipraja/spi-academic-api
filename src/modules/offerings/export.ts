import { eq } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import type { Actor, SessionUser } from '../../types.ts'
import { recordDownload } from '../audit/service.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { attendanceSummary } from './attendance.ts'
import { COMPONENTS } from './nilai-math.ts'
import { getNilaiSheet, nilaiColumns, nilaiMark } from './nilai.ts'
import { classOfferings } from './schema.ts'
import { allOfferings, termNotFound } from './service.ts'
import type { OfferingFilter } from './service.ts'
import { firstRow } from '../../lib/rows.ts'

// Excel downloads of the Kelas kuliah pages, in the words and order the screens use

const DAY = ['', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu']
// A name from staff data goes into Content-Disposition, so only safe characters
const fileName = (s: string) => `${s.replace(/[^\w.-]+/g, '-')}.xlsx`

const LIST_COLUMNS: Column[] = [
  { key: 'kelas', header: 'Kelas', example: '', text: true },
  { key: 'code', header: 'Kode', example: '', text: true },
  { key: 'course', header: 'Mata Kuliah', example: '' },
  { key: 'sks', header: 'SKS', example: '' },
  { key: 'semester', header: 'Semester', example: '' },
  { key: 'dosen', header: 'Dosen', example: '' },
  { key: 'jadwal', header: 'Jadwal', example: '' },
  { key: 'students', header: 'Mahasiswa', example: '' },
  { key: 'nilai', header: 'Nilai lengkap', example: '', text: true },
  { key: 'note', header: 'Keterangan', example: '' },
]

/** The Kelas kuliah list of a semester (optionally one kelas), every page, sorted as on screen */
export async function exportOfferings(q: OfferingFilter): Promise<{ file: Uint8Array; filename: string }> {
  const [term] = await db.select().from(terms).where(eq(terms.id, q.termId))
  if (!term) throw termNotFound()
  const rows = (await allOfferings(q)).map((o) => ({
    kelas: o.cohort.name,
    code: o.course.code,
    course: o.course.name,
    sks: o.course.sks,
    semester: o.semester,
    dosen: o.lecturers.map((l) => l.name).join(', '),
    jadwal: o.slots.map((s) => `${DAY[s.day]} ${s.startsAt}-${s.endsAt}${s.room ? `, ${s.room}` : ''}`).join('; '),
    students: o.studentCount,
    nilai: `${o.nilaiComplete}/${o.nilaiTotal}`,
    note: o.cancelled ? 'Dibatalkan' : '',
  }))
  return { file: await writeSheet(LIST_COLUMNS, rows), filename: fileName(`kelas-kuliah-${termView(term).name}`) }
}

const ABSENSI_COLUMNS: Column[] = [
  { key: 'note', header: 'Keterangan', example: '' },
  { key: 'hadir', header: 'Hadir', example: '' },
  { key: 'izin', header: 'Izin', example: '' },
  { key: 'sakit', header: 'Sakit', example: '' },
  { key: 'alpa', header: 'Alpa', example: '' },
  { key: 'empty', header: 'Belum diisi', example: '' },
]
// The class list's word for a student who stopped (SAK-79): moved, removed, or on Cuti or magang
const LEFT = 'Berhenti ikut'

/**
 * One kelas kuliah: each student's rekap absensi and nilai on one row. A student with absensi who is no longer on the nilai
 * sheet (moved or removed) still gets a row, as on the rekap. Audited: the file leaves with names and nilai.
 */
export async function exportClass(offeringId: string, viewer: SessionUser, actor: Actor): Promise<{ file: Uint8Array; filename: string }> {
  const sheet = await getNilaiSheet(offeringId, viewer)
  const absensi = await attendanceSummary(offeringId)
  const k = firstRow(await db.select({ code: courses.code, kelas: cohorts.label }).from(classOfferings)
    .innerJoin(courses, eq(courses.id, classOfferings.courseId)).innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId)).where(eq(classOfferings.id, offeringId)))
  const [nim, name, ...scoreColumns] = nilaiColumns(sheet.weights)
  const columns = [nim, name, ...ABSENSI_COLUMNS, ...scoreColumns, { key: 'final', header: 'Nilai Akhir', example: '' }]

  const people = new Map<string, { nim: string; name: string }>()
  for (const r of [...sheet.rows, ...absensi]) people.set(r.studentProfileId, { nim: r.nim, name: r.name })
  const rows = [...people].sort(([, a], [, b]) => a.name.localeCompare(b.name) || a.nim.localeCompare(b.nim)).map(([id, p]) => {
    const n = sheet.rows.find((r) => r.studentProfileId === id)
    const a = absensi.find((r) => r.studentProfileId === id)
    return {
      ...p,
      // A row that counts for the student's later program still in the class is their seat (continuedAs)
      note: !n || (n.left && !n.continuedAs) ? LEFT : '',
      hadir: a?.hadir ?? 0, izin: a?.izin ?? 0, sakit: a?.sakit ?? 0, alpa: a?.alpa ?? 0, empty: a?.empty ?? 0,
      ...Object.fromEntries(COMPONENTS.map((c) => [c, n?.scores[c] ?? ''])),
      final: n?.final ?? '',
    }
  })
  // Its nilai columns can be uploaded back, so it carries the template's mark (SAK-98)
  const file = await writeSheet(columns, rows, nilaiMark(offeringId, `${k.code} ${k.kelas}`, sheet))
  await recordDownload({ actorId: actor.id, action: 'class_offering.exported', entityType: 'class_offering', entityId: offeringId, after: { count: rows.length }, ip: actor.ip })
  return { file, filename: fileName(`kelas-kuliah-${k.code}-${k.kelas}`) }
}
