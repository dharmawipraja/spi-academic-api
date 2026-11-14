// The mahasiswa flow as a table: a student in one situation, someone does one thing, and what must happen. Written
// from the designs and the owner's decisions, not read from the code. test/transitions.test.ts runs every row; the
// sign-off document for Staf Akademik is made from the same rows (Indonesian columns).
// Sources: TS = 2026-11-12-three-statuses-design.md (section); WD = 2026-11-08-wisuda-design.md; O12 = the owner on
// 2026-11-12 (only a Training student whose biaya kuliah is lunas becomes Lulus; Lanjut program keeps the NIM);
// M = the owner's Magang decision of 2026-11-08; R2 = the second audit round's fixes the owner approved on 2026-11-13.

export type State =
  | 'in_house' | 'in_house_placed' | 'training' | 'training_round_open' | 'training_unpaid' | 'cuti' | 'keluar'
  | 'lulus_bisa' | 'lulus_bisa_paid' | 'lulus_wisuda' | 'lulus_tidak_ikut' | 'lulus_keluar_wisuda' | 'lulus_landbase'
  | 'round_future_ceremony' | 'round_calon_left' | 'round_ready' | 'round_with_tidak_ikut' | 'lulus_closed_round'

export type Action =
  | { do: 'status'; to: 'in_house' | 'training' | 'cuti' | 'keluar'; reason?: boolean; via?: 'bulk' }
  | { do: 'mulai_magang' } | { do: 'upload' } | { do: 'batalkan_lulus' }
  | { do: 'wisuda'; action: 'tandai_bayar' | 'tetapkan_wisuda' | 'batalkan_wisuda' | 'tidak_ikut' | 'batalkan_tidak_ikut' }
  | { do: 'keluarkan' } | { do: 'batal_keluar_wisuda' } | { do: 'tutup' }
  | { do: 'alumni'; to: 'landbase' | null } | { do: 'lanjut_program' } | { do: 'ubah_program' }
  | { do: 'ojt_by_dosen'; whose: 'own' | 'other' }

// What can be read off a student afterwards; only the fields named are compared
export type Snap = { study: string; wisuda: string | null; fee: boolean; inRound: boolean; alumni: string | null; reason: string | null; ojt: string | null; profiles: number }

export type Row = {
  situasi: string; aksi: string; oleh: string; hasil: string; source: string
  state: State; action: Action
  // allowed: the student ends as `to`, with an audit row; refused: nothing about them changes and nothing is audited
  allowed: boolean; to?: Partial<Snap>
}

