export const ROLES = ['admin_sistem', 'staf_akademik', 'staf_keuangan', 'pimpinan', 'dosen', 'mahasiswa', 'calon_mahasiswa'] as const

export type Role = (typeof ROLES)[number]

export type SessionUser = {
  id: string
  name: string
  email: string | null
  roles: Role[]
  mustChangePassword: boolean
}

export type AppEnv = { Variables: { user: SessionUser; sessionId: string } }

export type Actor = { id: string | null; ip: string | null }
