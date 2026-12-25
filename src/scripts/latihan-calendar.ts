// What the practice copy (latihan.ts) reads from the day it is reset: the semesters it runs in, and the names and dates
// the session kit's cards must share with its data. The story is the same in both kinds of semester: the newest intake is
// in its semester 1 with the kelas kuliah, Reguler in a Ganjil and Non-reguler in a Genap, and the intakes behind it are
// on magang or have graduated.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { writeSheet, writeTemplate } from '../lib/spreadsheet.ts'
import { formatTanggal, witaDate, witaDayStart } from '../lib/time.ts'
import { kelasCode } from '../modules/cohorts/service.ts'
import { STUDENT_COLUMNS } from '../modules/students/import.ts'
import { usualTermDates } from '../modules/terms/service.ts'
import type { TermKind } from '../modules/terms/schema.ts'
import { INTAKE_WAVE_LABELS, termRank } from '../types.ts'
import type { IntakeWave, Level } from '../types.ts'
import { termOn } from './seed-classes.ts'
import { entryOf } from './seed-demo.ts'

export type Intake = { year: number; wave: IntakeWave }

/** The day `days` before a `YYYY-MM-DD` day */
export const daysBefore = (day: string, days: number) => new Date(Date.parse(day) - days * 86_400_000).toISOString().slice(0, 10)
const earlier = (a: string, b: string) => a < b ? a : b
const yearOf = (day: string) => Number(day.slice(0, 4))

// The first days of a semester have no meetings held yet, for the absensi and the leave of Tugas 3, so the running one
// began at least this long ago. 31 days before 1 February is still in January: a Genap keeps the year it must start in.
const RUNNING_DAYS = 31
/** Last year's graduates were Lulus this many days ago */
export const GRADUATED_DAYS = 398
/** Tugas 3's leave and Tugas 9's work began this many days ago: after the absensi the copy has, the semester's first three weeks */
export const LEAVE_DAYS = 7

export function practiceCalendar(today: string) {
  const rank = termRank(termOn(witaDayStart(today)))
  // n semesters from the one running today
  const term = (n: number) => {
    const at = { academicYear: Math.floor((rank + n) / 2), kind: ((rank + n) % 2 ? 'genap' : 'ganjil') as TermKind }
    return { ...at, ...usualTermDates(at.academicYear, at.kind) }
  }
  const intake = (back: number): Intake => { const t = term(-back); return { year: t.academicYear, wave: t.kind === 'genap' ? 'non_reguler' : 'reguler' } }
  const running = term(0)
  const startsOn = earlier(running.startsOn, daysBefore(today, RUNNING_DAYS))
  return {
    previous: { ...term(-1), endsOn: daysBefore(startsOn, 1) },
    running: { ...running, startsOn },
    next: term(1),
    // The intakes, by how long before the newest they began: one semester, a year (on magang) and two years (last year's graduates)
    newest: intake(0), semesterBefore: intake(1), yearBefore: intake(2), twoYearsBefore: intake(4),
    /** A student's first day: when their intake began, or with the running semester when that is still to come */
    entryDay: (i: Intake) => earlier(witaDate(entryOf(i.year, i.wave)), daysBefore(today, RUNNING_DAYS)),
    graduatedYear: yearOf(daysBefore(today, GRADUATED_DAYS)),
    openRound: `Gelombang Latihan ${yearOf(today)}`,
  }
}

/** SPI's NIM: number, angkatan, the month the intake began, intake year */
export const nimOf = (n: number, i: Intake) => `${n}.${String(i.year).slice(2)}.${String(entryOf(i.year, i.wave).getUTCMonth() + 1).padStart(2, '0')}.${i.year}`

const KIND: Record<TermKind, string> = { ganjil: 'Ganjil', genap: 'Genap' }
export const termName = (t: { academicYear: number; kind: TermKind }) => `${KIND[t.kind]} ${t.academicYear}/${t.academicYear + 1}`

/** The words of docs/usability/kit.md that follow the day of the reset, by their name between curly braces there */
export function kitWords(today: string): Record<string, string> {
  const c = practiceCalendar(today)
  const kelas = (jurusanCode: string, letter: string, i = c.newest, level: Level = 'd1') => kelasCode({ jurusanCode, level, intakeYear: i.year, intakeWave: i.wave, letter })
  return {
    semester: termName(c.running), semester_singkat: KIND[c.running.kind],
    berikutnya: termName(c.next), berikutnya_singkat: KIND[c.next.kind],
    tanggal_berikutnya: `${formatTanggal(c.next.startsOn)} – ${formatTanggal(c.next.endsOn)}`,
    masuk: `${c.newest.year} (${INTAKE_WAVE_LABELS[c.newest.wave]})`, angkatan: String(c.newest.year).slice(2),
    fbs_a: kelas('FBS', 'A'), fbs_b: kelas('FBS', 'B'), fbp_a: kelas('FBP', 'A'), hk_a: kelas('HK', 'A'), fbs_a_d2: kelas('FBS', 'A', c.newest, 'd2'),
    fbs_lama: kelas('FBS', 'A', c.yearBefore), fbs_lama_d3: kelas('FBS', 'A', c.twoYearsBefore, 'd3'),
    nim_gede: nimOf(1006, c.newest),
    sejak: formatTanggal(daysBefore(today, LEAVE_DAYS)),
    lulusan: String(c.graduatedYear), gelombang: c.openRound,
  }
}

export const fillKit = (kit: string, words: Record<string, string>) => kit.replace(/\{(\w+)\}/g, (_, name: string) => {
  const word = words[name]
  if (word === undefined) throw new Error(`The kit has {${name}}, which kitWords does not know`)
  return word
})

export const KIT = 'docs/usability/kit.md'

/** The kit filled in for the copy made today, with Tugas 11's two Excel files as the app's import has them now */
export async function writeKit(today: string, folder: string): Promise<void> {
  const words = kitWords(today)
  const { newest } = practiceCalendar(today)
  // The two students of the kit's Excel row, whose NIMs the fake kasir knows
  const newStudents = [
    { nim: '26HK1005', name: 'Ni Wayan Sukerti', gender: 'Perempuan', birthPlace: 'Gianyar', birthDate: '2008-03-14', phone: '081233445501' },
    { nim: '26HK1006', name: 'I Gusti Ngurah Rai', gender: 'Laki-laki', birthPlace: 'Badung', birthDate: '2007-11-02', phone: '081233445502' },
  ].map((s) => ({ ...s, intakeYear: String(newest.year), intakeWave: INTAKE_WAVE_LABELS[newest.wave], angkatan: words.angkatan!, level: 'D1', jurusan: 'HK', status: 'In house', label: words.hk_a! }))
  await mkdir(folder, { recursive: true })
  await writeFile(`${folder}/kit.md`, fillKit(await readFile(KIT, 'utf8'), words))
  await writeFile(`${folder}/template-mahasiswa.xlsx`, await writeTemplate(STUDENT_COLUMNS))
  await writeFile(`${folder}/mahasiswa-baru.xlsx`, await writeSheet(STUDENT_COLUMNS, newStudents))
}