const STAF = 'Staf Akademik'
export const ROWS: Row[] = [
  // Status perkuliahan, by hand
  { situasi: 'In house, belum punya tempat OJT dan pembimbing', aksi: 'Ubah status ke Training', oleh: STAF, hasil: 'Ditolak: Training perlu tempat OJT dan dosen pembimbing', source: 'O12', state: 'in_house', action: { do: 'status', to: 'training' }, allowed: false },
  { situasi: 'In house, tempat OJT dan pembimbing sudah diisi', aksi: 'Ubah status ke Training', oleh: STAF, hasil: 'Menjadi Training', source: 'TS§3.1, O12', state: 'in_house_placed', action: { do: 'status', to: 'training' }, allowed: true, to: { study: 'training' } },
  { situasi: 'In house', aksi: 'Ubah status ke Cuti tanpa alasan', oleh: STAF, hasil: 'Ditolak: Cuti perlu alasan', source: 'O12', state: 'in_house', action: { do: 'status', to: 'cuti' }, allowed: false },
  { situasi: 'In house', aksi: 'Ubah status ke Cuti dengan alasan', oleh: STAF, hasil: 'Menjadi Cuti, alasannya disimpan', source: 'TS§3.1, O12', state: 'in_house', action: { do: 'status', to: 'cuti', reason: true }, allowed: true, to: { study: 'cuti', reason: 'Alasan uji' } },
  { situasi: 'In house', aksi: 'Ubah status ke Keluar tanpa alasan', oleh: STAF, hasil: 'Ditolak: Keluar perlu alasan', source: 'O12', state: 'in_house', action: { do: 'status', to: 'keluar' }, allowed: false },
  { situasi: 'Training', aksi: 'Ubah status ke Keluar dengan alasan', oleh: STAF, hasil: 'Menjadi Keluar (tidak bisa masuk aplikasi lagi)', source: 'TS§3.1, O12', state: 'training', action: { do: 'status', to: 'keluar', reason: true }, allowed: true, to: { study: 'keluar', reason: 'Alasan uji' } },
  { situasi: 'Cuti', aksi: 'Ubah status ke In house', oleh: STAF, hasil: 'Kembali In house, alasan cuti dihapus', source: 'TS§3.1', state: 'cuti', action: { do: 'status', to: 'in_house' }, allowed: true, to: { study: 'in_house', reason: null } },
  { situasi: 'Keluar', aksi: 'Ubah status ke In house (salah input)', oleh: STAF, hasil: 'Kembali In house', source: 'TS§3.1', state: 'keluar', action: { do: 'status', to: 'in_house' }, allowed: true, to: { study: 'in_house', reason: null } },
  { situasi: 'Lulus', aksi: 'Ubah status ke In house lewat formulir', oleh: STAF, hasil: 'Ditolak: status Lulus tidak bisa diubah tangan; jalan kembali hanya Batalkan lulus', source: 'TS§4', state: 'lulus_bisa', action: { do: 'status', to: 'in_house' }, allowed: false },
  { situasi: 'Lulus', aksi: 'Ubah status massal ke Cuti', oleh: STAF, hasil: 'Dilewati dan disebut di hasil; mahasiswa lain tetap diubah', source: 'TS§4', state: 'lulus_bisa', action: { do: 'status', to: 'cuti', reason: true, via: 'bulk' }, allowed: false },

  // Magang
  { situasi: 'In house', aksi: 'Mulai magang dengan tempat OJT dan pembimbing', oleh: STAF, hasil: 'Menjadi Training dengan tempat OJT dan pembimbing itu', source: 'M', state: 'in_house', action: { do: 'mulai_magang' }, allowed: true, to: { study: 'training', ojt: 'Hotel B' } },
  { situasi: 'Cuti', aksi: 'Mulai magang', oleh: STAF, hasil: 'Dilewati: hanya mahasiswa In house yang mulai magang', source: 'M', state: 'cuti', action: { do: 'mulai_magang' }, allowed: false },
  { situasi: 'Training, dibimbing dosen ini', aksi: 'Ganti tempat OJT', oleh: 'Dosen pembimbingnya', hasil: 'Tempat OJT berganti', source: 'M', state: 'training', action: { do: 'ojt_by_dosen', whose: 'own' }, allowed: true, to: { study: 'training', ojt: 'Hotel B' } },
  { situasi: 'Training, dibimbing dosen lain', aksi: 'Ganti tempat OJT', oleh: 'Dosen lain', hasil: 'Ditolak: dosen hanya mengubah mahasiswa bimbingannya', source: 'M', state: 'training', action: { do: 'ojt_by_dosen', whose: 'other' }, allowed: false },
  { situasi: 'In house, pembimbingnya sudah diisi', aksi: 'Ganti tempat OJT', oleh: 'Dosen pembimbingnya', hasil: 'Ditolak: dosen hanya mengubah mahasiswa Training', source: 'M', state: 'in_house_placed', action: { do: 'ojt_by_dosen', whose: 'own' }, allowed: false },

  // Syarat lulus: the laporan akhir
  { situasi: 'Training, biaya kuliah lunas, belum ada gelombang terbuka', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Menjadi Lulus dan Bisa wisuda; menunggu gelombang berikutnya', source: 'TS§3.2, TS§4, O12, WD', state: 'training', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon', inRound: false, fee: false } },
  { situasi: 'Training, biaya kuliah lunas, ada gelombang terbuka', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Menjadi Lulus dan Bisa wisuda, langsung masuk gelombang itu', source: 'TS§3.2, WD', state: 'training_round_open', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon', inRound: true, fee: false } },
  { situasi: 'Training, biaya kuliah belum lunas', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Ditolak: biaya kuliah harus lunas dulu', source: 'O12', state: 'training_unpaid', action: { do: 'upload' }, allowed: false },
  { situasi: 'In house', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Ditolak: hanya mahasiswa Training yang bisa Lulus', source: 'O12', state: 'in_house', action: { do: 'upload' }, allowed: false },
  { situasi: 'Cuti', aksi: 'Unggah laporan akhir', oleh: STAF, hasil: 'Ditolak, dengan alasannya', source: 'TS§4', state: 'cuti', action: { do: 'upload' }, allowed: false },
  { situasi: 'Lulus, Bisa wisuda', aksi: 'Unggah laporan akhir lagi (ganti file)', oleh: STAF, hasil: 'Laporan diganti; tetap Lulus dan Bisa wisuda, tanggal lulus tidak berubah', source: 'TS§4', state: 'lulus_bisa', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon' } },
  { situasi: 'Lulus, Keluar wisuda', aksi: 'Unggah laporan akhir lagi', oleh: STAF, hasil: 'Kembali Bisa wisuda (jalan kembali bila dikeluarkan karena salah)', source: 'TS§5', state: 'lulus_keluar_wisuda', action: { do: 'upload' }, allowed: true, to: { study: 'lulus', wisuda: 'calon' } },

  // Batalkan lulus
  { situasi: 'Lulus, Bisa wisuda, biaya wisuda belum dicentang, tanpa status alumni', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Kembali Training; data wisuda dihapus, laporan ke tempat sampah Drive', source: 'TS§4 (O12: kembali ke Training)', state: 'lulus_bisa', action: { do: 'batalkan_lulus' }, allowed: true, to: { study: 'training', wisuda: null } },
  { situasi: 'Lulus, biaya wisuda sudah dicentang', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Ditolak', source: 'TS§4', state: 'lulus_bisa_paid', action: { do: 'batalkan_lulus' }, allowed: false },
  { situasi: 'Lulus, sudah punya status alumni (Landbase)', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Ditolak', source: 'TS§4', state: 'lulus_landbase', action: { do: 'batalkan_lulus' }, allowed: false },
  { situasi: 'Lulus, Wisuda', aksi: 'Batalkan lulus', oleh: STAF, hasil: 'Ditolak: hanya selama Bisa wisuda', source: 'TS§4', state: 'lulus_wisuda', action: { do: 'batalkan_lulus' }, allowed: false },

  // Status wisuda
  { situasi: 'Bisa wisuda', aksi: 'Tandai biaya wisuda sudah dibayar', oleh: STAF, hasil: 'Biaya wisuda tercentang; tetap Bisa wisuda', source: 'WD, TS§5', state: 'lulus_bisa', action: { do: 'wisuda', action: 'tandai_bayar' }, allowed: true, to: { wisuda: 'calon', fee: true } },
  { situasi: 'Bisa wisuda, biaya wisuda sudah dibayar, biaya kuliah lunas', aksi: 'Tetapkan Wisuda', oleh: STAF, hasil: 'Menjadi Wisuda', source: 'WD, TS§3.3', state: 'lulus_bisa_paid', action: { do: 'wisuda', action: 'tetapkan_wisuda' }, allowed: true, to: { wisuda: 'wisuda', fee: true } },
  { situasi: 'Bisa wisuda, biaya wisuda belum dibayar', aksi: 'Tetapkan Wisuda', oleh: STAF, hasil: 'Dilewati: biaya wisuda harus dibayar dulu', source: 'TS§3.3, WD', state: 'lulus_bisa', action: { do: 'wisuda', action: 'tetapkan_wisuda' }, allowed: false },
  { situasi: 'Wisuda', aksi: 'Batalkan Wisuda', oleh: STAF, hasil: 'Kembali Bisa wisuda; biaya wisuda tetap tercentang', source: 'WD', state: 'lulus_wisuda', action: { do: 'wisuda', action: 'batalkan_wisuda' }, allowed: true, to: { wisuda: 'calon', fee: true } },
  { situasi: 'Bisa wisuda', aksi: 'Tidak ikut, dengan alasan', oleh: STAF, hasil: 'Menjadi Tidak ikut', source: 'TS§3.3', state: 'lulus_bisa', action: { do: 'wisuda', action: 'tidak_ikut' }, allowed: true, to: { wisuda: 'tidak_ikut' } },
  { situasi: 'Tidak ikut', aksi: 'Batalkan Tidak ikut', oleh: STAF, hasil: 'Kembali Bisa wisuda', source: 'WD', state: 'lulus_tidak_ikut', action: { do: 'wisuda', action: 'batalkan_tidak_ikut' }, allowed: true, to: { wisuda: 'calon' } },
  { situasi: 'Bisa wisuda', aksi: 'Keluarkan dari wisuda, dengan alasan', oleh: STAF, hasil: 'Menjadi Keluar wisuda; tidak pernah ikut gelombang lagi', source: 'TS§3.3, TS§5', state: 'lulus_bisa', action: { do: 'keluarkan' }, allowed: true, to: { wisuda: 'dikeluarkan', inRound: false } },
  { situasi: 'Keluar wisuda', aksi: 'Batalkan keluar wisuda', oleh: STAF, hasil: 'Kembali Bisa wisuda', source: 'WD', state: 'lulus_keluar_wisuda', action: { do: 'batal_keluar_wisuda' }, allowed: true, to: { wisuda: 'calon' } },

  // Tutup gelombang
  { situasi: 'Gelombang dengan mahasiswa Wisuda, upacara belum berlangsung', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Ditolak: gelombang ditutup setelah upacara', source: 'R2', state: 'round_future_ceremony', action: { do: 'tutup' }, allowed: false },
  { situasi: 'Gelombang yang upacaranya sudah lewat, masih ada yang Bisa wisuda', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Ditolak: semua harus Wisuda atau Tidak ikut dulu', source: 'WD', state: 'round_calon_left', action: { do: 'tutup' }, allowed: false },
  { situasi: 'Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Tercatat Wisuda di gelombang itu (final); status alumni menjadi Alumni', source: 'TS§3.4, TS§6', state: 'round_ready', action: { do: 'tutup' }, allowed: true, to: { wisuda: 'sudah_diwisuda', alumni: 'alumni' } },
  { situasi: 'Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut', aksi: 'Tutup gelombang', oleh: STAF, hasil: 'Pindah ke gelombang berikutnya sebagai Bisa wisuda; status alumni menjadi Alumni', source: 'TS§3.4, TS§6', state: 'round_with_tidak_ikut', action: { do: 'tutup' }, allowed: true, to: { wisuda: 'calon', inRound: false, alumni: 'alumni' } },

  // Status alumni
  { situasi: 'Lulus, Bisa wisuda', aksi: 'Ubah status alumni ke Landbase dengan tempat kerja', oleh: STAF, hasil: 'Menjadi Landbase (boleh sebelum wisuda)', source: 'TS§6', state: 'lulus_bisa', action: { do: 'alumni', to: 'landbase' }, allowed: true, to: { alumni: 'landbase' } },
  { situasi: 'In house', aksi: 'Ubah status alumni ke Landbase', oleh: STAF, hasil: 'Dilewati: status alumni hanya untuk mahasiswa Lulus', source: 'TS§2, TS§6', state: 'in_house', action: { do: 'alumni', to: 'landbase' }, allowed: false },
  { situasi: 'Lulus, gelombangnya sudah ditutup', aksi: 'Hapus status alumni', oleh: STAF, hasil: 'Ditolak: lulusan gelombang yang ditutup tetap punya status alumni', source: 'TS§6 (alumni at closing); the refusal itself is from the flow fixes, not a design line: to confirm', state: 'lulus_closed_round', action: { do: 'alumni', to: null }, allowed: false },

  // Program
  { situasi: 'Lulus D1', aksi: 'Lanjut program ke D2', oleh: STAF, hasil: 'Data baru D2 dengan NIM yang sama; data D1 tetap Lulus', source: 'O12', state: 'lulus_bisa', action: { do: 'lanjut_program' }, allowed: true, to: { study: 'lulus', profiles: 2 } },
  { situasi: 'In house', aksi: 'Lanjut program', oleh: STAF, hasil: 'Ditolak: hanya untuk mahasiswa Lulus', source: 'O12', state: 'in_house', action: { do: 'lanjut_program' }, allowed: false },
  { situasi: 'Lulus', aksi: 'Ubah program (D1 ke D2) lewat formulir', oleh: STAF, hasil: 'Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program', source: 'R2', state: 'lulus_bisa', action: { do: 'ubah_program' }, allowed: false },
  { situasi: 'In house', aksi: 'Ubah program (D1 ke D2) lewat formulir', oleh: STAF, hasil: 'Program berubah', source: 'TS§3.1', state: 'in_house', action: { do: 'ubah_program' }, allowed: true, to: { study: 'in_house' } },
]
