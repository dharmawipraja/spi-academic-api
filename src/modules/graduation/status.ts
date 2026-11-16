import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import { graduationCandidates } from './schema.ts'
import type { CandidateState } from './schema.ts'

// Status wisuda as people read it. Kept apart from candidates.ts so the students module can use it without a cycle.
export const GRADUATION_STATUSES = ['belum_bayar', 'sudah_bayar', 'wisuda', 'tidak_ikut', 'sudah_diwisuda', 'menunggu', 'dikeluarkan'] as const
export const GraduationStatus = z.enum(GRADUATION_STATUSES).openapi('GraduationStatus')
export type GraduationStatus = z.infer<typeof GraduationStatus>

// Status wisuda as the Mahasiswa screens show it, four words; the seven stages above stay for the Wisuda page's actions
export const WISUDA_STATUSES = ['bisa_wisuda', 'wisuda', 'tidak_ikut', 'keluar_wisuda'] as const
export const WisudaStatus = z.enum(WISUDA_STATUSES).openapi('WisudaStatus')
export type WisudaStatus = z.infer<typeof WisudaStatus>

export const WISUDA_STATUS_LABELS: Record<WisudaStatus, string> = {
  bisa_wisuda: 'Bisa wisuda',
  wisuda: 'Wisuda',
  tidak_ikut: 'Tidak ikut',
  keluar_wisuda: 'Keluar wisuda',
}

const WISUDA_OF: Record<CandidateState, WisudaStatus> = {
  calon: 'bisa_wisuda',
  wisuda: 'wisuda',
  sudah_diwisuda: 'wisuda',
  tidak_ikut: 'tidak_ikut',
  dikeluarkan: 'keluar_wisuda',
}
export const wisudaStatusOf = (state: CandidateState): WisudaStatus => WISUDA_OF[state]

// The mapping again in SQL, on purpose: literals are written inline because a bound value would break a GROUP BY on it. A test keeps it in step with WISUDA_OF. Null when the student has no wisuda record.
export const wisudaStatusSql = sql<string>`case ${graduationCandidates.status} when 'calon' then 'bisa_wisuda' when 'wisuda' then 'wisuda' when 'sudah_diwisuda' then 'wisuda' when 'tidak_ikut' then 'tidak_ikut' when 'dikeluarkan' then 'keluar_wisuda' end`

export const GRADUATION_STATUS_LABELS: Record<GraduationStatus, string> = {
  belum_bayar: WISUDA_STATUS_LABELS.bisa_wisuda,
  sudah_bayar: WISUDA_STATUS_LABELS.bisa_wisuda,
  menunggu: WISUDA_STATUS_LABELS.bisa_wisuda,
  wisuda: WISUDA_STATUS_LABELS.wisuda,
  sudah_diwisuda: WISUDA_STATUS_LABELS.wisuda,
  tidak_ikut: WISUDA_STATUS_LABELS.tidak_ikut,
  dikeluarkan: WISUDA_STATUS_LABELS.keluar_wisuda,
}

export function displayStatus(c: { status: CandidateState; feePaidAt: Date | null; roundId: string | null }): GraduationStatus {
  if (c.status !== 'calon') return c.status
  if (c.roundId === null) return 'menunggu'
  return c.feePaidAt ? 'sudah_bayar' : 'belum_bayar'
}

// Biaya kuliah lunas: a Total bayar is known (kasir's 0 means not entered yet and is stored as null) and nothing is left of it, or more than all of it was paid. A program the
// student went on from counts as lunas: it was lunas to become Lulus, and a total raised later for the next program (one
// payment account per student) must not hold back the finished program's wisuda.
export const tuitionLunas = (p: { totalFee: number | null; outstandingBalance: number | null; hasLaterProgram?: boolean }): boolean =>
  !!p.hasLaterProgram || (p.totalFee !== null && p.outstandingBalance !== null && p.outstandingBalance <= 0)
