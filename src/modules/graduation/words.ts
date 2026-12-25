import { z } from '@hono/zod-openapi'
import { AppError } from '../../lib/errors.ts'
import type { LulusVia } from './schema.ts'

// The wisuda words. The view that decides them, wisuda_status, is in schema.ts so drizzle-kit
// sees it; it is re-exported here. Nothing here imports the students module, which reads these.
export { wisudaStatus } from './schema.ts'

export const WISUDA_WORDS = ['belum_bayar', 'belum_lunas', 'terdaftar', 'tidak_ikut', 'menunggu', 'sudah_diwisuda', 'batal'] as const
export const WisudaWord = z.enum(WISUDA_WORDS).openapi('WisudaWord')
export type WisudaWord = z.infer<typeof WisudaWord>

export const WISUDA_WORD_LABELS: Record<WisudaWord, string> = {
  belum_bayar: 'Belum bayar',
  belum_lunas: 'Biaya kuliah belum lunas',
  terdaftar: 'Terdaftar',
  tidak_ikut: 'Tidak ikut',
  menunggu: 'Menunggu gelombang wisuda berikutnya',
  sudah_diwisuda: 'Sudah diwisuda',
  batal: 'Batal wisuda',
}

// Why a Menunggu student waits: the laporan came after the open gelombang's Pendaftaran tutup, Tidak ikut or Tidak hadir
// at the latest closed gelombang, or no gelombang is open
const WAITING_BECAUSE = ['lulus_setelah_tutup', 'tidak_ikut', 'tidak_hadir', 'belum_ada_gelombang'] as const
export const WaitingBecause = z.enum(WAITING_BECAUSE).openapi('WaitingBecause')
export type WaitingBecause = z.infer<typeof WaitingBecause>

// Biaya kuliah lunas: a Total bayar is known (kasir's 0 means not entered yet and is stored as null) and nothing is left of it, or more than all of it was paid. A program the
// student went on from counts as lunas: it was lunas to become Lulus, and a total raised later for the next program (one
// payment account per student) must not hold back the finished program's wisuda. While kasir has no Total bayar, the
// entry's Lunas, dikonfirmasi keuangan tick decides (SAK-111); once kasir has one, kasir decides and the tick no longer
// counts. wisuda_status's lunas and Luluskan are this rule in SQL or in their own reads. students/filter.ts paymentOf is not
// quite: the lists show what kasir says of the account now, so there a program the student went on from isn't lunas by itself.
export const tuitionLunas = (p: { totalFee: number | null; outstandingBalance: number | null; hasLaterProgram?: boolean; lunasConfirmedAt?: Date | string | null }): boolean =>
  !!p.hasLaterProgram || (p.totalFee === null ? !!p.lunasConfirmedAt : p.outstandingBalance !== null && p.outstandingBalance <= 0)

/** Lunas by Staf Akademik's tick, not kasir's figures: the lists say "dikonfirmasi keuangan" next to Lunas */
export const lunasByTick = (p: { totalFee: number | null; hasLaterProgram?: boolean; lunasConfirmedAt?: Date | string | null }): boolean =>
  !p.hasLaterProgram && p.totalFee === null && !!p.lunasConfirmedAt

/** The Urungkan that takes back a Lulus, named by the step that made it */
export const lulusUndoNameOf = (via: LulusVia | null | undefined): string => via === 'unggah' ? 'Urungkan unggah laporan' : 'Urungkan lulus'

/** "Rp 1.000.000" */
export const rupiah = (n: number): string => `Rp ${n.toLocaleString('id-ID')}`

/** What a student still needs for wisuda, in order: the fee tick, then biaya kuliah with its sisa. Empty: "✓ Lengkap". */
export function missingOf(r: { feePaidAt: Date | null; lunas: boolean; sisa: number | null }): string[] {
  return [
    ...(r.feePaidAt ? [] : ['Biaya wisuda']),
    ...(r.lunas ? [] : [`Biaya kuliah · ${r.sisa === null ? 'Total bayar belum diisi' : `sisa ${rupiah(r.sisa)}`}`]),
  ]
}

/**
 * The day a Lulus entry joins a gelombang by (joinDaySql: the laporan akhir's, a D3's tugas akhir's). Every Lulus entry
 * has a laporan (src/db/invariants.ts), so a missing day is a record
 * written by hand: it stops the action with a message that says what to do, instead of guessing a gelombang.
 */
export function laporanDayOf(day: string | null, who: { nim: string; name: string }): string {
  if (day) return day
  throw new AppError(409, 'LAPORAN_TIDAK_ADA', `Dokumen akhir ${who.name} (${who.nim}) (laporan akhir, atau tugas akhir untuk D3) tidak tercatat, padahal ia Lulus. Urungkan lulus untuk mahasiswa ini, lalu unggah dokumen akhirnya lagi.`)
}
