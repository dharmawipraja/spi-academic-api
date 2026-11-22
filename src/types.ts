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

export type SessionUser = {
  id: string
  name: string
  email: string | null
  roles: Role[]
  mustChangePassword: boolean
}

export type AppEnv = { Variables: { user: SessionUser; sessionId: string } }

export type Actor = { id: string | null; ip: string | null }
