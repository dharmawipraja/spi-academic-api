// Who may use each operation that changes something, written from the designs and the owner's decisions, not read
// from the code. test/permissions.test.ts runs every operation as every role and fails on an operation missing here.
// Sources: D5 = spi-campus-system-design.md §5 (roles); M = the owner's Magang decision of 2026-11-08 (a dosen changes
// only the Tempat magang of their own Training students); P1 = the owner on 2026-11-12 (phase 1 is Staf Akademik only, no
// Staf Keuangan, student logins later); MW17 = 2026-11-17-magang-wisuda-redesign-design.md (the magang actions are Staf
// Akademik's); MW18 = 2026-11-18-magang-wisuda-v2-design.md; V2 = the same 2026-11-18 design, for the laporan, Luluskan
// and their Urungkan (§5.2), and the wisuda actions and their Urungkan (§6.3); DMK = 2026-11-21-dosen-mata-kuliah-design.md
// (Staf Akademik sets a dosen's mata kuliah and switches a dosen-only account on and off).
import type { Role } from '../src/types.ts'

export type Permission = { op: string; label: string; roles: Role[] | 'signed-in' | 'anyone'; source: string }

const STAF: Role[] = ['staf_akademik']
const ADMIN: Role[] = ['admin_sistem']

export const PERMISSIONS: Permission[] = [
  { op: 'POST /api/auth/login', label: 'Masuk', roles: 'anyone', source: 'D5' },
  { op: 'POST /api/auth/logout', label: 'Keluar dari aplikasi', roles: 'signed-in', source: 'D5' },
  { op: 'POST /api/auth/change-password', label: 'Ganti kata sandi sendiri', roles: 'signed-in', source: 'D5' },

  { op: 'POST /api/users', label: 'Tambah pengguna', roles: ADMIN, source: 'D5' },
  { op: 'PATCH /api/users/{id}', label: 'Ubah atau nonaktifkan pengguna', roles: ADMIN, source: 'D5' },
  { op: 'PUT /api/users/{id}/roles', label: 'Atur peran pengguna', roles: ADMIN, source: 'D5' },
  { op: 'POST /api/users/{id}/reset-password', label: 'Reset kata sandi', roles: ADMIN, source: 'D5' },
  { op: 'POST /api/employees', label: 'Tambah pegawai', roles: ADMIN, source: 'D5' },
  { op: 'PATCH /api/employees/{userId}', label: 'Ubah pegawai', roles: ADMIN, source: 'D5' },
  { op: 'POST /api/employees/import', label: 'Impor pegawai', roles: ADMIN, source: 'D5' },
  { op: 'PUT /api/employees/{userId}/courses', label: 'Atur mata kuliah dosen', roles: ['admin_sistem', 'staf_akademik'], source: 'DMK' },
  { op: 'PATCH /api/employees/{userId}/status', label: 'Aktifkan atau nonaktifkan dosen', roles: ['admin_sistem', 'staf_akademik'], source: 'DMK' },

  { op: 'POST /api/jurusan', label: 'Tambah jurusan', roles: STAF, source: 'D5' },
  { op: 'PATCH /api/jurusan/{id}', label: 'Ubah jurusan', roles: STAF, source: 'D5' },
  { op: 'DELETE /api/jurusan/{id}', label: 'Hapus jurusan', roles: STAF, source: 'D5' },
  { op: 'PUT /api/settings', label: 'Simpan pengaturan', roles: ['admin_sistem'], source: 'Pemilik 2026-12-08: Pengaturan hanya Admin Sistem' },
  { op: 'POST /api/settings/certificate/take-back', label: 'Tarik kembali nomor sertifikat terakhir', roles: ['admin_sistem'], source: 'Pemilik 2026-12-08' },
  { op: 'POST /api/rooms', label: 'Tambah ruang', roles: STAF, source: 'D5' },
  { op: 'PATCH /api/rooms/{id}', label: 'Ubah nama ruang', roles: STAF, source: 'D5' },
  { op: 'DELETE /api/rooms/{id}', label: 'Hapus ruang', roles: STAF, source: 'D5' },
  { op: 'POST /api/courses', label: 'Tambah mata kuliah', roles: STAF, source: 'D5' },
  { op: 'PATCH /api/courses/{id}', label: 'Ubah mata kuliah', roles: STAF, source: 'D5' },
  { op: 'DELETE /api/courses/{id}', label: 'Hapus mata kuliah', roles: STAF, source: 'D5' },
  { op: 'POST /api/courses/import', label: 'Impor mata kuliah', roles: STAF, source: 'D5' },
  { op: 'PUT /api/curriculum-packages/{jurusanId}/{level}/{semester}', label: 'Atur kurikulum', roles: STAF, source: 'D5' },
  { op: 'POST /api/curriculum-packages/import', label: 'Impor kurikulum', roles: STAF, source: 'D5' },
  { op: 'POST /api/cohorts', label: 'Tambah kelas', roles: STAF, source: 'D5' },
  { op: 'PATCH /api/cohorts/{id}', label: 'Ubah kelas', roles: STAF, source: 'D5' },
  { op: 'DELETE /api/cohorts/{id}', label: 'Hapus kelas', roles: STAF, source: 'D5' },
  { op: 'POST /api/cohorts/import', label: 'Impor kelas', roles: STAF, source: 'D5' },
  { op: 'POST /api/terms', label: 'Tambah semester', roles: STAF, source: 'D5' },
  { op: 'POST /api/terms/{id}/activate', label: 'Mulai semester', roles: STAF, source: 'D5' },
  { op: 'POST /api/terms/{id}/close', label: 'Tutup semester', roles: STAF, source: 'Nilai 2026-11-29 D7' },
  { op: 'PATCH /api/terms/{id}', label: 'Ubah tanggal semester', roles: STAF, source: 'Siapkan semester' },
  { op: 'DELETE /api/terms/{id}', label: 'Hapus semester', roles: STAF, source: 'D5' },
  { op: 'POST /api/class-offerings/generate', label: 'Buat kelas kuliah', roles: STAF, source: 'D5' },
  { op: 'POST /api/class-offerings/{id}/cancel', label: 'Batalkan kelas kuliah ini', roles: STAF, source: 'D5' },
  { op: 'POST /api/class-offerings/{id}/restore', label: 'Pulihkan kelas kuliah', roles: STAF, source: 'D5' },
  { op: 'PUT /api/class-offerings/{id}/lecturers', label: 'Atur dosen kelas kuliah', roles: STAF, source: 'D5' },
  { op: 'POST /api/class-offerings/fill-lecturers', label: 'Isi dosen otomatis', roles: STAF, source: 'Siapkan semester' },
  { op: 'PUT /api/class-offerings/{id}/slots', label: 'Atur jadwal kelas kuliah', roles: STAF, source: 'D5' },
  { op: 'PATCH /api/class-meetings/{id}', label: 'Ubah pertemuan', roles: STAF, source: 'Pertemuan' },
  { op: 'POST /api/class-meetings/{id}/cancel', label: 'Batalkan pertemuan', roles: STAF, source: 'Pertemuan' },
  { op: 'POST /api/class-meetings/{id}/restore', label: 'Batal dibatalkan (pertemuan)', roles: STAF, source: 'Pertemuan' },
  { op: 'POST /api/class-meetings/{id}/reset', label: 'Kembalikan pertemuan ke jadwal', roles: STAF, source: 'Pertemuan' },
  { op: 'DELETE /api/class-meetings/{id}', label: 'Hapus pertemuan yang perlu dicek', roles: STAF, source: 'Pertemuan' },
  { op: 'PUT /api/class-meetings/{id}/attendance', label: 'Isi absensi pertemuan', roles: ['staf_akademik', 'dosen'], source: 'Absensi' },
  { op: 'PUT /api/class-offerings/{id}/nilai', label: 'Isi nilai kelas kuliah', roles: ['staf_akademik', 'dosen'], source: 'Nilai 2026-11-29 D4' },
  { op: 'POST /api/class-offerings/{id}/nilai/import', label: 'Impor nilai kelas kuliah dari Excel', roles: ['staf_akademik', 'dosen'], source: 'Nilai 2026-11-29 D8' },
  { op: 'POST /api/class-offerings/{id}/enrollments', label: 'Tambah mahasiswa ke kelas kuliah', roles: STAF, source: 'D5 (changing a student\'s KRS)' },
  { op: 'DELETE /api/class-offerings/{id}/enrollments/{enrollmentId}', label: 'Keluarkan mahasiswa dari kelas kuliah', roles: STAF, source: 'D5 (changing a student\'s KRS)' },
  { op: 'POST /api/partners', label: 'Tambah mitra', roles: STAF, source: 'D5 (master data)' },
  { op: 'PATCH /api/partners/{id}', label: 'Ubah mitra', roles: STAF, source: 'D5 (master data)' },
  { op: 'POST /api/partners/{id}/mou', label: 'Unggah MoU mitra', roles: STAF, source: 'D5 (master data)' },

  { op: 'POST /api/students', label: 'Tambah mahasiswa', roles: STAF, source: 'D5, P1' },
  { op: 'PATCH /api/students/{id}', label: 'Ubah data atau status mahasiswa', roles: STAF, source: 'D5, P1' },
  { op: 'PATCH /api/students/{id}/periods/{periodId}', label: 'Perbaiki tanggal di riwayat status', roles: STAF, source: 'MW18§4' },
  { op: 'POST /api/students/import', label: 'Impor mahasiswa', roles: STAF, source: 'D5, P1' },
  { op: 'POST /api/students/bulk-status/preview', label: 'Pratinjau ubah status massal', roles: STAF, source: 'D5, P1' },
  { op: 'POST /api/students/bulk-status', label: 'Ubah status perkuliahan massal', roles: STAF, source: 'D5, P1' },
  { op: 'POST /api/students/alumni-status', label: 'Ubah status alumni', roles: STAF, source: 'D5, P1' },
  { op: 'POST /api/students/{id}/continue', label: 'Lanjut program', roles: STAF, source: 'D5, P1' },
  { op: 'POST /api/students/{id}/cancel-continue', label: 'Urungkan lanjut program', roles: STAF, source: 'L15' },
  { op: 'POST /api/students/prior-grades/import', label: 'Impor nilai sebelum sistem', roles: STAF, source: 'Template SPI 2026-12-06 §6' },
  { op: 'DELETE /api/students/{id}/prior-grades/{gradeId}', label: 'Hapus nilai sebelum sistem', roles: STAF, source: 'Template SPI 2026-12-06 §6' },
  { op: 'POST /api/magang/start', label: 'Mulai magang', roles: STAF, source: 'MW17' },
  { op: 'POST /api/magang/return', label: 'Kembali dari tempat magang', roles: STAF, source: 'MW18§5.2' },
  { op: 'POST /api/magang/move', label: 'Pindah tempat', roles: STAF, source: 'MW17' },
  { op: 'POST /api/magang/supervisor', label: 'Ganti dosen pembimbing', roles: STAF, source: 'MW17' },
  { op: 'POST /api/magang/undo', label: 'Urungkan langkah magang terakhir', roles: STAF, source: 'MW18§5.2' },
  { op: 'PATCH /api/magang/places/{id}', label: 'Perbaiki tempat magang', roles: STAF, source: 'MW18§5.2' },
  { op: 'PATCH /api/magang/{id}', label: 'Perbaiki magang yang sudah berakhir (tanggal berakhir, dosen pembimbing)', roles: STAF, source: 'MW18§5.2' },
  { op: 'PATCH /api/me/nilai', label: 'Dosen mengisi nilainya sendiri sebagai Pembimbing, Penguji 1 atau Penguji 2 (ujian laporan magang, tugas akhir D3)', roles: ['dosen'], source: 'the owner on 2026-11-28, 2026-12-05 (nilai tiga dosen)' },

  { op: 'POST /api/magang/laporan', label: 'Unggah laporan akhir (menunggu nilai dan Luluskan)', roles: STAF, source: 'the owner on 2026-11-28' },
  { op: 'PATCH /api/magang/nilai', label: 'Simpan dosen penilai dan nilai ujian laporan magang atau tugas akhir (Pembimbing, Penguji 1, Penguji 2)', roles: STAF, source: 'the owner on 2026-11-28, 2026-12-05 (nilai tiga dosen)' },
  { op: 'POST /api/magang/nilai/import', label: 'Impor nilai magang, nilai ujian laporan magang dan (D3) nilai tugas akhir dari Excel', roles: STAF, source: 'the owner on 2026-11-28' },
  { op: 'POST /api/magang/luluskan', label: 'Luluskan (laporan, nilai lulus, kurikulum selesai, biaya kuliah lunas)', roles: STAF, source: 'V2§5.2, the owner on 2026-11-28' },
  { op: 'POST /api/magang/laporan/undo', label: 'Urungkan unggah laporan', roles: STAF, source: 'V2§5.2' },
  { op: 'POST /api/magang/tugas-akhir', label: 'Unggah tugas akhir (D3)', roles: STAF, source: 'SPI 2026-12-01 (struktur program)' },
  { op: 'POST /api/magang/tugas-akhir/undo', label: 'Urungkan unggah tugas akhir', roles: STAF, source: 'SPI 2026-12-01 (struktur program)' },
  { op: 'POST /api/magang/lulus/undo', label: 'Urungkan lulus', roles: STAF, source: 'V2§5.2' },
  { op: 'POST /api/graduation-candidates/actions', label: 'Tindakan wisuda (Tandai sudah bayar, Hapus tanda bayar, Tidak ikut, Ikutkan gelombang ini, Batal wisuda, Ikutkan wisuda lagi)', roles: STAF, source: 'D5, P1, V2§6.3' },
  { op: 'POST /api/graduation-candidates/undo', label: 'Urungkan tindakan wisuda', roles: STAF, source: 'V2§6.3' },
  { op: 'POST /api/graduation-rounds', label: 'Buka gelombang wisuda', roles: STAF, source: 'D5, P1' },
  { op: 'PATCH /api/graduation-rounds/{id}', label: 'Ubah gelombang wisuda', roles: STAF, source: 'D5, P1' },
  { op: 'DELETE /api/graduation-rounds/{id}', label: 'Hapus gelombang wisuda (sebelum upacara)', roles: STAF, source: 'V2§6.3' },
  { op: 'POST /api/graduation-rounds/{id}/close', label: 'Catat kehadiran dan tutup gelombang wisuda', roles: STAF, source: 'D5, P1, V2§6.4' },
  { op: 'POST /api/graduation-rounds/{id}/attendance-fix', label: 'Koreksi kehadiran', roles: STAF, source: 'V2§6.4' },
]
