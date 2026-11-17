// The mahasiswa flow as a table: a student in one situation, someone does one thing, and what must happen. Written
// from the designs and the owner's decisions, not read from the code. test/transitions.test.ts runs every row; the
// sign-off document for Staf Akademik is made from the same rows (Indonesian columns).
// Sources: TS = 2026-11-12-three-statuses-design.md (section); WD = 2026-11-08-wisuda-design.md; O12 = the owner on
// 2026-11-12 (only a Training student whose biaya kuliah is lunas becomes Lulus; Lanjut program keeps the NIM);
// M = the owner's Magang decision of 2026-11-08; R2 = the second audit round's fixes the owner approved on 2026-11-13;
// Q1 = the owner on 2026-11-14 (an active semester first); D5 = spi-campus-system-design.md §5; L15 = the owner on
// 2026-11-15 (2026-11-15-lanjut-program-design.md: Lanjut program before or after Lulus, Naik program); MW17 =
// 2026-11-17-magang-wisuda-redesign-design.md (a magang is its own record: Mulai magang is the one way into Training,
// Selesai magang the way back to In house, Cuti and Keluar end it as Berhenti). A source ending
// "to confirm" has no written decision behind it, and the sign-off document flags the row.
import type { Level } from '../src/types.ts'

export type State =
  | 'in_house' | 'training' | 'training_moved' | 'returned' | 'training_round_open' | 'training_unpaid' | 'cuti' | 'keluar'
  | 'lulus_bisa' | 'lulus_bisa_paid' | 'lulus_wisuda' | 'lulus_tidak_ikut' | 'lulus_keluar_wisuda' | 'lulus_landbase'
  | 'round_future_ceremony' | 'round_calon_left' | 'round_ready' | 'round_with_tidak_ikut' | 'lulus_closed_round'
  | 'lulus_paid_tuition_unpaid' | 'round_ready_tuition_unpaid'
  | 'kelas_with_classes' | 'kelas_with_classes_no_term' | 'kelas_no_classes' | 'kelas_no_classes_no_term'
  // naik: D1 upgraded to D2 before Lulus (the row runs on D1; ctx.newProfileId is D2); lulus_continued: a Lulus D1 with a D2 entry;
  // naik_kelas: as naik, from kelas A; naik_d2_*: as naik, and the D2 has since joined a kelas with classes, started magang, or gone Cuti
  | 'naik' | 'lulus_continued' | 'naik_kelas' | 'naik_d2_classes' | 'naik_d2_ojt' | 'naik_d2_cuti'

export type Action =
  | { do: 'status'; to: 'in_house' | 'training' | 'cuti' | 'keluar'; reason?: boolean; via?: 'bulk'; tomorrow?: boolean }
  | { do: 'mulai_magang' } | { do: 'selesai_magang'; on?: 'before_move' } | { do: 'pindah_tempat'; on?: 'before_start' } | { do: 'ganti_pembimbing' } | { do: 'pindah_by_dosen'; whose: 'own' | 'other' } | { do: 'upload' } | { do: 'batalkan_lulus' }
  | { do: 'wisuda'; action: 'tandai_bayar' | 'tetapkan_wisuda' | 'batalkan_wisuda' | 'tidak_ikut' | 'batalkan_tidak_ikut' }
  | { do: 'keluarkan' } | { do: 'batal_keluar_wisuda' } | { do: 'tutup' }
  | { do: 'alumni'; to: 'landbase' | null; tomorrow?: boolean } | { do: 'batalkan_lanjut' } | { do: 'lanjut_program'; level?: Level; jurusan?: 'FBS' | 'HK' } | { do: 'ubah_program' }
  | { do: 'pindah_kelas' } | { do: 'buat_kelas_kuliah' }

// What can be read off a student afterwards; only the fields named are compared
// kelas: the open kelas's label; classes: the labels of the kelas whose kelas kuliah the student is in
// magang: the latest magang as '<selesai, berhenti or ongoing>:<its current place>'; places: how many places it has
export type Snap = { study: string; wisuda: string | null; fee: boolean; inRound: boolean; alumni: string | null; reason: string | null; ojt: string | null; profiles: number; kelas: string | null; classes: string; magang: string | null; places: number }

export type Row = {
  situasi: string; aksi: string; oleh: string; hasil: string; source: string
  state: State; action: Action
  // allowed: the student ends as `to`, with an audit row; refused: nothing about them changes and nothing is audited,
  // and the API answers `answer`: its error code, or 'skipped' for a bulk action that names the student as left out
  allowed: boolean; to?: Partial<Snap>; answer?: string
}

