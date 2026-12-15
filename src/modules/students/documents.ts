import { desc, eq, lt } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { DOCX_MIME, PDF_MIME, renderDocx, renderPdf } from '../../lib/documents.ts'
import type { Block, Doc } from '../../lib/documents.ts'
import { witaNextDayStart } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit, recordDownload } from '../audit/service.ts'
import { jurusan } from '../jurusan/schema.ts'
import { assignCertificateNumber, certificateLabel, getSettings, lockCertificate } from '../settings/service.ts'
import type { Settings } from '../settings/service.ts'
import { terms } from '../terms/schema.ts'
import { getStudent } from './service.ts'
import type { StudentSummary } from './service.ts'
import { transkripOf } from './transkrip.ts'
import type { Transkrip, TranskripRow } from './transkrip.ts'
import { firstRow } from '../../lib/rows.ts'
import { dayParts } from '../../lib/time.ts'

// Dokumen kelulusan of one Lulus program entry: the transkrip on SPI's template (spec 2026-12-06-template-spi §3), and the
// sertifikat kelulusan still plain (owner, 2026-12-01)

export const DOCUMENTS = ['transkrip', 'sertifikat-kelulusan'] as const
type DocumentKind = (typeof DOCUMENTS)[number]
export const FORMATS = ['docx', 'pdf'] as const
type DocumentFormat = (typeof FORMATS)[number]

const TANGGAL_PANJANG = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
const tanggal = (day: string | null) => (day === null ? '-' : TANGGAL_PANJANG.format(new Date(`${day}T00:00:00Z`)))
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

/** The academic year of a day no started term reaches: July to December is Y/Y+1, January to June Y-1/Y */
export const fallbackAcademicYear = (day: string): number => {
  const [year, month] = dayParts(day)
  return month >= 7 ? year : year - 1
}

type TranskripData = { s: StudentSummary & { statusSince: string }; settings: Settings; label: string; transkrip: Transkrip; bidangStudi: string; academicYear: number }

// String() already prints as the template does: 92, 88.2, 7.5, 3375
const lecture = (r: TranskripRow) => (r.nameIndonesian && r.nameIndonesian !== r.name ? `${r.nameIndonesian}\n${r.name}` : r.name)

function transkripDoc({ s, settings: k, label, transkrip: t, bidangStudi, academicYear }: TranskripData): Doc {
  const lulus = tanggal(s.statusSince)
  const born = s.birthPlace && s.birthDate ? `${s.birthPlace}, ${tanggal(s.birthDate)}` : '-'
  const programName = { d1: k.programNameD1, d2: k.programNameD2, d3: k.programNameD3 }[s.level]
  return {
    orientation: 'portrait',
    // 9 pt keeps a D3's ~21 rows, the signatures and the footer on one A4 page, as SPI's sample is
    size: 9,
    blocks: [
      { kind: 'fields', rows: [['Tahun Akademik', `${academicYear}/${academicYear + 1}`]] },
      text('TRANSKRIP NILAI', { align: 'center', size: 14, bold: true, spaceAfter: 2 }),
      text(`No Sertifikat: ${label}`, { align: 'center', spaceAfter: 8 }),
      { kind: 'fields', rows: [['Nama', s.name], ['Nomor Induk', s.nim], ['Tempat/Tanggal Lahir', born], ['Program', programName], ['Jurusan', k.jurusanLabel], ['Bidang Studi', bidangStudi], ['Tanggal Kelulusan', lulus]] },
      {
        kind: 'table',
        headers: ['No', 'Mata Kuliah / Lecture', 'Kredit', 'Angka', 'Huruf', 'K.N'],
        rows: [
          ...t.rows.map((r) => [`${r.no}.`, lecture(r), String(r.kredit), String(r.angka), r.letter, String(r.kn)]),
          ['', 'TOTAL', String(t.totalKredit), '', '', String(t.totalKn)],
        ],
        widths: [1, 7, 1.5, 1.5, 1.5, 1.5],
        size: 9,
      },
      text(`IPK (Indeks Prestasi Kumulatif)  ${t.ipk === null ? '-' : t.ipk.toFixed(2)}`, { bold: true }),
      {
        kind: 'signatures',
        // Three blank lines to sign in on both sides, the two names on one line
        left: ['', '', 'Mengetahui,', '', '', '', k.directorName, 'Direktur', 'Director'],
        right: [`${k.city}, ${lulus}`, `${k.schoolNameId} (${k.schoolShortName})`, k.schoolNameEn, '', '', '', k.headOfEducationName, 'Kepala Bidang Pendidikan dan Pelatihan', 'Head of Education and Training Division'],
      },
      {
        kind: 'footer',
        lines: [`LEMBAGA PELATIHAN KERJA ${k.schoolNameId.toUpperCase()} (${k.schoolShortName})`, k.schoolNameEn, `Ijin Operasional No. : ${k.licenseNumber}`, `Operational License Number : ${k.licenseNumber}`],
      },
    ],
  }
}

