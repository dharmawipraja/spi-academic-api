import { z } from '@hono/zod-openapi'
import type { CandidateState } from './schema.ts'

// Status wisuda as people read it. Kept apart from candidates.ts so the students module can use it without a cycle.
export const GRADUATION_STATUSES = ['belum_bayar', 'sudah_bayar', 'wisuda', 'tidak_ikut', 'sudah_diwisuda', 'menunggu', 'dikeluarkan'] as const
export const GraduationStatus = z.enum(GRADUATION_STATUSES).openapi('GraduationStatus')
export type GraduationStatus = z.infer<typeof GraduationStatus>

export const GRADUATION_STATUS_LABELS: Record<GraduationStatus, string> = {
  belum_bayar: 'Belum bayar',
  sudah_bayar: 'Sudah bayar',
  wisuda: 'Wisuda',
  tidak_ikut: 'Tidak ikut',
  sudah_diwisuda: 'Sudah diwisuda',
  menunggu: 'Menunggu gelombang berikutnya',
  dikeluarkan: 'Dikeluarkan',
}

export function displayStatus(c: { status: CandidateState; feePaidAt: Date | null; roundId: string | null }): GraduationStatus {
  if (c.status !== 'calon') return c.status
  if (c.roundId === null) return 'menunggu'
  return c.feePaidAt ? 'sudah_bayar' : 'belum_bayar'
}

// Biaya kuliah lunas: a Total bayar was entered (a typed 0 is a full scholarship) and nothing is left of it
export const tuitionLunas = (p: { totalFee: number | null; outstandingBalance: number | null }): boolean => p.totalFee !== null && p.outstandingBalance === 0
