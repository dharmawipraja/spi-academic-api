import { inArray, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { DOCX_MIME, PDF_MIME, renderDocx, renderPdf } from '../../lib/documents.ts'
import type { Block, Doc } from '../../lib/documents.ts'
import { PROGRAM_STRUCTURE } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { studentNilaiOf } from '../magang/grades.ts'
import { latestCourseNilai } from '../offerings/nilai-math.ts'
import { terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { getStudent } from './service.ts'
import type { StudentSummary } from './service.ts'

// Dokumen kelulusan of one Lulus program entry (owner, 2026-12-01): plain layouts until SPI sends its templates

export const DOCUMENTS = ['transkrip', 'sertifikat-kelulusan', 'sertifikat-cambridge'] as const
export type DocumentKind = (typeof DOCUMENTS)[number]
export const FORMATS = ['docx', 'pdf'] as const
export type DocumentFormat = (typeof FORMATS)[number]

const TANGGAL_PANJANG = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
const tanggal = (day: string | null) => (day === null ? '-' : TANGGAL_PANJANG.format(new Date(`${day}T00:00:00Z`)))
// As the Nilai mata kuliah card shows it: a decimal comma; '-' for a nilai not there
const nilai = (n: number | string | null) => (n === null ? '-' : String(Number(n)).replace('.', ','))
const program = (s: StudentSummary) => `${s.level.toUpperCase()} ${s.jurusan.name}`

const text = (t: string, o: Omit<Extract<Block, { kind: 'text' }>, 'kind' | 'text'> = {}): Block => ({ kind: 'text', text: t, ...o })

function certificate(s: StudentSummary, title: string): Doc {
  const center = { align: 'center' as const }
  return {
    orientation: 'landscape',
    blocks: [
      text(title, { ...center, size: 28, bold: true, spaceAfter: 24 }),
      text('diberikan kepada', { ...center, spaceAfter: 12 }),
      text(s.name, { ...center, size: 22, bold: true, spaceAfter: 4 }),
      text(`NIM ${s.nim}`, { ...center, spaceAfter: 18 }),
      text(`telah menyelesaikan program ${program(s)}`, center),
      text(`dan dinyatakan lulus pada ${tanggal(s.statusSince)}`, center),
    ],
  }
}

type Row = { code: string; name: string; final: string | null; sks: number; semester: number; term_id: string }

async function transkrip(s: StudentSummary): Promise<Doc> {
  // The mata kuliah Luluskan read: this entry and its earlier ones, the counted attempt of each course (never a later program's)
  const rows = [...(await db.execute<Row>(sql`select * from (${latestCourseNilai(sql`select ${s.id}::uuid`)}) x`))]
  const termRows = rows.length ? await db.select().from(terms).where(inArray(terms.id, [...new Set(rows.map((r) => r.term_id))])) : []
  const order = (id: string) => { const t = termRows.find((x) => x.id === id)!; return t.academicYear * 2 + (t.kind === 'genap' ? 1 : 0) }
  // One block per term and semester: a retake added by hand in a younger kelas's class shares the term but keeps its own semester
  const groups = [...new Map(rows.map((r) => [`${r.term_id}|${r.semester}`, { termId: r.term_id, semester: r.semester }])).values()]
    .sort((a, b) => order(a.termId) - order(b.termId) || a.semester - b.semester)
  // The magang shows one nilai on the transkrip, the ujian laporan magang's: the average of its three dosen (SPI, 2026-12-05)
  const { ujianLaporan, tugasAkhir } = await studentNilaiOf(db, s.id)
  const magangBlocks = (): Block[] => [text(`Semester ${magangSemester} · Magang`, { bold: true, spaceAfter: 4 }), scoreTable('Nilai ujian laporan magang', magangSks, ujianLaporan?.average ?? null)]
  const blocks: Block[] = [
    text('TRANSKRIP NILAI', { align: 'center', size: 18, bold: true, spaceAfter: 16 }),
    { kind: 'table', headers: ['Nama', s.name], rows: [['NIM', s.nim], ['Program', s.level.toUpperCase()], ['Jurusan', s.jurusan.name], ['Tanggal lulus', tanggal(s.statusSince)]], widths: [1, 3] },
  ]
  // Magang and tugas akhir sit in their program's semesters (PROGRAM_STRUCTURE, SPI 2026-12-01): magang before the first class block of a later semester
  const { magangSemester, magangSks, tugasAkhirSemester, tugasAkhirSks } = PROGRAM_STRUCTURE[s.level]
  const magangAt = groups.findIndex((g) => g.semester > magangSemester)
  const scoreTable = (label: string, sks: number | null, score: number | string | null): Block => ({ kind: 'table', headers: ['Penilaian', 'SKS', 'Nilai'], rows: [[label, String(sks), nilai(score)]], widths: [4, 1, 1] })
  groups.forEach(({ termId, semester }, i) => {
    if (i === (magangAt === -1 ? groups.length : magangAt)) blocks.push(...magangBlocks())
    const courses = rows.filter((r) => r.term_id === termId && r.semester === semester).sort((a, b) => a.code.localeCompare(b.code))
    blocks.push(text(`Semester ${semester} · ${termView(termRows.find((t) => t.id === termId)!).name}`, { bold: true, spaceAfter: 4 }))
    blocks.push({ kind: 'table', headers: ['Kode', 'Mata kuliah', 'SKS', 'Nilai'], rows: courses.map((c) => [c.code, c.name, String(c.sks), nilai(c.final)]), widths: [1, 4, 1, 1] })
  })
  if (magangAt === -1) blocks.push(...magangBlocks())
  if (tugasAkhirSemester !== null) {
    blocks.push(text(`Semester ${tugasAkhirSemester} · Tugas akhir`, { bold: true, spaceAfter: 4 }), scoreTable('Nilai tugas akhir', tugasAkhirSks, tugasAkhir?.average ?? null))
  }
  return { orientation: 'portrait', blocks }
}

const belumLulus = () => new AppError(409, 'BELUM_LULUS', 'Dokumen kelulusan hanya untuk program yang sudah Lulus.')

/** One dokumen kelulusan of a Lulus program entry, built from today's data; each download is audited */
export async function studentDocument(profileId: string, kind: DocumentKind, format: DocumentFormat, actor: Actor): Promise<{ file: Uint8Array; filename: string; mime: string }> {
  const s = await getStudent(profileId)
  if (s.status !== 'lulus') throw belumLulus()
  const doc = kind === 'transkrip' ? await transkrip(s) : certificate(s, kind === 'sertifikat-kelulusan' ? 'SERTIFIKAT KELULUSAN' : 'SERTIFIKAT CAMBRIDGE')
  const file = format === 'docx' ? await renderDocx(doc) : await renderPdf(doc)
  await recordAudit({ actorId: actor.id, action: 'student.document_downloaded', entityType: 'student_profile', entityId: profileId, after: { document: kind, format }, ip: actor.ip })
  // The NIM goes in Content-Disposition, so only safe characters
  return { file, filename: `${kind}-${s.nim.replace(/[^\w.-]+/g, '-')}.${format}`, mime: format === 'docx' ? DOCX_MIME : PDF_MIME }
}