const belumLulus = () => new AppError(409, 'BELUM_LULUS', 'Dokumen kelulusan hanya untuk program yang sudah Lulus.')
const belumDikonfirmasi = () => new AppError(409, 'PENGATURAN_BELUM_DIKONFIRMASI', 'Pengaturan dokumen belum disimpan. Minta Admin Sistem memeriksa dan menyimpan halaman Pengaturan dokumen dulu.')
const belumLengkap = (n: number) => new AppError(409, 'TRANSKRIP_BELUM_LENGKAP', `Transkrip belum lengkap: ${n} nilai belum ada, jadi belum bisa diunduh dan belum diberi nomor sertifikat. Urungkan lulus (atau Urungkan unggah laporan, bila Lulus-nya tercatat bersama unggahan laporan), lengkapi nilainya, lalu Luluskan lagi.`)

/**
 * Everything the transkrip prints, read in one transaction that gives the entry its No Sertifikat (once) and audits the
 * download. Refused, with nothing written, while Pengaturan was never saved or the transkrip has a row missing. The bytes are made after it ends: the settings row
 * lock it holds is the one every download and Pengaturan save waits on.
 */
async function transkripSnapshot(profileId: string, format: DocumentFormat, actor: Actor): Promise<TranskripData> {
  return db.transaction(async (tx) => {
    if ((await getStudent(profileId, tx)).status !== 'lulus') throw belumLulus()
    if ((await getSettings(tx)).confirmedAt === null) throw belumDikonfirmasi()
    // The settings row, then the entry: an Urungkan lulus of it has finished or waits, so what is read below holds
    await lockCertificate(tx, profileId)
    const s = await getStudent(profileId, tx)
    if (s.status !== 'lulus') throw belumLulus()
    // Only Luluskan makes Lulus, and it always dates the period
    if (s.statusSince === null) throw new Error(`transkrip: Lulus entry ${profileId} has no Tanggal Kelulusan`)
    const graduatedOn = s.statusSince
    const transkrip = await transkripOf(tx, profileId)
    // A number is for good, so never on a transkrip with a row left out (an exam with no average, a class with no nilai)
    // A Lulus entry has no 0 (Luluskan needs every nilai above 0); were one there, its row would be missing from the print
    if (transkrip.missing + transkrip.failed > 0) throw belumLengkap(transkrip.missing + transkrip.failed)
    const settings = await getSettings(tx)
    const { number, label } = await assignCertificateNumber(tx, profileId, (n) => certificateLabel(n, settings, { angkatan: s.angkatan, level: s.level, graduatedOn }))
    const { nameIndonesian } = firstRow(await tx.select({ nameIndonesian: jurusan.nameIndonesian }).from(jurusan).where(eq(jurusan.id, s.jurusan.id)))
    const [term] = await tx.select({ year: terms.academicYear }).from(terms).where(lt(terms.startedAt, witaNextDayStart(graduatedOn))).orderBy(desc(terms.startedAt)).limit(1)
    await recordAudit({ actorId: actor.id, action: 'student.document_downloaded', entityType: 'student', entityId: profileId, after: { document: 'transkrip', format, certificateNumber: number }, ip: actor.ip }, tx)
    return { s: { ...s, statusSince: graduatedOn }, settings, label, transkrip, bidangStudi: nameIndonesian ?? s.jurusan.name, academicYear: term?.year ?? fallbackAcademicYear(graduatedOn) }
  })
}

async function output(s: StudentSummary, kind: DocumentKind, format: DocumentFormat, doc: Doc) {
  const file = format === 'docx' ? await renderDocx(doc) : await renderPdf(doc)
  // The NIM goes in Content-Disposition, so only safe characters
  return { file, filename: `${kind}-${s.nim.replace(/[^\w.-]+/g, '-')}.${format}`, mime: format === 'docx' ? DOCX_MIME : PDF_MIME }
}

/** One dokumen kelulusan of a Lulus program entry, built from today's data; each download is audited */
export async function studentDocument(profileId: string, kind: DocumentKind, format: DocumentFormat, actor: Actor): Promise<{ file: Uint8Array; filename: string; mime: string }> {
  if (kind === 'transkrip') {
    const data = await transkripSnapshot(profileId, format, actor)
    return output(data.s, kind, format, transkripDoc(data))
  }
  const s = await getStudent(profileId)
  if (s.status !== 'lulus') throw belumLulus()
  const out = await output(s, kind, format, certificate(s, 'SERTIFIKAT KELULUSAN'))
  await recordDownload({ actorId: actor.id, action: 'student.document_downloaded', entityType: 'student', entityId: profileId, after: { document: kind, format }, ip: actor.ip })
  return out
}
