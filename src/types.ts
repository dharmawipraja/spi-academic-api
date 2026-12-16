export const ROLES = ['admin_sistem', 'staf_akademik', 'pimpinan', 'dosen', 'mahasiswa', 'calon_mahasiswa'] as const

export type Role = (typeof ROLES)[number]

export const STAFF_ROLES = ['admin_sistem', 'staf_akademik', 'pimpinan'] as const
export const EMPLOYEE_ROLES = [...STAFF_ROLES, 'dosen'] as const
export type EmployeeRole = (typeof EMPLOYEE_ROLES)[number]

export const LEVELS = ['d1', 'd2', 'd3'] as const
export type Level = (typeof LEVELS)[number]
// Gelombang masuk: Reguler starts in the Ganjil term, Non-reguler in the Genap term; both share the year's Angkatan (owner, 2026-11-22)
export const INTAKE_WAVES = ['reguler', 'non_reguler'] as const
export type IntakeWave = (typeof INTAKE_WAVES)[number]
export const INTAKE_WAVE_LABELS: Record<IntakeWave, string> = { reguler: 'Reguler', non_reguler: 'Non-reguler' }
export const LEVEL_SEMESTERS: Record<Level, number> = { d1: 2, d2: 4, d3: 6 }
// SPI, 2026-12-01: a student has no kuliah in a magang or tugas akhir semester, so the kurikulum leaves those empty
type SemesterKind = 'kuliah' | 'magang' | 'tugas_akhir'
export const SEMESTER_KINDS: Record<Level, readonly SemesterKind[]> = {
  d1: ['kuliah', 'magang'],
  d2: ['kuliah', 'kuliah', 'magang', 'magang'],
  d3: ['kuliah', 'kuliah', 'magang', 'magang', 'kuliah', 'tugas_akhir'],
}
export const SEMESTER_KIND_LABELS: Record<SemesterKind, string> = { kuliah: 'kuliah', magang: 'magang', tugas_akhir: 'tugas akhir' }
// undefined past the program's last semester
export const semesterKind = (level: Level, semester: number): SemesterKind | undefined => SEMESTER_KINDS[level][semester - 1]
// Students back on campus after terms with no classes (a D3's magang 3-4) are in the semester those terms reach, when one of
// the kelas's programs has kuliah in it (a D3 kelas goes from 2 to 5); otherwise the plain next semester, which Buat kelas
// kuliah skips as a magang semester. Counted in terms gone by, as the students are still In house when the term right after
// semester 2 is prepared. `before`: the kelas's latest earlier classes (term rank and semester); `rank`: the term's.
// Siapkan semester's plan and a student's missingClasses (students/classes.ts) both read it.
// Terms in time order: ganjil comes before genap of the same academic year
export const termRank = (t: { academicYear: number; kind: string }): number => t.academicYear * 2 + (t.kind === 'genap' ? 1 : 0)
/**
 * A kelas's first term as termRank counts terms: Reguler from the Ganjil of its intake year, Non-reguler
 * from the Genap. A term ranked below it comes before the intake, and the kelas has no classes there (SAK-96).
 */
export const intakeRank = (k: { intakeYear: number; intakeWave: string }): number => k.intakeYear * 2 + (k.intakeWave === 'non_reguler' ? 1 : 0)
/** The intake's first term by name, "Genap 2026/2027" */
export const intakeTermName = (k: { intakeYear: number; intakeWave: string }): string => `${k.intakeWave === 'non_reguler' ? 'Genap' : 'Ganjil'} ${k.intakeYear}/${k.intakeYear + 1}`

export const nextKuliah = (before: { rank: number; semester: number }, rank: number, programs: Level[], inHouse: number) => {
  const elapsed = before.semester + rank - before.rank
  return inHouse > 0 && programs.some((l) => semesterKind(l, elapsed) === 'kuliah') ? elapsed : before.semester + 1
}
// SPI's structure, 2026-12-01, the same for every jurusan
// The SKS are what the transkrip prints for the magang and the tugas akhir (SPI, 2026-12-05)
export const PROGRAM_STRUCTURE: Record<Level, { magangSemester: number; magangSks: number; tugasAkhirSemester: number | null; tugasAkhirSks: number | null }> = {
  d1: { magangSemester: 2, magangSks: 600, tugasAkhirSemester: null, tugasAkhirSks: null },
  d2: { magangSemester: 4, magangSks: 900, tugasAkhirSemester: null, tugasAkhirSks: null },
  d3: { magangSemester: 4, magangSks: 900, tugasAkhirSemester: 6, tugasAkhirSks: 4 },
}
export const hasTugasAkhir = (level: Level): boolean => PROGRAM_STRUCTURE[level].tugasAkhirSemester !== null

export type SessionUser = {
  id: string
  name: string
  email: string | null
  roles: Role[]
  mustChangePassword: boolean
}

export type AppEnv = { Variables: { user: SessionUser; sessionId: string } }

export type Actor = { id: string | null; ip: string | null }
