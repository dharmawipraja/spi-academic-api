// Writes docs/usability/aturan-alur-mahasiswa.md from the two tables the tests run, so the document Staf Akademik
// signs off can't drift from what is tested. Run from academic-api after changing a table:
//   node test/render-rule-tables.ts
import { writeFileSync } from 'node:fs'
import { PERMISSIONS } from './permission-table.ts'
import { ROWS } from './transition-table.ts'
import type { Action } from './transition-table.ts'

const SECTION: Record<Action['do'], string> = {
  status: 'Status perkuliahan', sejak: 'Status perkuliahan', perbaiki_status: 'Status perkuliahan', mulai_magang: 'Magang', kembali_magang: 'Magang', pindah_tempat: 'Magang', ganti_pembimbing: 'Magang', pindah_by_dosen: 'Magang', urungkan_magang: 'Magang', perbaiki_magang: 'Magang', upload: 'Lulus (syarat lulus: laporan akhir, nilai ujian laporan magang, nilai tugas akhir dan nilai mata kuliah)', luluskan: 'Lulus (syarat lulus: laporan akhir, nilai ujian laporan magang, nilai tugas akhir dan nilai mata kuliah)', nilai: 'Lulus (syarat lulus: laporan akhir, nilai ujian laporan magang, nilai tugas akhir dan nilai mata kuliah)', nilai_by_dosen: 'Lulus (syarat lulus: laporan akhir, nilai ujian laporan magang, nilai tugas akhir dan nilai mata kuliah)', tugas_akhir: 'Tugas akhir (D3)', urungkan_laporan: 'Urungkan unggah laporan dan Urungkan lulus', urungkan_lulus: 'Urungkan unggah laporan dan Urungkan lulus',
  wisuda: 'Status wisuda', urungkan_wisuda: 'Status wisuda', alumni: 'Status alumni',
  buka_gelombang: 'Buka dan tutup gelombang', ubah_gelombang: 'Buka dan tutup gelombang', tutup: 'Buka dan tutup gelombang', hapus_gelombang: 'Buka dan tutup gelombang', koreksi: 'Koreksi kehadiran',
  lanjut_program: 'Program', batalkan_lanjut: 'Program', ubah_program: 'Program', pindah_kelas: 'Kelas dan mata kuliah', buat_kelas_kuliah: 'Kelas dan mata kuliah',
}
const ROLE: Record<string, string> = { admin_sistem: 'Admin Sistem', staf_akademik: 'Staf Akademik', dosen: 'Dosen', pimpinan: 'Pimpinan', mahasiswa: 'Mahasiswa', calon_mahasiswa: 'Calon mahasiswa' }
const cell = (s: string) => s.replace(/\|/g, '/')

const lines = [
  '# Aturan alur mahasiswa: untuk diperiksa Staf Akademik',
  '',
  'Setiap baris adalah satu keadaan mahasiswa, satu tindakan, dan hasil yang seharusnya terjadi di aplikasi. Semua baris sudah diuji otomatis dan aplikasi berperilaku persis seperti tertulis. Yang perlu diperiksa: apakah hasil itu memang benar menurut cara kerja SPI.',
  '',
  'Cara memeriksa: isi kolom "Setuju?" dengan Ya atau Tidak. Bila Tidak, tulis yang benar di Catatan. Baris bertanda ⚠ belum punya dasar keputusan tertulis, jadi mohon perhatian khusus.',
  '',
]
let section = ''
ROWS.forEach((r, i) => {
  if (SECTION[r.action.do] !== section) {
    section = SECTION[r.action.do]
    lines.push('', `## ${section}`, '', '| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |', '|---|---|---|---|---|---|---|')
  }
  const flag = /to confirm/.test(r.source) ? '⚠ ' : ''
  lines.push(`| ${i + 1} | ${cell(r.situasi)} | ${cell(r.aksi)} | ${r.oleh} | ${flag}${cell(r.hasil)} | | |`)
})

lines.push('', '## Siapa boleh melakukan apa', '', 'Daftar ini memuat tindakan yang mengubah data. Pengguna dengan peran lain mendapat penolakan. Pimpinan hanya melihat data, dan calon mahasiswa belum punya tugas di rilis 1. Mahasiswa masuk ke Portal Mahasiswa dan hanya mengubah Data diri-nya sendiri.', '')
const groups = new Map<string, string[]>()
for (const p of PERMISSIONS) {
  const who = p.roles === 'anyone' ? 'Siapa saja' : p.roles === 'signed-in' ? 'Semua pengguna yang sudah masuk' : p.roles.map((r) => ROLE[r]).join(', ')
  groups.set(who, [...(groups.get(who) ?? []), p.label])
}
for (const [who, labels] of groups) lines.push(`**${who}:** ${labels.join(' · ')}`, '')

lines.push('---', '', 'Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.', '')
writeFileSync('docs/usability/aturan-alur-mahasiswa.md', lines.join('\n'))
console.log(`${ROWS.length} baris alur, ${PERMISSIONS.length} tindakan`)