const STAF = 'Staf Akademik'
export const ROWS: Row[] = [
  // Status perkuliahan, by hand
  { situasi: 'In house', aksi: 'Ubah status ke Training', oleh: STAF, hasil: 'Ditolak: Training dimulai dengan Mulai magang', source: 'MW17§5', state: 'in_house', action: { do: 'status', to: 'training' }, allowed: false, answer: 'USE_MULAI_MAGANG' },
  { situasi: 'Training', aksi: 'Ubah status ke In house', oleh: STAF, hasil: 'Ditolak: mahasiswa yang kembali dari tempat magang dicatat dengan Selesai magang', source: 'MW17§5', state: 'training', action: { do: 'status', to: 'in_house' }, allowed: false, answer: 'USE_SELESAI_MAGANG' },
  { situasi: 'Training', aksi: 'Ubah status ke Cuti dengan alasan', oleh: STAF, hasil: 'Menjadi Cuti; magangnya berakhir (Berhenti) pada tanggal itu', source: 'MW17§5', state: 'training', action: { do: 'status', to: 'cuti', reason: true }, allowed: true, to: { study: 'cuti', reason: 'Alasan uji', magang: 'berhenti:Hotel A' } },
  { situasi: 'Training', aksi: 'Ubah status massal ke In house', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: Training kembali ke In house lewat Selesai magang', source: 'MW17§5', state: 'training', action: { do: 'status', to: 'in_house', via: 'bulk' }, allowed: false, answer: 'skipped:SEDANG_MAGANG' },
  { situasi: 'In house', aksi: 'Ubah status ke Cuti tanpa alasan', oleh: STAF, hasil: 'Ditolak: Cuti perlu alasan', source: 'O12', state: 'in_house', action: { do: 'status', to: 'cuti' }, allowed: false, answer: 'STATUS_REASON_REQUIRED' },
  { situasi: 'In house', aksi: 'Ubah status ke Cuti dengan alasan', oleh: STAF, hasil: 'Menjadi Cuti, alasannya disimpan', source: 'TS§3.1, O12', state: 'in_house', action: { do: 'status', to: 'cuti', reason: true }, allowed: true, to: { study: 'cuti', reason: 'Alasan uji' } },
  { situasi: 'In house', aksi: 'Ubah status ke Cuti dengan alasan, Sejak besok', oleh: STAF, hasil: 'Ditolak: Sejak tidak boleh melewati hari ini; status dicatat pada harinya', source: 'the owner on 2026-11-14', state: 'in_house', action: { do: 'status', to: 'cuti', reason: true, tomorrow: true }, allowed: false, answer: 'VALIDATION_ERROR' },
  { situasi: 'In house', aksi: 'Ubah status ke Keluar tanpa alasan', oleh: STAF, hasil: 'Ditolak: Keluar perlu alasan', source: 'O12', state: 'in_house', action: { do: 'status', to: 'keluar' }, allowed: false, answer: 'STATUS_REASON_REQUIRED' },
  { situasi: 'Training', aksi: 'Ubah status ke Keluar dengan alasan', oleh: STAF, hasil: 'Menjadi Keluar (tidak bisa masuk aplikasi lagi); magangnya berakhir (Berhenti)', source: 'TS§3.1, O12, MW17§5', state: 'training', action: { do: 'status', to: 'keluar', reason: true }, allowed: true, to: { study: 'keluar', reason: 'Alasan uji', magang: 'berhenti:Hotel A' } },
  { situasi: 'Cuti', aksi: 'Ubah status ke In house', oleh: STAF, hasil: 'Kembali In house, alasan cuti dihapus', source: 'TS§3.1', state: 'cuti', action: { do: 'status', to: 'in_house' }, allowed: true, to: { study: 'in_house', reason: null } },
  { situasi: 'Keluar', aksi: 'Ubah status ke In house (salah input)', oleh: STAF, hasil: 'Kembali In house', source: 'TS§3.1', state: 'keluar', action: { do: 'status', to: 'in_house' }, allowed: true, to: { study: 'in_house', reason: null } },
  { situasi: 'Lulus', aksi: 'Ubah status ke In house lewat formulir', oleh: STAF, hasil: 'Ditolak: status Lulus tidak bisa diubah tangan; jalan kembali hanya Batalkan lulus', source: 'TS§4', state: 'lulus_bisa', action: { do: 'status', to: 'in_house' }, allowed: false, answer: 'STATUS_LOCKED' },
  { situasi: 'Lulus', aksi: 'Ubah status massal ke Cuti', oleh: STAF, hasil: 'Dilewati dan disebut di hasil; mahasiswa lain tetap diubah', source: 'TS§4', state: 'lulus_bisa', action: { do: 'status', to: 'cuti', reason: true, via: 'bulk' }, allowed: false, answer: 'skipped' },
  { situasi: 'Naik program', aksi: 'Ubah status ke In house lewat formulir', oleh: STAF, hasil: 'Ditolak: status Naik program tidak diubah tangan', source: 'L15', state: 'naik', action: { do: 'status', to: 'in_house' }, allowed: false, answer: 'STATUS_LOCKED' },
  { situasi: 'Naik program', aksi: 'Ubah status massal ke Keluar', oleh: STAF, hasil: 'Dilewati dan disebut di hasil; mahasiswa lain tetap diubah', source: 'L15', state: 'naik', action: { do: 'status', to: 'keluar', reason: true, via: 'bulk' }, allowed: false, answer: 'skipped' },

  // Magang
  { situasi: 'In house', aksi: 'Mulai magang dengan tempat OJT dan pembimbing', oleh: STAF, hasil: 'Menjadi Training sejak hari Mulai, dengan magang yang berjalan di tempat OJT dan dengan pembimbing itu', source: 'M, MW17§5', state: 'in_house', action: { do: 'mulai_magang' }, allowed: true, to: { study: 'training', ojt: 'Hotel B', magang: 'ongoing:Hotel B', places: 1 } },
  { situasi: 'Cuti', aksi: 'Mulai magang', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang', source: 'M, MW17§5', state: 'cuti', action: { do: 'mulai_magang' }, allowed: false, answer: 'skipped:BUKAN_IN_HOUSE' },
  { situasi: 'Naik program', aksi: 'Mulai magang', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang', source: 'M, L15, MW17§5', state: 'naik', action: { do: 'mulai_magang' }, allowed: false, answer: 'skipped:BUKAN_IN_HOUSE' },

  { situasi: 'Training', aksi: 'Selesai magang', oleh: STAF, hasil: 'Menjadi In house pada hari itu; magangnya Selesai dan menunggu laporan; kelas dan kelas kuliah tidak berubah', source: 'MW17§5', state: 'training', action: { do: 'selesai_magang' }, allowed: true, to: { study: 'in_house', magang: 'selesai:Hotel A', classes: '' } },
  { situasi: 'In house', aksi: 'Selesai magang', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: hanya mahasiswa Training yang selesai magang', source: 'MW17§5', state: 'in_house', action: { do: 'selesai_magang' }, allowed: false, answer: 'skipped:TIDAK_SEDANG_MAGANG' },
  { situasi: 'Sudah selesai magang (In house)', aksi: 'Selesai magang', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: magangnya sudah selesai', source: 'MW17§5', state: 'returned', action: { do: 'selesai_magang' }, allowed: false, answer: 'skipped:TIDAK_SEDANG_MAGANG' },
  { situasi: 'Sudah selesai magang (In house)', aksi: 'Mulai magang', oleh: STAF, hasil: 'Menjadi Training lagi dengan magang baru; magang yang selesai tetap tercatat', source: 'MW17§5', state: 'returned', action: { do: 'mulai_magang' }, allowed: true, to: { study: 'training', ojt: 'Hotel B', magang: 'ongoing:Hotel B', places: 1 } },
  { situasi: 'Training', aksi: 'Pindah tempat ke Hotel B', oleh: STAF, hasil: 'Tetap Training dan magang yang sama; tempat baru dari hari itu', source: 'MW17§5', state: 'training', action: { do: 'pindah_tempat' }, allowed: true, to: { study: 'training', ojt: 'Hotel B', magang: 'ongoing:Hotel B', places: 2 } },
  { situasi: 'Training', aksi: 'Pindah tempat bertanggal sebelum Mulai', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: tanggal pindah harus setelah awal tempat sekarang', source: 'MW17§5', state: 'training', action: { do: 'pindah_tempat', on: 'before_start' }, allowed: false, answer: 'skipped:TANGGAL_PINDAH' },
  { situasi: 'Training sudah pindah ke Hotel B', aksi: 'Pindah tempat ke Hotel B', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: sudah di tempat itu', source: 'MW17§5', state: 'training_moved', action: { do: 'pindah_tempat' }, allowed: false, answer: 'skipped:TEMPAT_SAMA' },
  { situasi: 'Training sudah pindah ke Hotel B', aksi: 'Selesai magang bertanggal sebelum pindah', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: magang tidak bisa berakhir sebelum tempat sekarang dimulai', source: 'MW17§5', state: 'training_moved', action: { do: 'selesai_magang', on: 'before_move' }, allowed: false, answer: 'skipped:TANGGAL_SELESAI' },
  { situasi: 'Training sudah pindah ke Hotel B', aksi: 'Selesai magang', oleh: STAF, hasil: 'Menjadi In house; magangnya Selesai di tempat terakhir dengan kedua tempat tercatat', source: 'MW17§5', state: 'training_moved', action: { do: 'selesai_magang' }, allowed: true, to: { study: 'in_house', magang: 'selesai:Hotel B', places: 2 } },
  { situasi: 'Training', aksi: 'Ganti pembimbing', oleh: STAF, hasil: 'Magang yang berjalan memakai pembimbing baru; tempat dan status tetap', source: 'MW17§5', state: 'training', action: { do: 'ganti_pembimbing' }, allowed: true, to: { study: 'training', ojt: 'Hotel A', magang: 'ongoing:Hotel A', places: 1 } },
  { situasi: 'In house', aksi: 'Ganti pembimbing', oleh: STAF, hasil: 'Dilewati dan disebut di hasil: hanya mahasiswa Training', source: 'MW17§5', state: 'in_house', action: { do: 'ganti_pembimbing' }, allowed: false, answer: 'skipped:TIDAK_SEDANG_MAGANG' },
  { situasi: 'Training, dibimbing dosen ini', aksi: 'Pindah tempat', oleh: 'Dosen pembimbingnya', hasil: 'Tetap Training; tempat OJT berganti dari hari itu', source: 'M, MW17§5', state: 'training', action: { do: 'pindah_by_dosen', whose: 'own' }, allowed: true, to: { study: 'training', ojt: 'Hotel B', magang: 'ongoing:Hotel B', places: 2 } },
  { situasi: 'Training, dibimbing dosen lain', aksi: 'Pindah tempat', oleh: 'Dosen lain', hasil: 'Tidak berubah dan tidak menyebut mahasiswanya: dosen hanya bisa memindahkan mahasiswa bimbingannya', source: 'M, MW17§5', state: 'training', action: { do: 'pindah_by_dosen', whose: 'other' }, allowed: false, answer: 'skipped' },
  { situasi: 'In house yang magangnya sudah selesai, pembimbing terakhirnya dosen ini', aksi: 'Pindah tempat', oleh: 'Dosen pembimbingnya', hasil: 'Tidak berubah: dosen hanya memindahkan mahasiswa Training', source: 'M, MW17§5', state: 'returned', action: { do: 'pindah_by_dosen', whose: 'own' }, allowed: false, answer: 'skipped' },

  // Syarat lulus: the laporan akhir
  { situasi: 'Training, biaya kuliah lunas, belum ada gelombang terbuka', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Menjadi Lulus dan Bisa wisuda; menunggu gelombang berikutnya', source: 'TS§3.2, TS§4, O12, WD', state: 'training', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon', inRound: false, fee: false } },
  { situasi: 'Training, biaya kuliah lunas, ada gelombang terbuka', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Menjadi Lulus dan Bisa wisuda, langsung masuk gelombang itu', source: 'TS§3.2, WD', state: 'training_round_open', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon', inRound: true, fee: false } },
  { situasi: 'Training, biaya kuliah belum lunas', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Ditolak: biaya kuliah harus lunas dulu', source: 'O12', state: 'training_unpaid', action: { do: 'upload' }, allowed: false, answer: 'TUITION_UNPAID' },
  { situasi: 'In house', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Ditolak: hanya mahasiswa Training yang bisa Lulus', source: 'O12', state: 'in_house', action: { do: 'upload' }, allowed: false, answer: 'NOT_STUDYING' },
  { situasi: 'Cuti', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Ditolak, dengan alasannya', source: 'TS§4', state: 'cuti', action: { do: 'upload' }, allowed: false, answer: 'NOT_STUDYING' },
  { situasi: 'Naik program', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Ditolak: program yang ditinggalkan karena Naik program tidak diluluskan', source: 'L15', state: 'naik', action: { do: 'upload' }, allowed: false, answer: 'NOT_STUDYING' },
  { situasi: 'Lulus, Bisa wisuda', aksi: 'Unggah laporan akhir lagi (ganti file)', oleh: STAF, hasil: 'Laporan diganti; tetap Lulus dan Bisa wisuda, tanggal lulus tidak berubah', source: 'TS§4', state: 'lulus_bisa', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon' } },
  { situasi: 'Lulus, Keluar wisuda', aksi: 'Unggah laporan akhir lagi', oleh: STAF, hasil: 'Kembali Bisa wisuda (jalan kembali bila dikeluarkan karena salah)', source: 'TS§5', state: 'lulus_keluar_wisuda', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon' } },

  { situasi: 'Lulus, gelombangnya sudah ditutup (Sudah diwisuda)', aksi: 'Unggah laporan akhir lagi (ganti file)', oleh: STAF, hasil: 'Laporan diganti; tetap Sudah diwisuda', source: 'R2 (replaces WD§6, which refused it)', state: 'lulus_closed_round', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'sudah_diwisuda' } },

  // Batalkan lulus
  { situasi: 'Lulus, Bisa wisuda, biaya wisuda belum dicentang, tanpa status alumni', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Kembali Training; data wisuda dihapus, laporan ke tempat sampah Drive', source: 'TS§4 lets staff choose In house or Training; O12 (only Training becomes Lulus) implies Training: to confirm', state: 'lulus_bisa', action: { do: 'batalkan_lulus' }, allowed: true, to: { study: 'training', wisuda: null } },
  { situasi: 'Lulus, biaya wisuda sudah dicentang', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Ditolak', source: 'TS§4', state: 'lulus_bisa_paid', action: { do: 'batalkan_lulus' }, allowed: false, answer: 'LULUS_LOCKED' },
  { situasi: 'Lulus, sudah punya status alumni (Landbase)', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Ditolak', source: 'TS§4', state: 'lulus_landbase', action: { do: 'batalkan_lulus' }, allowed: false, answer: 'LULUS_LOCKED' },
  { situasi: 'Lulus, Wisuda', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Ditolak: hanya selama Bisa wisuda', source: 'TS§4', state: 'lulus_wisuda', action: { do: 'batalkan_lulus' }, allowed: false, answer: 'LULUS_LOCKED' },
  { situasi: 'Lulus D1, sudah lanjut ke D2', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Ditolak: program D2 dimulai berdasarkan kelulusan D1', source: 'L15', state: 'lulus_continued', action: { do: 'batalkan_lulus' }, allowed: false, answer: 'HAS_LATER_PROGRAM' },

  // Status wisuda
  { situasi: 'Bisa wisuda', aksi: 'Tandai biaya wisuda sudah dibayar', oleh: STAF, hasil: 'Biaya wisuda tercentang; tetap Bisa wisuda', source: 'WD, TS§5', state: 'lulus_bisa', action: { do: 'wisuda', action: 'tandai_bayar' }, allowed: true, to: { wisuda: 'calon', fee: true } },
  { situasi: 'Bisa wisuda, biaya wisuda sudah dibayar, biaya kuliah lunas', aksi: 'Tetapkan Wisuda', oleh: STAF, hasil: 'Menjadi Wisuda', source: 'WD, TS§3.3', state: 'lulus_bisa_paid', action: { do: 'wisuda', action: 'tetapkan_wisuda' }, allowed: true, to: { wisuda: 'wisuda', fee: true } },
  { situasi: 'Bisa wisuda, biaya wisuda belum dibayar', aksi: 'Tetapkan Wisuda', oleh: STAF, hasil: 'Dilewati: biaya wisuda harus dibayar dulu', source: 'TS§3.3, WD', state: 'lulus_bisa', action: { do: 'wisuda', action: 'tetapkan_wisuda' }, allowed: false, answer: 'skipped:BIAYA_WISUDA_BELUM' },
  { situasi: 'Wisuda', aksi: 'Batalkan Wisuda', oleh: STAF, hasil: 'Kembali Bisa wisuda; biaya wisuda tetap tercentang', source: 'WD', state: 'lulus_wisuda', action: { do: 'wisuda', action: 'batalkan_wisuda' }, allowed: true, to: { wisuda: 'calon', fee: true } },
  { situasi: 'Bisa wisuda', aksi: 'Tidak ikut, dengan alasan', oleh: STAF, hasil: 'Menjadi Tidak ikut', source: 'TS§3.3', state: 'lulus_bisa', action: { do: 'wisuda', action: 'tidak_ikut' }, allowed: true, to: { wisuda: 'tidak_ikut' } },
  { situasi: 'Bisa wisuda, biaya wisuda sudah dibayar, tetapi biaya kuliah ternyata belum lunas (kasir mengoreksi jumlahnya)', aksi: 'Tetapkan Wisuda', oleh: STAF, hasil: 'Dilewati: biaya kuliah harus lunas, tanpa pengecualian', source: 'WD§3', state: 'lulus_paid_tuition_unpaid', action: { do: 'wisuda', action: 'tetapkan_wisuda' }, allowed: false, answer: 'skipped:BIAYA_KULIAH_BELUM_LUNAS' },
  { situasi: 'Wisuda', aksi: 'Tidak ikut, dengan alasan (mundur setelah ditetapkan)', oleh: STAF, hasil: 'Menjadi Tidak ikut', source: 'WD§5', state: 'lulus_wisuda', action: { do: 'wisuda', action: 'tidak_ikut' }, allowed: true, to: { wisuda: 'tidak_ikut' } },
  { situasi: 'Tidak ikut', aksi: 'Batalkan Tidak ikut', oleh: STAF, hasil: 'Kembali Bisa wisuda', source: 'WD', state: 'lulus_tidak_ikut', action: { do: 'wisuda', action: 'batalkan_tidak_ikut' }, allowed: true, to: { wisuda: 'calon' } },
  { situasi: 'Bisa wisuda', aksi: 'Keluarkan dari wisuda, dengan alasan', oleh: STAF, hasil: 'Menjadi Keluar wisuda; tidak pernah ikut gelombang lagi', source: 'TS§3.3, TS§5', state: 'lulus_bisa', action: { do: 'keluarkan' }, allowed: true, to: { wisuda: 'dikeluarkan', inRound: false } },
  { situasi: 'Keluar wisuda', aksi: 'Batalkan keluar wisuda', oleh: STAF, hasil: 'Kembali Bisa wisuda, di tempatnya semula: gelombang yang sama bila masih terbuka; kalau tidak, seperti laporan yang baru diunggah', source: 'the flow fixes of 2026-11-12; back where they were: the owner, 2026-11-16', state: 'lulus_keluar_wisuda', action: { do: 'batal_keluar_wisuda' }, allowed: true, to: { wisuda: 'calon' } },

  // Tutup gelombang
  { situasi: 'Gelombang dengan mahasiswa Wisuda, upacara belum berlangsung', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Ditolak: gelombang ditutup setelah upacara', source: 'R2', state: 'round_future_ceremony', action: { do: 'tutup' }, allowed: false, answer: 'CEREMONY_NOT_PASSED' },
  { situasi: 'Gelombang yang upacaranya sudah lewat, masih ada yang Bisa wisuda', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Ditolak: semua harus Wisuda atau Tidak ikut dulu', source: 'WD', state: 'round_calon_left', action: { do: 'tutup' }, allowed: false, answer: 'ROUND_NOT_READY:pending' },
  { situasi: 'Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda tetapi biaya kuliahnya belum lunas', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Ditolak: jumlahnya perlu dikoreksi di kasir, atau batalkan Wisuda-nya dulu', source: 'WD§3', state: 'round_ready_tuition_unpaid', action: { do: 'tutup' }, allowed: false, answer: 'ROUND_NOT_READY:unpaidTuition' },
  { situasi: 'Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Tercatat Wisuda di gelombang itu (final); status alumni menjadi Alumni', source: 'TS§3.4, TS§6', state: 'round_ready', action: { do: 'tutup' }, allowed: true, to: { wisuda: 'sudah_diwisuda', alumni: 'alumni' } },
  { situasi: 'Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Pindah ke gelombang berikutnya sebagai Bisa wisuda; status alumni menjadi Alumni', source: 'TS§3.4, TS§6', state: 'round_with_tidak_ikut', action: { do: 'tutup' }, allowed: true, to: { wisuda: 'calon', inRound: false, alumni: 'alumni' } },

  // Status alumni
  { situasi: 'Lulus, Bisa wisuda', aksi: 'Ubah status alumni ke Landbase dengan tempat kerja', oleh: STAF, hasil: 'Menjadi Landbase (boleh sebelum wisuda)', source: 'TS§6', state: 'lulus_bisa', action: { do: 'alumni', to: 'landbase' }, allowed: true, to: { alumni: 'landbase' } },
  { situasi: 'Lulus, Bisa wisuda', aksi: 'Ubah status alumni ke Landbase dengan tempat kerja, Sejak besok', oleh: STAF, hasil: 'Ditolak: Sejak tidak boleh melewati hari ini; status alumni dicatat pada harinya', source: 'the owner on 2026-11-14', state: 'lulus_bisa', action: { do: 'alumni', to: 'landbase', tomorrow: true }, allowed: false, answer: 'VALIDATION_ERROR' },
  { situasi: 'In house', aksi: 'Ubah status alumni ke Landbase', oleh: STAF, hasil: 'Dilewati: status alumni hanya untuk mahasiswa Lulus', source: 'TS§2, TS§6', state: 'in_house', action: { do: 'alumni', to: 'landbase' }, allowed: false, answer: 'skipped' },
  { situasi: 'Lulus, gelombangnya sudah ditutup', aksi: 'Hapus status alumni', oleh: STAF, hasil: 'Ditolak: lulusan gelombang yang ditutup tetap punya status alumni', source: 'TS§6 (alumni at closing); the refusal itself is from the flow fixes, not a design line: to confirm', state: 'lulus_closed_round', action: { do: 'alumni', to: null }, allowed: false, answer: 'ALUMNI_LOCKED:nims' },

  // Program
  { situasi: 'In house D1', aksi: 'Lanjut program ke D2', oleh: STAF, hasil: 'Data baru D2 In house dengan NIM yang sama; data D1 menjadi Naik program dan keluar dari kelasnya', source: 'L15', state: 'in_house', action: { do: 'lanjut_program' }, allowed: true, to: { study: 'naik_program', profiles: 2, kelas: null } },
  { situasi: 'Cuti D1', aksi: 'Lanjut program ke D2', oleh: STAF, hasil: 'Data baru D2 In house; data D1 menjadi Naik program, alasan cuti dihapus', source: 'L15', state: 'cuti', action: { do: 'lanjut_program' }, allowed: true, to: { study: 'naik_program', reason: null, profiles: 2 } },
  { situasi: 'Lulus D1', aksi: 'Lanjut program ke D2', oleh: STAF, hasil: 'Data baru D2 dengan NIM yang sama; data D1 tetap Lulus', source: 'O12, L15', state: 'lulus_bisa', action: { do: 'lanjut_program' }, allowed: true, to: { study: 'lulus', profiles: 2 } },
  { situasi: 'Training', aksi: 'Lanjut program', oleh: STAF, hasil: 'Ditolak: selesaikan atau hentikan magang dulu', source: 'L15', state: 'training', action: { do: 'lanjut_program' }, allowed: false, answer: 'TRAINING_IN_PROGRESS' },
  { situasi: 'Keluar', aksi: 'Lanjut program', oleh: STAF, hasil: 'Ditolak', source: 'L15', state: 'keluar', action: { do: 'lanjut_program' }, allowed: false, answer: 'NOT_CONTINUABLE' },
  { situasi: 'In house D1', aksi: 'Lanjut program ke D1', oleh: STAF, hasil: 'Ditolak: program baru harus lebih tinggi', source: 'L15', state: 'in_house', action: { do: 'lanjut_program', level: 'd1' }, allowed: false, answer: 'PROGRAM_ORDER' },
  { situasi: 'In house D1 FBS', aksi: 'Lanjut program ke D2 HK', oleh: STAF, hasil: 'Ditolak: program baru harus di jurusan yang sama', source: 'L15', state: 'in_house', action: { do: 'lanjut_program', jurusan: 'HK' }, allowed: false, answer: 'PROGRAM_ORDER' },
  { situasi: 'In house D1', aksi: 'Lanjut program ke D3', oleh: STAF, hasil: 'Boleh melompati satu program; data D1 menjadi Naik program', source: 'L15', state: 'in_house', action: { do: 'lanjut_program', level: 'd3' }, allowed: true, to: { study: 'naik_program', profiles: 2 } },
  { situasi: 'Naik program (D1, sudah lanjut ke D2)', aksi: 'Lanjut program dari data D1', oleh: STAF, hasil: 'Ditolak', source: 'L15', state: 'naik', action: { do: 'lanjut_program' }, allowed: false, answer: 'NOT_CONTINUABLE' },
  { situasi: 'Lulus D1, sudah lanjut ke D2', aksi: 'Lanjut program dari data D1', oleh: STAF, hasil: 'Ditolak: lanjut program hanya dari data program terbaru', source: 'L15', state: 'lulus_continued', action: { do: 'lanjut_program' }, allowed: false, answer: 'NOT_NEWEST_PROGRAM' },
  { situasi: 'In house D1 di kelas A, sudah punya kelas kuliah semester ini', aksi: 'Lanjut program ke D2', oleh: STAF, hasil: 'Data D1 menjadi Naik program, keluar dari kelas A dan dari kelas kuliahnya mulai semester ini', source: 'L15', state: 'kelas_with_classes', action: { do: 'lanjut_program' }, allowed: true, to: { study: 'naik_program', kelas: null, classes: '' } },
  { situasi: 'Naik program D1, sudah lanjut ke D2', aksi: 'Batalkan lanjut program (dari data D2)', oleh: STAF, hasil: 'Data D2 dihapus; data D1 kembali In house', source: 'L15', state: 'naik', action: { do: 'batalkan_lanjut' }, allowed: true, to: { study: 'in_house', profiles: 1 } },
  { situasi: 'Lulus D1, sudah lanjut ke D2', aksi: 'Batalkan lanjut program (dari data D2)', oleh: STAF, hasil: 'Data D2 dihapus; data D1 tetap Lulus', source: 'L15', state: 'lulus_continued', action: { do: 'batalkan_lanjut' }, allowed: true, to: { study: 'lulus', profiles: 1 } },
  { situasi: 'In house, data pertama (bukan hasil Lanjut program)', aksi: 'Batalkan lanjut program', oleh: STAF, hasil: 'Ditolak: tidak ada yang dibatalkan', source: 'L15', state: 'in_house', action: { do: 'batalkan_lanjut' }, allowed: false, answer: 'NOT_CONTINUED' },
  { situasi: 'Naik program D1, data D2 sudah punya kelas kuliah', aksi: 'Batalkan lanjut program (dari data D2)', oleh: STAF, hasil: 'Ditolak: program baru sudah dipakai', source: 'L15', state: 'naik_d2_classes', action: { do: 'batalkan_lanjut' }, allowed: false, answer: 'CONTINUE_IN_USE' },
  { situasi: 'Naik program D1, data D2 sudah mulai magang', aksi: 'Batalkan lanjut program (dari data D2)', oleh: STAF, hasil: 'Ditolak: program baru sudah dipakai', source: 'L15', state: 'naik_d2_ojt', action: { do: 'batalkan_lanjut' }, allowed: false, answer: 'CONTINUE_IN_USE' },
  { situasi: 'Naik program D1, data D2 sudah Cuti', aksi: 'Batalkan lanjut program (dari data D2)', oleh: STAF, hasil: 'Ditolak: program baru bukan In house lagi', source: 'L15', state: 'naik_d2_cuti', action: { do: 'batalkan_lanjut' }, allowed: false, answer: 'CONTINUE_IN_USE' },
  { situasi: 'Naik program', aksi: 'Ubah program (D1 ke D2) lewat formulir', oleh: STAF, hasil: 'Ditolak: program data Naik program tidak diubah', source: 'L15', state: 'naik', action: { do: 'ubah_program' }, allowed: false, answer: 'PROGRAM_LOCKED' },
  { situasi: 'Lulus', aksi: 'Ubah program (D1 ke D2) lewat formulir', oleh: STAF, hasil: 'Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program', source: 'R2', state: 'lulus_bisa', action: { do: 'ubah_program' }, allowed: false, answer: 'PROGRAM_LOCKED' },
  { situasi: 'In house', aksi: 'Ubah program (D1 ke D2) lewat formulir', oleh: STAF, hasil: 'Program berubah', source: 'TS§3.1', state: 'in_house', action: { do: 'ubah_program' }, allowed: true, to: { study: 'in_house', profiles: 1 } },
  { situasi: 'In house di kelas A, sudah punya kelas kuliah semester ini', aksi: 'Ubah program (D1 ke D2) lewat formulir', oleh: STAF, hasil: 'Ditolak: program hanya bisa dikoreksi sebelum ada kelas kuliah', source: 'L15', state: 'kelas_with_classes', action: { do: 'ubah_program' }, allowed: false, answer: 'PROGRAM_HAS_CLASSES' },

  // Kelas and kelas kuliah (Q1 = the owner on 2026-11-14: these wait for an active semester)
  { situasi: 'In house di kelas A, sudah punya kelas kuliah semester ini', aksi: 'Pindah ke kelas B', oleh: STAF, hasil: 'Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B', source: 'R2', state: 'kelas_with_classes', action: { do: 'pindah_kelas' }, allowed: true, to: { kelas: 'B', classes: 'B' } },
  { situasi: 'Naik program D1, dulu di kelas A', aksi: 'Pindah ke kelas B', oleh: STAF, hasil: 'Ditolak: data Naik program tidak masuk kelas lagi', source: 'L15', state: 'naik_kelas', action: { do: 'pindah_kelas' }, allowed: false, answer: 'PROGRAM_LOCKED' },
  { situasi: 'In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif', aksi: 'Pindah ke kelas B', oleh: STAF, hasil: 'Ditolak: aktifkan semester dulu, agar kelas kuliahnya ikut pindah dengan benar', source: 'Q1', state: 'kelas_with_classes_no_term', action: { do: 'pindah_kelas' }, allowed: false, answer: 'NO_ACTIVE_TERM' },
  { situasi: 'In house di kelas A, kelas kuliahnya belum dibuat', aksi: 'Buat kelas kuliah untuk kelas A', oleh: STAF, hasil: 'Kelas kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya', source: 'D5', state: 'kelas_no_classes', action: { do: 'buat_kelas_kuliah' }, allowed: true, to: { kelas: 'A', classes: 'A' } },
  { situasi: 'In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif', aksi: 'Buat kelas kuliah untuk kelas A', oleh: STAF, hasil: 'Ditolak: aktifkan semester dulu', source: 'Q1', state: 'kelas_no_classes_no_term', action: { do: 'buat_kelas_kuliah' }, allowed: false, answer: 'NO_ACTIVE_TERM' },
]
